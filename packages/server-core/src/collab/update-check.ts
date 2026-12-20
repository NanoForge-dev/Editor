import * as Y from 'yjs';

import { COLLAB_TEXT } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

/**
 * Edits one update may hold. Yjs places each insert among those made at the same spot, so an
 * update of many of them costs their square.
 * shortcut: several such updates still add up, apply updates in a worker with a time limit if
 * members of a hosted project can't be trusted.
 */
const MAX_STRUCTS = 4000;
/** Characters one client may ever add to a doc: past what numbers hold, Yjs can't read it back. */
const MAX_CLOCK = 2 ** 32;

const refused = (message: string) => new RpcError('BAD_REQUEST', message);

/** Runs a Yjs decoder on a client's bytes: what it throws is the client's mistake. */
export const decoded = <T>(run: () => T): T => {
  try {
    return run();
  } catch {
    throw refused('Not a Yjs update');
  }
};

/**
 * Refuses a client's update before it touches the doc, which could not take half of it back: one
 * that builds on edits the doc does not have, or that holds anything but plain text of the shared
 * `Y.Text`. `reserved` is the Yjs client id of the server's own edits. Returns whether it inserts.
 */
export const checkUpdate = (doc: Y.Doc, update: Uint8Array, reserved: number): boolean => {
  const { structs, ds } = decoded(() => Y.decodeUpdate(update));
  if (structs.length > MAX_STRUCTS)
    throw new RpcError('PAYLOAD_TOO_LARGE', `An update has ${MAX_STRUCTS} edits at most`);
  /** The clock each client reaches with this update. */
  const known = new Map<number, number>();
  const clockOf = (client: number) => known.get(client) ?? Y.getState(doc.store, client);
  let last: number | undefined;
  for (const { id, length } of structs) {
    /** Yjs reads only the last block of a client that comes twice. */
    if (id.client !== last && known.has(id.client)) throw refused('Not a Yjs update');
    last = id.client;
    const clock = clockOf(id.client);
    if (id.clock > clock) throw refused('The update builds on changes the server does not have');
    const end = id.clock + length;
    /** An empty edit leaves Yjs's list of edits out of order. */
    if (length < 1 || end > MAX_CLOCK) throw refused('Not a Yjs update');
    if (end > clock && id.client === reserved)
      throw new RpcError('FORBIDDEN', 'This Yjs client id is the server’s');
    known.set(id.client, Math.max(clock, end));
  }
  for (const struct of structs) {
    if (struct instanceof Y.GC) continue;
    if (!(struct instanceof Y.Item)) throw refused('Not a Yjs update');
    const { id, origin, rightOrigin, parent, parentSub, content } = struct;
    for (const from of [origin, rightOrigin])
      if (from && from.clock >= (from.client === id.client ? id.clock : clockOf(from.client)))
        throw refused('The update builds on changes the server does not have');
    /** Where an edit is comes from its neighbours; only one without any names its parent. */
    const placed = origin || rightOrigin ? parent === null : (parent as unknown) === COLLAB_TEXT;
    const plain = content instanceof Y.ContentString || content instanceof Y.ContentDeleted;
    if (!placed || parentSub !== null || !plain)
      throw refused('A shared doc holds plain text only');
  }
  for (const [client, deletes] of ds.clients)
    if (deletes.some(({ clock, len }) => clock + len > clockOf(client)))
      throw refused('The update builds on changes the server does not have');
  return structs.length > 0;
};
