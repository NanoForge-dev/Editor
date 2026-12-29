import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ApiClient } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import type { Session } from '../../src/session/session-store';
import { ApiAccountBackend, FileAccountBackend } from '../../src/settings/account-backends';
import { createMockApi } from '../mocks/nanoforge-api';

const session = (tokens: Session['tokens'] = null): Session => ({
  id: 's',
  mode: tokens ? 'ONLINE' : 'OFFLINE',
  user: { id: 'user-1', name: 'Ada' },
  tokens,
  projects: new Set(),
  lastSeen: 0,
  sockets: 0,
});

describe('FileAccountBackend', () => {
  const backend = () =>
    new FileAccountBackend(loadEnv({ DATA_DIR: mkdtempSync(join(tmpdir(), 'nf-settings-')) }));

  it('stores revisioned documents and rejects stale writes', async () => {
    const files = backend();
    const changes: string[] = [];
    files.onDidChange(({ revision }) => changes.push(revision));
    const user = session();
    expect(await files.get(user)).toEqual({ revision: null, values: {} });
    const { revision } = await files.put(user, null, { 'editor.fontSize': 14 });
    expect(await files.get(user)).toEqual({ revision, values: { 'editor.fontSize': 14 } });
    await expect(files.put(user, null, {})).rejects.toMatchObject({
      code: 'CONFLICT',
      data: { revision, values: { 'editor.fontSize': 14 } },
    });
    expect(changes).toEqual([revision]);
  });

  it('sets aside a settings file that is not valid JSON instead of overwriting it', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'nf-settings-'));
    const files = new FileAccountBackend(loadEnv({ DATA_DIR: dataDir }));
    const user = session();
    await files.put(user, null, { 'editor.fontSize': 14 });
    const folder = join(dataDir, 'settings/accounts');
    const [name] = readdirSync(folder);
    writeFileSync(join(folder, name!), '{ "revision": "1", "values": { oops } }');
    expect(await files.get(user)).toEqual({ revision: null, values: {} });
    const aside = readdirSync(folder).find((file) => file.includes('.invalid-'));
    expect(aside && readFileSync(join(folder, aside), 'utf8')).toContain('oops');
    await files.put(user, null, { 'editor.tabSize': 4 });
    expect(existsSync(join(folder, aside!))).toBe(true);
  });

  it('enforces size limits', async () => {
    const values = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`k${i}`, i]));
    await expect(backend().put(session(), null, values)).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
    });
  });
});

describe('ApiAccountBackend (mock NanoForge API)', () => {
  const setup = () => {
    const api = createMockApi();
    const env = loadEnv({
      PUBLIC_MODE: 'ONLINE',
      API_KEY: 'test-key',
      API_URL: 'https://api.test',
    });
    return { api, backend: new ApiAccountBackend(new ApiClient(env, api.fetch)) };
  };

  it('reads, writes and maps conflicts with the current document', async () => {
    const { backend } = setup();
    const user = session({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    expect(await backend.get(user)).toEqual({ revision: null, values: {} });
    const first = await backend.put(user, null, { a: 1 });
    await expect(backend.put(user, null, { a: 2 })).rejects.toMatchObject({
      code: 'CONFLICT',
      data: { revision: first.revision, values: { a: 1 } },
    });
  });

  it('answers a conflict with no document once someone else signed in', async () => {
    const { api } = setup();
    const user = session({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    const backend = new ApiAccountBackend(
      new ApiClient(
        loadEnv({ PUBLIC_MODE: 'ONLINE', API_KEY: 'test-key', API_URL: 'https://api.test' }),
        (async (url: URL, init?: RequestInit) => {
          const response = await api.fetch(url, init);
          if (response.status === 409) user.user = { id: 'user-2', name: 'Bob' };
          return response;
        }) as typeof fetch,
      ),
    );
    await backend.put(user, null, { a: 1 });
    const refused = await backend.put(user, null, { a: 2 }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'FORBIDDEN', data: undefined });
    expect(api.calls).toEqual(['PUT /users/me/editor-settings', 'PUT /users/me/editor-settings']);
  });

  it('refreshes expired access tokens once', async () => {
    const { api, backend } = setup();
    const user = session({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    api.expireAccessToken();
    await backend.put(user, null, { a: 1 });
    expect(user.tokens!.accessToken).not.toBe('access-1');
    expect(api.calls).toEqual([
      'PUT /users/me/editor-settings',
      'POST /auth/refresh-token',
      'PUT /users/me/editor-settings',
    ]);
  });
});
