import { type CallInfo, RpcError } from '@nanoforge-dev/editor-rpc';

import type { Session } from './session-store';

export interface RequestContext {
  readonly session: Session;
  /** The user the calling page was opened by, when it says so (`USER_HEADER`). */
  readonly pageUser?: string;
  /** The secret of a guest its browser kept (`GUEST_COOKIE`). */
  readonly guestKey?: string | undefined;
  /** `Set-Cookie` values to add to the HTTP response (ignored over WebSocket). */
  readonly responseCookies: string[];
}

const userChanged = () =>
  new RpcError('FORBIDDEN', 'Another user signed in since this page was opened: reload it');

/** Stops work begun for a user (after a wait) when its session is not theirs anymore. */
export const assertSameUser = (session: Session, userId: string | undefined): void => {
  if (session.user?.id === userId) return;
  throw session.user ? userChanged() : new RpcError('UNAUTHORIZED', 'Not signed in');
};

/**
 * RPC guard: every non public method needs a signed-in user. Hosted, it must be the one the page
 * was opened by: cookies are the browser's, and another user may have signed in since. Plugins'
 * server entries run with the host's rights, whatever their contract says is public: they are not
 * for guests of a LAN share.
 */
export const authorize = (context: RequestContext, call: CallInfo): void => {
  if (context.session.guest && call.namespace.startsWith('plugin.'))
    throw new RpcError('FORBIDDEN', 'The server side of plugins is for the host of this editor');
  if (call.public) return;
  if (!context.session.user) {
    throw new RpcError(
      'UNAUTHORIZED',
      context.session.mode === 'OFFLINE'
        ? 'Join this shared editor with a name first'
        : 'Sign in on the NanoForge website to use the editor',
    );
  }
  const { mode, user } = context.session;
  if (
    mode === 'ONLINE' &&
    context.pageUser !== undefined &&
    context.pageUser !== encodeURIComponent(user.id)
  ) {
    throw userChanged();
  }
};
