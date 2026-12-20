import type { CollabAuthor } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { Session } from '../session/session-store';

/** Who a session's changes are from: its user, never anything a client says. */
export const authorOf = ({ user }: Session): CollabAuthor => {
  if (!user) throw new RpcError('UNAUTHORIZED', 'Not signed in');
  return { id: user.id, name: user.name };
};
