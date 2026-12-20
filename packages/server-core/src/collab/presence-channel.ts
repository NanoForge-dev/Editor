import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  modifyAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import * as Y from 'yjs';

import { RpcError, type StreamSink } from '@nanoforge-dev/editor-rpc';

import type { Session } from '../session/session-store';
import { authorOf, sendTo } from './author';

export type PresenceSink = StreamSink<{ update: Uint8Array }, { update: Uint8Array }>;

interface PresenceMember {
  readonly session: Session;
  readonly sink: PresenceSink;
  /** The entry of this member only: its own Yjs client. */
  readonly awareness: Awareness;
  client?: number;
}

interface AwarenessChange {
  readonly added: number[];
  readonly updated: number[];
  readonly removed: number[];
}

/** Presence of a project: relays each member's Yjs awareness entry to the others. */
export class PresenceChannel {
  private readonly _members = new Set<PresenceMember>();

  /** Adds a member and sends it the others' entries. Returns how it leaves. */
  join(session: Session, sink: PresenceSink): () => void {
    const awareness = new Awareness(new Y.Doc());
    /** The server has no presence of its own. */
    awareness.setLocalState(null);
    const member: PresenceMember = { session, sink, awareness };
    const relay = ({ added, updated, removed }: AwarenessChange) => {
      const clients = [...added, ...updated, ...removed];
      this._claim(member, clients);
      this._send(member, clients);
    };
    awareness.on('update', relay);
    let greeted = false;
    for (const other of this._members)
      if (other.client !== undefined && other.awareness.states.has(other.client)) {
        sink.emit({ update: encodeAwarenessUpdate(other.awareness, [other.client]) });
        greeted = true;
      }
    /** A first event even when alone: what the tab sends before it is lost. */
    if (!greeted) sink.emit({ update: encodeAwarenessUpdate(awareness, []) });
    this._members.add(member);
    sink.onMessage(({ update }) => this._receive(member, update));
    return () => {
      if (!this._members.delete(member)) return;
      if (member.client !== undefined) removeAwarenessStates(awareness, [member.client], 'left');
      awareness.off('update', relay);
      awareness.destroy();
    };
  }

  /** Ends the subscriptions of a session, or of everyone. */
  end(error: RpcError, session?: Session): void {
    for (const member of [...this._members])
      if (!session || member.session === session) member.sink.error(error);
  }

  private _receive(member: PresenceMember, update: Uint8Array): void {
    const user = authorOf(member.session);
    let stamped: Uint8Array;
    let entries = 0;
    try {
      stamped = modifyAwarenessUpdate(update, (state: unknown) => {
        entries++;
        if (state === null) return null;
        if (typeof state !== 'object' || Array.isArray(state)) throw new TypeError('Not a state');
        return { ...state, user };
      });
    } catch {
      throw new RpcError('BAD_REQUEST', 'Not a Yjs awareness update');
    }
    /** One entry that comes many times would be relayed whole as many times. */
    if (entries > 1) throw new RpcError('BAD_REQUEST', 'One awareness entry at a time');
    applyAwarenessUpdate(member.awareness, stamped, 'client');
    /** Its client and the server's own: an entry without a state tells no listener. */
    if (member.awareness.meta.size > 2)
      throw new RpcError('FORBIDDEN', 'A connection speaks for one Yjs client');
  }

  /** A member speaks for one Yjs client, which no other session can take. */
  private _claim(member: PresenceMember, clients: readonly number[]): void {
    const client = member.client ?? clients[0]!;
    if (clients.some((id) => id !== client))
      throw new RpcError('FORBIDDEN', 'A connection speaks for one Yjs client');
    if (member.client === client) return;
    for (const other of this._members) {
      if (other === member || other.client !== client) continue;
      if (other.session !== member.session)
        throw new RpcError('FORBIDDEN', 'Another session uses this Yjs client id');
      /** The same tab on a new connection: its entry stays, the old connection goes. */
      delete other.client;
      other.sink.end();
    }
    member.client = client;
  }

  private _send(from: PresenceMember, clients: number[]): void {
    const update = encodeAwarenessUpdate(from.awareness, clients);
    for (const member of this._members) if (member !== from) sendTo(member, { update });
  }
}
