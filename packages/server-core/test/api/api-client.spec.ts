import { describe, expect, it } from 'vitest';

import { ApiClient } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import type { Session } from '../../src/session/session-store';

const env = loadEnv({
  NODE_ENV: 'test',
  PUBLIC_MODE: 'ONLINE',
  API_KEY: 'test-key',
  API_URL: 'https://api.test',
  SESSION_SECRET: 'secret',
});

describe('ApiClient', () => {
  it('gives up on an API that does not answer', async () => {
    const silent = ((_url: URL, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
      )) as unknown as typeof fetch;
    const api = new ApiClient(env, silent, 30);
    await expect(api.request(null, '/status', { auth: false })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: expect.stringMatching(/did not answer/),
    });
  });

  describe('when the user of the session changes during a call', () => {
    const signedIn = (name: string) => ({
      user: { id: name, name },
      tokens: { accessToken: `${name}-access`, refreshToken: `${name}-refresh` },
    });
    /** Ada's access token expired; `during` runs while the API answers `path`. */
    const setup = (path: string, during: (session: Session) => void, refreshed = true) => {
      const session: Session = {
        id: 's',
        mode: 'ONLINE',
        ...signedIn('ada'),
        projects: new Set(),
        lastSeen: 0,
        sockets: 0,
      };
      const sent: string[] = [];
      const answer = (async (url: URL, init: RequestInit) => {
        const token = new Headers(init.headers).get('authorization');
        sent.push(`${url.pathname} ${token}`);
        if (url.pathname === path) during(session);
        if (url.pathname === '/auth/refresh-token')
          return refreshed
            ? Response.json({ accessToken: 'ada-new', refreshToken: 'ada-refresh-new' })
            : new Response(null, { status: 401 });
        return token === 'Bearer ada-access'
          ? new Response(null, { status: 401 })
          : Response.json({ token });
      }) as unknown as typeof fetch;
      return { session, sent, call: () => new ApiClient(env, answer).request(session, '/thing') };
    };
    const bobSignsIn = (session: Session) => Object.assign(session, signedIn('bob'));

    it('does not send a refused call again as someone else', async () => {
      const { session, sent, call } = setup('/thing', bobSignsIn);
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(sent).toEqual(['/thing Bearer ada-access']);
      expect(session).toMatchObject(signedIn('bob'));
    });

    it.each([true, false])(
      'leaves the session as it is after a refresh (done: %s)',
      async (done) => {
        const { session, sent, call } = setup('/auth/refresh-token', bobSignsIn, done);
        await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(sent).toEqual(['/thing Bearer ada-access', '/auth/refresh-token null']);
        expect(session).toMatchObject(signedIn('bob'));
      },
    );

    it('does not sign a session in again after a sign-out', async () => {
      const { session, call } = setup('/auth/refresh-token', (current) =>
        Object.assign(current, { user: null, tokens: null }),
      );
      await expect(call()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(session).toMatchObject({ user: null, tokens: null });
    });

    it('goes on with the newer tokens of the same user', async () => {
      const newer = { accessToken: 'ada-newer', refreshToken: 'ada-refresh-newer' };
      const { session, call } = setup(
        '/auth/refresh-token',
        (current) => void (current.tokens = newer),
      );
      expect(await call()).toEqual({ token: 'Bearer ada-newer' });
      expect(session.tokens).toEqual(newer);
    });
  });
});
