import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PluginsContract, ProjectsContract, RuntimeContract } from '@nanoforge-dev/editor-protocol';

import { loadEnv } from '../../src/env/load-env';
import { createEditorServer } from '../../src/server/create-editor-server';
import type { EditorServer } from '../../src/server/editor-server.type';
import { createLoopbackClient, openTrustedProject, until } from '../../src/testing';

const FIXTURES = join(import.meta.dirname, '../fixtures');

let workspace: string;
let dataDir: string;
let marker: string;
const servers: EditorServer[] = [];

beforeEach(() => {
  workspace = mkdtempSync(join(import.meta.dirname, '../.tmp-trust-'));
  dataDir = join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor');
  cpSync(join(FIXTURES, 'pong-network'), join(workspace, 'pong'), { recursive: true });
  marker = join(workspace, 'config-ran');
  appendFileSync(
    join(workspace, 'pong/nanoforge.config.ts'),
    `\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) server.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

const start = (extra: Record<string, string> = {}) => {
  const editor = createEditorServer({
    env: loadEnv({ NODE_ENV: 'test', FS_ROOT: workspace, DATA_DIR: dataDir, ...extra }, workspace),
    version: '1.0.0',
  });
  servers.push(editor);
  return createLoopbackClient(editor);
};

describe('installing the dependencies', () => {
  it.each([0, 1])(
    'reads the engine libraries again when the install exits with %i',
    async (code) => {
      const root = join(workspace, 'pong');
      writeFileSync(join(root, 'package-lock.json'), '{}');
      /** An `npm` that installs one library: the test must not reach the network. */
      const bin = join(workspace, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'npm'),
        `#!/bin/sh\nmkdir -p node_modules/@nanoforge-dev/common\necho '{"version":"1.0.0"}' > node_modules/@nanoforge-dev/common/package.json\nexit ${code}\n`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      const client = start();
      const projects = client.api(ProjectsContract);
      const id = await openTrustedProject(client, 'pong');
      const available = async () =>
        (await projects.model({ id })).apps.flatMap((app) => app.availableEngineLibs);
      expect(await available()).toEqual([]);

      expect(await projects.install({ id })).toEqual({ manager: 'npm', ok: code === 0 });
      expect(await available()).toContain('@nanoforge-dev/common');
    },
  );
});

describe('dependencies installed outside the editor', () => {
  it('are read, and their removal too, when a tab loads the project again', async () => {
    const client = start();
    const projects = client.api(ProjectsContract);
    const id = await openTrustedProject(client, 'pong');
    const available = async () =>
      (await projects.model({ id })).apps.flatMap((app) => app.availableEngineLibs);
    expect(await available()).toEqual([]);

    /** Every declared library: with one missing, the project is read again whatever the reason. */
    const declared = new Set(
      (await projects.model({ id })).apps.flatMap((app) => app.missingEngineLibs),
    );
    for (const name of declared) {
      const library = join(workspace, 'pong/node_modules', name);
      mkdirSync(library, { recursive: true });
      writeFileSync(join(library, 'package.json'), '{"version":"1.0.0"}');
    }
    const models: string[][] = [];
    client.subscribe(ProjectsContract, 'model', { id }, (model) =>
      models.push(model.apps.flatMap((app) => app.availableEngineLibs)),
    );
    await projects.model({ id });
    await until(() => models.at(-1)?.includes('@nanoforge-dev/common'));
    expect((await projects.model({ id })).apps.flatMap((app) => app.missingEngineLibs)).toEqual([]);

    /** The same project again tells the tabs nothing. */
    const told = models.length;
    await projects.model({ id });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(models).toHaveLength(told);

    rmSync(join(workspace, 'pong/node_modules'), { recursive: true });
    await projects.model({ id });
    await until(() => models.at(-1)?.length === 0);
  });
});

describe('folder trust', () => {
  it('opens an untrusted folder without running its code, until it is trusted', async () => {
    const client = start();
    const projects = client.api(ProjectsContract);
    const opened = await projects.open({ path: 'pong' });
    expect(opened.trusted).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect((await projects.model({ id: opened.id })).apps.length).toBeGreaterThan(0);

    const forbidden = { code: 'FORBIDDEN' };
    await expect(
      client.api(RuntimeContract).build({ project: opened.id, apps: [] }),
    ).rejects.toMatchObject(forbidden);
    await expect(projects.install({ id: opened.id })).rejects.toMatchObject(forbidden);
    await expect(
      client.api(PluginsContract).runProjectServers({ project: opened.id, names: ['@acme/x'] }),
    ).rejects.toMatchObject(forbidden);

    await projects.trust({ id: opened.id });
    const reopened = await projects.open({ path: 'pong' });
    expect(reopened.trusted).toBe(true);
    expect(existsSync(marker)).toBe(true);

    const again = start();
    expect((await again.api(ProjectsContract).open({ path: 'pong' })).trusted).toBe(true);
  });

  it('locates a folder without opening it or running its code', async () => {
    const projects = start().api(ProjectsContract);
    /** Trusted: opening it would run its config. */
    await projects.trust({ id: (await projects.open({ path: 'pong' })).id });
    expect(existsSync(marker)).toBe(false);

    await expect(projects.locate({ path: 'pong' })).resolves.toBeNull();
    expect(existsSync(marker)).toBe(false);
    await expect(projects.locate({ path: 'missing-folder' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(projects.locate({ path: 'pong/nanoforge.config.ts' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(projects.locate({ path: '../outside' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    /** A hosted editor opens projects by id: an existing and a missing folder get one refusal. */
    const hosted = start({ PUBLIC_MODE: 'ONLINE', API_KEY: 'key', SESSION_SECRET: 'x'.repeat(32) });
    const refusal = (path: string) =>
      hosted
        .api(ProjectsContract)
        .locate({ path })
        .then(
          () => 'located',
          (error: { code: string; message: string }) => `${error.code}: ${error.message}`,
        );
    expect(await refusal('pong')).toBe(await refusal('missing-folder'));
    expect(await refusal('pong')).not.toBe('located');
  });

  it('trusts the folders opened before trust existed', async () => {
    mkdirSync(dataDir, { recursive: true });
    const path = await realpath(join(workspace, 'pong'));
    writeFileSync(
      join(dataDir, 'recent-projects.json'),
      JSON.stringify({
        local: [
          {
            id: 'x',
            name: 'pong',
            location: path,
            ref: { path },
            openedAt: new Date().toISOString(),
          },
        ],
      }),
    );
    const projects = start().api(ProjectsContract);
    expect((await projects.open({ path: 'pong' })).trusted).toBe(true);
  });
});
