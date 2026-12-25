import { type CallInfo, RpcError } from '@nanoforge-dev/editor-rpc';

import type { Session } from './session-store';

export interface RequestContext {
  readonly session: Session;
  /** `Set-Cookie` values to add to the HTTP response (ignored over WebSocket). */
  readonly responseCookies: string[];
}

/**
 * RPC guard: every non public method needs a signed-in user. Plugins' server entries run with the
 * host's rights, whatever their contract says is public: they are not for guests of a LAN share.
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
};
