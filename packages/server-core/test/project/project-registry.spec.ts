import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LoggerService } from '@nanoforge-dev/editor-kernel';

import type { ApiClient } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import type { GitService } from '../../src/git/git-service';
import { ProjectRegistry, gatewayProjectRoot } from '../../src/project/project-registry';

let workspace: string;
let registry: ProjectRegistry;

beforeEach(() => {
  workspace = mkdtempSync(join(import.meta.dirname, '../.tmp-registry-'));
  cpSync(join(import.meta.dirname, '../fixtures/pong-network'), join(workspace, 'pong'), {
    recursive: true,
  });
  const env = loadEnv(
    {
      NODE_ENV: 'test',
      PUBLIC_MODE: 'ONLINE',
      API_KEY: 'key',
      SESSION_SECRET: 'x'.repeat(32),
      FS_ROOT: workspace,
      DATA_DIR: join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor'),
    },
    workspace,
  );
  /** Hosted `locate` reaches neither git nor the API. */
  const unused = new Proxy(
    {},
    {
      get: (_target, key) => () => {
        throw new Error(`unexpected call to ${String(key)}`);
      },
    },
  );
  registry = new ProjectRegistry(
    env,
    unused as GitService,
    unused as ApiClient,
    new LoggerService().getLogger('projects'),
  );
});

afterEach(() => {
  registry.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

describe('ProjectRegistry.locate', () => {
  it('refuses on a hosted editor before looking at the folder', async () => {
    const refusal = (path: string) =>
      registry.locate(path).then(
        () => 'located',
        (error: { code: string; message: string }) => `${error.code}: ${error.message}`,
      );
    /** One answer for an existing, a missing and an outside folder: nothing about them leaks. */
    const answers = await Promise.all(['pong', 'missing-folder', '../outside'].map(refusal));
    expect(answers).toEqual(Array(3).fill(answers[0]));
    expect(answers[0]).toMatch(/^FORBIDDEN: /);
  });
});

describe('gatewayProjectRoot', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const clone = () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-gateway-'));
    roots.push(root);
    mkdirSync(join(root, '.git/hooks'), { recursive: true });
    mkdirSync(join(root, 'game'));
    symlinkSync('.git', join(root, 'sub'));
    return root;
  };

  it('takes the clone, or the folder its dir names inside it', async () => {
    const root = clone();
    expect(await gatewayProjectRoot(root, null)).toBe(root);
    expect(await gatewayProjectRoot(root, 'game')).toBe(join(root, 'game'));
  });

  it('never roots a project in the clone .git folder, nor outside the clone', async () => {
    const root = clone();
    for (const dir of ['.git', '.git/hooks', '.GIT', 'game/../.git', 'sub', '..', '/etc'])
      await expect(gatewayProjectRoot(root, dir), dir).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
  });
});
