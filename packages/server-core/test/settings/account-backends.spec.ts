import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ApiClient } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import type { Session } from '../../src/session/session-store';
import {
  ApiAccountBackend,
  FileAccountBackend,
  GUEST_SETTINGS_TTL_MS,
  ProjectLocalSettingsStore,
  purgeGuestSettings,
} from '../../src/settings/account-backends';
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

describe('settings of the guests of a shared editor', () => {
  it('go once they are not back for a while, and nobody else’s do', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'nf-settings-'));
    const env = loadEnv({ DATA_DIR: dataDir });
    const accounts = new FileAccountBackend(env);
    const projects = new ProjectLocalSettingsStore(env);
    const of = (id: string, guest: boolean): Session => ({
      ...session(),
      user: { id, name: id },
      guest,
    });
    const [gone, back, user] = [of('gone', true), of('back', true), of('user', false)];
    for (const each of [gone, back, user]) {
      await accounts.put(each, null, { 'editor.fontSize': 14 });
      await projects.put(each, 'project-1', { 'layout.current': each.user!.id });
    }
    const files = () =>
      readdirSync(dataDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name));
    const old = new Date(Date.now() - GUEST_SETTINGS_TTL_MS - 60_000);
    for (const file of files()) utimesSync(file, old, old);
    /** A guest that reads its settings is back. */
    await accounts.get(back);
    await projects.get(back, 'project-1');

    await purgeGuestSettings(dataDir);
    expect(await accounts.get(gone)).toEqual({ revision: null, values: {} });
    expect(await projects.get(gone, 'project-1')).toEqual({});
    for (const kept of [back, user]) {
      expect((await accounts.get(kept)).values).toEqual({ 'editor.fontSize': 14 });
      expect(await projects.get(kept, 'project-1')).toEqual({ 'layout.current': kept.user!.id });
    }
    expect(files()).toHaveLength(4);
    /** The folder of the one that went, too. */
    expect(readdirSync(join(dataDir, 'settings/guests/project-local'))).toHaveLength(1);
  });

  it('has nothing to purge before the first guest', async () => {
    await expect(
      purgeGuestSettings(mkdtempSync(join(tmpdir(), 'nf-settings-'))),
    ).resolves.toBeUndefined();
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
