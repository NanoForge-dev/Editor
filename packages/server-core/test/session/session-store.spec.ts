import { describe, expect, it } from 'vitest';

import { RpcError } from '@nanoforge-dev/editor-rpc';

import { ApiClient } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import { serializeCookie, sign } from '../../src/session/cookies';
import { SESSION_COOKIE, type Session, SessionStore } from '../../src/session/session-store';
import { createMockApi } from '../mocks/nanoforge-api';

const env = loadEnv({
  NODE_ENV: 'test',
  PUBLIC_MODE: 'ONLINE',
  API_KEY: 'test-key',
  API_URL: 'https://api.test',
  SESSION_SECRET: 'secret',
});

const setup = (maxSessions?: number) => {
  const mock = createMockApi();
  const api = new ApiClient(env, mock.fetch);
  const store = new SessionStore(env, {
    verify: (session) => api.currentUser(session),
    ...(maxSessions && { maxSessions }),
  });
  return { mock, api, store };
};

const cookieOf = (setCookies: string[]) => setCookies[0]!.split(';')[0]!;
const forgedJwt = `x.${Buffer.from(JSON.stringify({ sub: 'user-1', name: 'Ada' })).toString('base64url')}.x`;

describe('SessionStore', () => {
  it('signs in only with a token the API accepts', async () => {
    const { store, mock } = setup();
    const forged = await store.resolve(`accessToken=${forgedJwt}`);
    expect(forged.session.user).toBeNull();

    const { session, setCookies } = await store.resolve(
      'accessToken=access-1; refreshToken=refresh-1',
    );
    expect(session.user).toEqual({ id: 'user-1', name: 'ada', email: 'ada@nanoforge.test' });
    const calls = mock.calls.length;
    await store.resolve(`${cookieOf(setCookies)}; accessToken=access-1; refreshToken=refresh-1`);
    expect(mock.calls.length).toBe(calls);
  });

  it('refreshes once for parallel expired requests', async () => {
    const { store, api, mock } = setup();
    const { session } = await store.resolve('accessToken=access-1; refreshToken=refresh-1');
    mock.expireAccessToken();
    await Promise.all([api.gatewayProjects(session), api.gatewayProjects(session)]);
    expect(mock.calls.filter((call) => call === 'POST /auth/refresh-token')).toHaveLength(1);
    expect(session.user?.id).toBe('user-1');
  });

  it('keeps no session for requests that do not need one, and caps the others', async () => {
    const { store } = setup(2);
    const dropped: Session[] = [];
    store.onDidDrop((session) => dropped.push(session));
    const throwaway = await store.resolve(null, { create: false });
    expect(throwaway.setCookies).toEqual([]);
    const first = await store.resolve(null);
    await store.resolve(null);
    await store.resolve(null);
    expect(dropped).toEqual([first.session]);
    const again = await store.resolve(
      serializeCookie(SESSION_COOKIE, sign(first.session.id, env.sessionSecret)),
    );
    expect(again.session.id).not.toBe(first.session.id);
  });
  it("gives a new user none of the previous user's projects", async () => {
    const store = new SessionStore(env, {
      verify: async (session) => {
        const id = session.tokens?.accessToken.replace('access-', '');
        return id ? { id, name: id, email: `${id}@nanoforge.test` } : null;
      },
    });
    const first = await store.resolve('accessToken=access-ada; refreshToken=r');
    const cookie = cookieOf(first.setCookies);
    first.session.projects.add('project-1');

    await store.resolve(`${cookie}; accessToken=access-ada2; refreshToken=r`);
    expect(first.session.user?.id).toBe('ada2');
    expect([...first.session.projects]).toEqual([]);

    first.session.projects.add('project-2');
    await store.resolve(`${cookie}; accessToken=access-ada2; refreshToken=r`);
    expect([...first.session.projects]).toEqual(['project-2']);
    await store.resolve(cookie);
    expect(first.session.user).toBeNull();
    expect([...first.session.projects]).toEqual([]);
  });

  it('takes the projects of a session away when its user changes or signs out', async () => {
    const users: Record<string, { id: string; name: string }> = {
      'access-ada': { id: 'ada', name: 'Ada' },
      'access-bob': { id: 'bob', name: 'Bob' },
    };
    const store = new SessionStore(env, {
      verify: async (session) => users[session.tokens?.accessToken ?? ''] ?? null,
    });
    const first = await store.resolve('accessToken=access-ada; refreshToken=r');
    const cookie = cookieOf(first.setCookies);
    first.session.projects.add('ada-project');

    const same = await store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    expect(same.session.projects.has('ada-project')).toBe(true);

    const bob = await store.resolve(`${cookie}; accessToken=access-bob; refreshToken=r`);
    expect(bob.session).toBe(first.session);
    expect(bob.session.user?.id).toBe('bob');
    expect(bob.session.projects.size).toBe(0);

    bob.session.projects.add('bob-project');
    const out = await store.resolve(cookie);
    expect(out.session.user).toBeNull();
    expect(out.session.projects.size).toBe(0);
  });

  it('never resolves a request against the pending check of other tokens', async () => {
    const users: Record<string, { id: string; name: string }> = {
      'access-ada': { id: 'ada', name: 'Ada' },
      'access-bob': { id: 'bob', name: 'Bob' },
    };
    const asked: string[] = [];
    const ada = Promise.withResolvers<undefined>();
    const store = new SessionStore(env, {
      verify: async (session) => {
        const token = session.tokens?.accessToken ?? '';
        asked.push(token);
        if (token === 'access-ada') await ada.promise;
        return users[token] ?? null;
      },
    });
    const cookie = cookieOf((await store.resolve(null)).setCookies);

    const first = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    const second = store.resolve(`${cookie}; accessToken=access-bob; refreshToken=r`);
    ada.resolve(undefined);
    await first;
    const bob = await second;
    expect(asked).toEqual(['access-ada', 'access-bob']);
    expect(bob.session.user?.id).toBe('bob');
    expect(bob.session.tokens).toEqual({ accessToken: 'access-bob', refreshToken: 'r' });

    await store.resolve(`${cookie}; accessToken=access-bob; refreshToken=r`);
    expect(bob.session.user?.id).toBe('bob');
    expect(asked).toHaveLength(2);
  });

  it('keeps a session signed out by a request without tokens while a check was pending', async () => {
    let asked = 0;
    const ada = Promise.withResolvers<undefined>();
    const store = new SessionStore(env, {
      verify: async () => {
        asked++;
        await ada.promise;
        return { id: 'ada', name: 'Ada' };
      },
    });
    const cookie = cookieOf((await store.resolve(null)).setCookies);

    const check = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    const out = await store.resolve(cookie);
    expect(out.session.user).toBeNull();
    ada.resolve(undefined);
    await check;
    expect(out.session.user).toBeNull();
    expect(out.session.tokens).toBeNull();

    const back = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    await expect(back).resolves.toMatchObject({ session: { user: { id: 'ada' } } });
    expect(asked).toBe(2);
  });

  it('answers requests whose check a sign-out replaced with a signed-out session of their own', async () => {
    const asked: string[] = [];
    const ada = Promise.withResolvers<undefined>();
    const store = new SessionStore(env, {
      verify: async (session) => {
        const token = session.tokens?.accessToken ?? '';
        asked.push(token);
        if (token === 'access-ada') await ada.promise;
        return { id: token.replace('access-', ''), name: token };
      },
    });
    const cookie = cookieOf((await store.resolve(null)).setCookies);

    const ada1 = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    const ada2 = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    await store.resolve(cookie);
    const bob = await store.resolve(`${cookie}; accessToken=access-bob; refreshToken=r`);
    bob.session.projects.add('bob-project');
    ada.resolve(undefined);
    for (const late of await Promise.all([ada1, ada2])) {
      expect(late.session).not.toBe(bob.session);
      expect(late.session.user).toBeNull();
      expect(late.session.tokens).toBeNull();
    }
    expect(bob.session.user?.id).toBe('bob');
    expect([...bob.session.projects]).toEqual(['bob-project']);
    expect(asked).toEqual(['access-ada', 'access-bob']);
  });

  it('lets a request with other tokens wait for a check the API refuses', async () => {
    const ada = Promise.withResolvers<undefined>();
    const bob = Promise.withResolvers<undefined>();
    const asked: string[] = [];
    const store = new SessionStore(env, {
      verify: async (session) => {
        const token = session.tokens?.accessToken ?? '';
        asked.push(token);
        await (token === 'access-ada' ? ada : bob).promise;
        return token === 'access-bob' ? { id: 'bob', name: 'Bob' } : null;
      },
    });
    const cookie = cookieOf((await store.resolve(null)).setCookies);

    const first = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    const second = store.resolve(`${cookie}; accessToken=access-bob; refreshToken=r`);
    ada.resolve(undefined);
    expect((await first).session.user).toBeNull();
    bob.resolve(undefined);
    expect((await second).session.user?.id).toBe('bob');
    expect(asked).toEqual(['access-ada', 'access-bob']);
  });

  it('does not ask again when an outage answers a check a sign-out replaced', async () => {
    let asked = 0;
    const outage = Promise.withResolvers<undefined>();
    const store = new SessionStore(env, {
      verify: async (session) => {
        asked++;
        if (session.tokens?.accessToken === 'a1') return { id: 'ada', name: 'Ada' };
        await outage.promise;
        throw new RpcError('UNAVAILABLE', 'API down');
      },
    });
    const first = await store.resolve('accessToken=a1; refreshToken=r1');
    const cookie = cookieOf(first.setCookies);

    const check = store.resolve(`${cookie}; accessToken=a2; refreshToken=r2`);
    await store.resolve(cookie);
    outage.resolve(undefined);
    await check;
    expect(first.session.user).toBeNull();
    expect(first.session.tokens).toBeNull();
    expect(asked).toBe(2);
  });

  it('signs out a session dropped while its check was pending', async () => {
    const dropped: Session[] = [];
    let asked = 0;
    const ada = Promise.withResolvers<undefined>();
    const store = new SessionStore(env, {
      verify: async (session) => {
        asked++;
        if (session.tokens?.accessToken !== 'access-ada') return { id: 'bob', name: 'Bob' };
        await ada.promise;
        return { id: 'ada', name: 'Ada' };
      },
    });
    store.onDidDrop((session) => dropped.push(session));
    const bob = await store.resolve('accessToken=access-bob; refreshToken=r');
    const cookie = cookieOf(bob.setCookies);

    const check = store.resolve(`${cookie}; accessToken=access-ada; refreshToken=r`);
    store.prune(Date.now() + 8 * 24 * 3600 * 1000);
    expect(dropped).toEqual([bob.session]);
    ada.resolve(undefined);
    const { session } = await check;
    expect(session).not.toBe(bob.session);
    expect(session.user).toBeNull();
    expect(session.tokens).toBeNull();
    expect(asked).toBe(2);
  });

  it('asks the API once about tokens it refused, and keeps signed-in users over anonymous ones', async () => {
    let asked = 0;
    const store = new SessionStore(env, {
      verify: async (session) => {
        asked++;
        return session.tokens?.accessToken === 'good' ? { id: 'ada', name: 'Ada' } : null;
      },
      maxSessions: 2,
    });
    const bad = await store.resolve('accessToken=bad; refreshToken=r');
    const cookie = cookieOf(bad.setCookies);
    await store.resolve(`${cookie}; accessToken=bad; refreshToken=r`);
    await store.resolve(`${cookie}; accessToken=bad; refreshToken=r`);
    expect(asked).toBe(1);
    const good = await store.resolve(`${cookie}; accessToken=good; refreshToken=r`);
    expect(good.session.user?.id).toBe('ada');
    expect(asked).toBe(2);

    for (let index = 0; index < 5; index++) await store.resolve(null);
    const again = await store.resolve(`${cookie}; accessToken=good; refreshToken=r`);
    expect(again.session).toBe(good.session);
  });

  it('keeps the user on an API outage only for the tokens it verified, and refuses on 403', async () => {
    let failure: Error | undefined;
    let asked = 0;
    const store = new SessionStore(env, {
      verify: async () => {
        asked++;
        if (failure) throw failure;
        return { id: 'ada', name: 'Ada' };
      },
    });
    const first = await store.resolve('accessToken=a1; refreshToken=r1');
    const cookie = cookieOf(first.setCookies);
    first.session.projects.add('ada-project');
    first.session.tokens = { accessToken: 'a2', refreshToken: 'r2' };

    failure = new RpcError('UNAVAILABLE', 'API down');
    await store.resolve(`${cookie}; accessToken=a2; refreshToken=r2`);
    expect(first.session.user?.id).toBe('ada');
    expect([...first.session.projects]).toEqual(['ada-project']);
    await store.resolve(`${cookie}; accessToken=a2; refreshToken=r2`);
    expect(asked).toBe(3);

    failure = new Error('connection refused');
    await store.resolve(`${cookie}; accessToken=other; refreshToken=r`);
    expect(first.session.user).toBeNull();
    expect(first.session.tokens).toBeNull();
    expect(first.session.projects.size).toBe(0);
    await store.resolve(`${cookie}; accessToken=other; refreshToken=r`);
    expect(asked).toBe(5);

    failure = new RpcError('FORBIDDEN', 'no');
    await store.resolve(`${cookie}; accessToken=forbidden; refreshToken=r`);
    await store.resolve(`${cookie}; accessToken=forbidden; refreshToken=r`);
    expect(first.session.user).toBeNull();
    expect(asked).toBe(6);

    failure = undefined;
    await store.resolve(`${cookie}; accessToken=a3; refreshToken=r3`);
    expect(first.session.user?.id).toBe('ada');
    expect(first.session.tokens).toEqual({ accessToken: 'a3', refreshToken: 'r3' });
  });
});
