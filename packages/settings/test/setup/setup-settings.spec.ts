import { describe, expect, it } from 'vitest';

import { ObservableValue, createCoreContainer } from '@nanoforge-dev/editor-kernel';
import type { ClientProject } from '@nanoforge-dev/editor-project';
import { RpcClient, RpcError } from '@nanoforge-dev/editor-rpc';

import { CoreSettings, MemoryKeyValueStore, setupSettings } from '../../src';
import { fontSize } from '../fixtures/settings';

/** An RPC client that records every call and every WebSocket it opens, and answers none. */
const recordingRpc = () => {
  const calls: string[] = [];
  const rpc = new RpcClient({
    baseUrl: 'http://127.0.0.1:9',
    fetch: async (input) => {
      calls.push(String(input));
      throw new TypeError('offline');
    },
    createSocket: (url) => {
      calls.push(url);
      return {
        readyState: 0,
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
        send: () => undefined,
        close: () => undefined,
      };
    },
  });
  return { rpc, calls };
};

describe('setupSettings', () => {
  it('keeps the account scope of a signed-out hosted editor in the browser, with no call', async () => {
    const { rpc, calls } = recordingRpc();
    const kv = new MemoryKeyValueStore();
    const open = () =>
      setupSettings({
        services: createCoreContainer(),
        rpc,
        mode: 'ONLINE',
        userId: 'anonymous',
        signedOut: true,
        kv,
      });

    const first = await open();
    await first.settings.set(CoreSettings.locale, 'fr', 'account');
    await first.account.sync();
    await first.account.sync();
    expect(first.account.dirty).toBe(false);
    first.dispose();

    const second = await open();
    expect(second.settings.get(CoreSettings.locale)).toBe('fr');
    expect(second.account.status.get()).toBe('idle');
    second.dispose();
    expect(calls).toEqual([]);
  });

  it("keeps a guest's project-local settings apart from the file of the host", async () => {
    const calls: string[] = [];
    const rpc = {
      state: new ObservableValue('open'),
      subscribe: () => ({ dispose: () => undefined }),
      onDidReconnect: () => ({ dispose: () => undefined }),
      api: () => ({
        accountGet: async () => ({ revision: null, values: {} }),
        projectLocalGet: async () => ({ 'editor.fontSize': 15 }),
        projectLocalPut: async ({ values }: { values: object }) =>
          void calls.push(JSON.stringify(values)),
      }),
    } as unknown as RpcClient;
    const read: string[] = [];
    const project = {
      id: 'p1',
      fs: {
        entry: () => undefined,
        onDidChange: () => ({ dispose: () => undefined }),
        readText: async (path: string) => {
          read.push(path);
          throw new RpcError('NOT_FOUND', path);
        },
      },
    } as unknown as ClientProject;
    const setup = await setupSettings({
      services: createCoreContainer(),
      rpc,
      mode: 'OFFLINE',
      guest: true,
      userId: 'guest-1',
      kv: new MemoryKeyValueStore(),
    });
    setup.registry.register(fontSize);
    await setup.attachProject(project);
    expect(setup.settings.get(fontSize)).toBe(15);
    await setup.settings.set(fontSize, 16, 'projectLocal');
    expect(calls).toEqual(['{"editor.fontSize":16}']);
    expect(read).not.toContain('.nanoforge/editor/local.json');
    setup.dispose();
  });
});
