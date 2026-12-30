import type { CollabAuthor } from '@nanoforge-dev/editor-protocol';
import { RpcError, type StreamSink } from '@nanoforge-dev/editor-rpc';

import type { Session } from '../session/session-store';

/** Who a session's changes are from: its user, never anything a client says. */
export const authorOf = ({ user }: Session): CollabAuthor => {
  if (!user) throw new RpcError('UNAUTHORIZED', 'Not signed in');
  return { id: user.id, name: user.name };
};

/**
 * Sends an event to a session, or ends its stream once it has no user: a refused token signs a
 * session out before its next request tells the others.
 */
export const sendTo = <E>(
  {
    session,
    sink,
  }: { readonly session: Session; readonly sink: Pick<StreamSink<E>, 'emit' | 'error'> },
  event: E,
): void => {
  if (session.user) sink.emit(event);
  else sink.error(new RpcError('UNAUTHORIZED', 'Not signed in'));
};
