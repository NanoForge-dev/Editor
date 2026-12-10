import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { type EditorServer, createEditorServer, loadEnv } from '../../src';
import { createLoopbackClient } from '../../src/testing';
import { nfRuns, writeFakeNf } from '../mocks/setup-tools';

let workspace: string;
let tools: string;
let editor: EditorServer;
let client: RpcClient;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'nf-create-'));
  tools = mkdtempSync(join(tmpdir(), 'nf-create-tools-'));
  editor = createEditorServer({
    env: loadEnv(
      {
        NODE_ENV: 'test',
        FS_ROOT: workspace,
        DATA_DIR: join(tools, 'data'),
        NF_CLI_PATH: writeFakeNf(tools),
      },
      workspace,
    ),
    version: '0.0.0-test',
  });
  client = createLoopbackClient(editor);
});

afterEach(() => {
  client.dispose();
  editor.dispose();
  rmSync(workspace, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
});

describe('projects.create', () => {
  it('passes every nf new answer, strict by default, and trusts the project', async () => {
    const api = client.api(ProjectsContract);
    const created = await api.create({ name: 'blank-game', install: false, server: true });
    expect(created.trusted).toBe(true);
    await api.create({ name: 'loose-game', language: 'js', strict: false, install: false });
    expect(nfRuns(tools)).toEqual([
      expect.objectContaining({
        path: 'blank-game',
        language: 'ts',
        strict: true,
        server: true,
        packageManager: 'npm',
        install: false,
        git: false,
      }),
      expect.objectContaining({ path: 'loose-game', language: 'js', strict: false }),
    ]);
    expect(nfRuns(tools)[0]!.template).toBeUndefined();
    /** The fake writes these in place; a hosted setup's copy must leave them out. */
    expect(lstatSync(join(workspace, 'blank-game/passwd')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(workspace, 'blank-game/src/.git/config'))).toBe(true);
  });

  it('makes a default template trusted, a custom one in restricted mode', async () => {
    const api = client.api(ProjectsContract);
    const fromDefault = await api.create({
      name: 'default-game',
      template: 'platformer',
      language: 'js',
      strict: false,
      packageManager: 'pnpm',
      install: false,
    });
    const custom = await api.create({
      name: 'custom-game',
      template: 'acme/games/rpg',
      install: true,
    });
    expect(fromDefault.trusted).toBe(true);
    expect(custom.trusted).toBe(false);
    expect(nfRuns(tools)).toEqual([
      expect.objectContaining({
        template: 'NanoForge-dev/templates/platformer',
        language: 'ts',
        strict: true,
        packageManager: 'pnpm',
      }),
      /** Installing runs the dependencies' scripts: not before the folder is trusted. */
      expect.objectContaining({ template: 'acme/games/rpg', install: false }),
    ]);
  });

  it('does not trust a custom template where a trusted folder of that name was', async () => {
    const api = client.api(ProjectsContract);
    mkdirSync(join(workspace, 'reused'));
    const { id } = await api.open({ path: 'reused' });
    await api.trust({ id });
    expect((await api.open({ path: 'reused' })).trusted).toBe(true);
    rmSync(join(workspace, 'reused'), { recursive: true });

    expect((await api.create({ name: 'reused', template: 'acme/games' })).trusted).toBe(false);
  });

  it('refuses a template reference that is not org/repo[/template]', async () => {
    const api = client.api(ProjectsContract);
    for (const template of ['acme/../x', 'acme/games/rpg/extra', '../games', 'acme/ga mes', '.'])
      await expect(api.create({ name: 'bad-game', template }), template).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    expect(nfRuns(tools)).toEqual([]);
  });

  it('asks to update a CLI that has no --template', async () => {
    writeFileSync(join(tools, 'old-cli'), '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      client.api(ProjectsContract).create({ name: 'old-game', template: 'acme/games' }),
    ).rejects.toThrow(/Update the NanoForge CLI to use templates/);
  });
});
