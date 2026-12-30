import { randomBytes } from 'node:crypto';

import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { SessionContract } from '@nanoforge-dev/editor-protocol';
import type { RpcRouter } from '@nanoforge-dev/editor-rpc';

import type { RequestContext } from '../../session/auth';
import { serializeCookie } from '../../session/cookies';
import { GUEST_COOKIE } from '../../session/session-store';
import { GUEST_SETTINGS_TTL_MS } from '../../settings/account-backends';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the session contract. */
export const implementSessionRpc = (
  router: RpcRouter<RequestContext>,
  deps: CoreRpcDependencies,
): Disposable => {
  const { env, share } = deps;
  return router.implement(SessionContract, {
    methods: {
      info: (_input, { session }) => ({
        mode: env.mode,
        version: deps.version,
        user: session.user,
        loginUrl: env.mode === 'ONLINE' ? env.loginUrl : null,
        features: [
          ...(env.apiFeatures.includes('settings') ? (['settings'] as const) : []),
          ...(env.registryDir || env.registryUrl ? (['registry'] as const) : []),
        ],
        guest: share.isGuest(session),
      }),
      join: ({ name }, { session, guestKey, responseCookies }) => {
        const known = session.user !== null;
        const key = guestKey || randomBytes(24).toString('base64url');
        const user = share.join(session, name, key);
        /** A new key for a guest already named would not be the one its id comes from. */
        if (guestKey || !known)
          responseCookies.push(
            serializeCookie(GUEST_COOKIE, key, { maxAge: GUEST_SETTINGS_TTL_MS / 1000 }),
          );
        return user;
      },
    },
  });
};
