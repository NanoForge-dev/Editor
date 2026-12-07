import { describe, expect, it } from 'vitest';

import { createCoreContainer } from '@nanoforge-dev/editor-kernel';
import { RpcClient } from '@nanoforge-dev/editor-rpc';

import { CoreSettings, MemoryKeyValueStore, setupSettings } from '../../src';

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
});
