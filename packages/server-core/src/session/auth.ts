import { type CallInfo, RpcError } from '@nanoforge-dev/editor-rpc';

import type { Session } from './session-store';

export interface RequestContext {
  readonly session: Session;
  /** The user the calling page was opened by, when it says so (`USER_HEADER`). */
  readonly pageUser?: string;
  /** `Set-Cookie` values to add to the HTTP response (ignored over WebSocket). */
  readonly responseCookies: string[];
}

/**
 * RPC guard: every non public method needs a signed-in user. Hosted, it must be the one the page
 * was opened by: cookies are the browser's, and another user may have signed in since.
 */
export const authorize = (context: RequestContext, call: CallInfo): void => {
  if (call.public) return;
  if (!context.session.user) {
    throw new RpcError('UNAUTHORIZED', 'Sign in on the NanoForge website to use the editor');
  }
  const { mode, user } = context.session;
  if (
    mode === 'ONLINE' &&
    context.pageUser !== undefined &&
    context.pageUser !== encodeURIComponent(user.id)
  ) {
    throw new RpcError('FORBIDDEN', 'Another user signed in since this page was opened: reload it');
  }
};
