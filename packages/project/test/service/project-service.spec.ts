import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RpcClient } from '@nanoforge-dev/editor-rpc';
import { type EditorServer, createEditorServer, loadEnv } from '@nanoforge-dev/editor-server-core';
import { createLoopbackClient } from '@nanoforge-dev/editor-server-core/testing';

import { MemoryContentCache } from '../../src/cache/memory.content-cache';
import { MemoryTreeCache } from '../../src/cache/memory.tree-cache';
import { ProjectService } from '../../src/service/project-service';

const FIXTURE = join(import.meta.dirname, '../../../server-core/test/fixtures/pong-network');

let workspace: string;
let editor: EditorServer;
let rpc: RpcClient;
/** Every RPC call the window made, as `<namespace>.<method>`. */
const calls: string[] = [];

const createService = () =>
  new ProjectService(rpc, {
    contents: () => new MemoryContentCache(),
    tree: () => new MemoryTreeCache(),
  });

beforeAll(() => {
  workspace = mkdtempSync(join(import.meta.dirname, '../../../server-core/test/.tmp-service-'));
  for (const name of ['pong', 'restricted', 'trusted'])
    cpSync(FIXTURE, join(workspace, name), { recursive: true });
  editor = createEditorServer({
    env: loadEnv(
      { NODE_ENV: 'test', FS_ROOT: workspace, DATA_DIR: mkdtempSync(join(tmpdir(), 'nf-data-')) },
      workspace,
    ),
    version: 'test',
  });
  rpc = createLoopbackClient(editor);
  const api = rpc.api.bind(rpc);
  rpc.api = ((contract: Parameters<RpcClient['api']>[0]) => {
    const methods = api(contract) as Record<string, (input: unknown) => Promise<unknown>>;
    return Object.fromEntries(
      Object.keys(contract.methods).map((name) => [
        name,
        (input: unknown) => {
          calls.push(`${contract.namespace}.${name}`);
          return methods[name]!(input);
        },
      ]),
    );
  }) as RpcClient['api'];
});

afterAll(() => {
  rpc.dispose();
  editor.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

describe('ProjectService', () => {
  /** Nothing asks for the instance the server closes when it trusts the folder. */
  it('trusts a folder before it loads it', async () => {
    const service = createService();
    const project = await service.open({ path: 'pong' }, { trust: true });

    expect(project.trusted).toBe(true);
    expect(service.current.get()).toBe(project);
    const trust = calls.indexOf('projects.trust');
    expect(calls.slice(0, trust + 2)).toEqual(['projects.open', 'projects.trust', 'projects.open']);
    service.dispose();
  });

  it("closes the window's untrusted instance before it trusts the folder", async () => {
    const service = createService();
    const restricted = await service.open({ path: 'restricted' });
    expect(restricted.trusted).toBe(false);
    const unsubscribe = service.current.subscribe((project) => {
      if (!project) calls.push('closed');
    });
    calls.length = 0;

    const project = await service.open({ path: 'restricted' }, { trust: true });

    unsubscribe();
    expect(project).not.toBe(restricted);
    expect(project.trusted).toBe(true);
    expect(calls.slice(0, 4)).toEqual([
      'projects.open',
      'closed',
      'projects.trust',
      'projects.open',
    ]);
    service.dispose();
  });

  it('does not trust a folder trusted already', async () => {
    const service = createService();
    await service.open({ path: 'trusted' }, { trust: true });
    calls.length = 0;
    const project = await service.open({ path: 'trusted' }, { trust: true });
    expect(project.trusted).toBe(true);
    expect(calls).not.toContain('projects.trust');
    service.dispose();
  });
});
