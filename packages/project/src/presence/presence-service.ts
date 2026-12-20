import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import { Doc } from 'yjs';

import {
  type Disposable,
  DisposableStore,
  MutableDisposable,
  type Observable,
  ObservableValue,
  errorCodeOf,
  observe,
} from '@nanoforge-dev/editor-kernel';
import {
  type CollabAuthor,
  CollabContract,
  type LocalPresenceState,
  PRESENCE_COLORS,
  PresenceState,
} from '@nanoforge-dev/editor-protocol';
import type { ConnectionState, RpcClient, RpcSubscription } from '@nanoforge-dev/editor-rpc';

import type { Presence, PresenceChange, PresenceTab, PresenceUser } from './presence.type';

interface AwarenessChange {
  readonly added: number[];
  readonly updated: number[];
}

/**
 * At most one entry every 100 ms: a cursor still looks live to the others, and 10 messages a
 * second stay far under the connection's rate (200 a second, shared by all its streams).
 */
export const PRESENCE_THROTTLE_MS = 100;
/** Waits before joining again after a loss; the last one repeats. */
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
/** A stream that lived this long was not refused at once: the next loss waits from the start. */
const STABLE_MS = 60_000;
/** The project is gone for good when the server can't find it this many times in a row. */
const MAX_NOT_FOUND = 5;

/**
 * A tab's color: it keeps its own, unless a tab with a lower client id has it and a color is free.
 * The tab with the higher id moves, so two tabs never swap back and forth.
 */
export const pickColor = (
  client: number,
  color: number,
  others: readonly Pick<PresenceTab, 'client' | 'color'>[],
): number => {
  if (!others.some((other) => other.color === color && other.client < client)) return color;
  const used = new Set(others.map((other) => other.color));
  for (let free = 0; free < PRESENCE_COLORS; free++) if (!used.has(free)) return free;
  return color;
};

/** Tabs by user: the signed-in user first, this tab first among theirs, then by name. */
const byUser = (you: CollabAuthor, tabs: readonly PresenceTab[]): PresenceUser[] => {
  const users = new Map<string, PresenceTab[]>();
  for (const tab of tabs) users.set(tab.user.id, [...(users.get(tab.user.id) ?? []), tab]);
  return [...users.values()]
    .map((list) => ({ user: list[0]!.user, you: list[0]!.user.id === you.id, tabs: list }))
    .sort((a, b) => Number(b.you) - Number(a.you) || a.user.name.localeCompare(b.user.name));
};

/**
 * Presence of the open project over `collab.awareness` (ADR 0008). Imported from
 * `@nanoforge-dev/editor-project/presence-service`, on demand: Yjs stays out of the page's first
 * chunk and out of the SDK.
 */
export class PresenceService implements Presence, Disposable {
  private readonly _store = new DisposableStore();
  private readonly _subscription = this._store.add(
    new MutableDisposable<RpcSubscription<{ update: Uint8Array }>>(),
  );
  private readonly _tabs = new ObservableValue<readonly PresenceTab[]>([]);
  private readonly _users: ObservableValue<readonly PresenceUser[]>;
  private readonly _client = new ObservableValue(0);
  private _local: LocalPresenceState = { color: 0, file: null, selection: null, entity: null };
  private _awareness: Awareness | undefined;
  private _sentAt = -Infinity;
  private _pending: ReturnType<typeof setTimeout> | undefined;
  private _retry: ReturnType<typeof setTimeout> | undefined;
  private _failures = 0;
  private _notFound = 0;
  private _joinedAt = 0;
  /** The server sent this subscription's first event: a message sent before it is lost. */
  private _greeted = false;
  private _done = false;

  constructor(
    private readonly _rpc: RpcClient,
    private readonly _project: string,
    /** The signed-in user: the server stamps it on this tab's entry. */
    private readonly _you: CollabAuthor,
  ) {
    this._users = new ObservableValue<readonly PresenceUser[]>([
      { user: _you, you: true, tabs: [] },
    ]);
    this._join();
    this._store.add(observe(this._rpc.state, (state) => this._follow(state), { immediate: false }));
  }

  get tabs(): Observable<readonly PresenceTab[]> {
    return this._tabs.readonly();
  }

  get users(): Observable<readonly PresenceUser[]> {
    return this._users.readonly();
  }

  get client(): Observable<number> {
    return this._client.readonly();
  }

  update(change: PresenceChange): void {
    const next = { ...this._local, ...change };
    if (JSON.stringify(next) === JSON.stringify(this._local)) return;
    this._local = next;
    this._schedule();
  }

  dispose(): void {
    this._done = true;
    clearTimeout(this._pending);
    clearTimeout(this._retry);
    this._store.dispose();
    const awareness = this._awareness;
    this._awareness = undefined;
    awareness?.destroy();
  }

  /** Joins the channel with a new Yjs client: the server may have turned the old one away. */
  private _join(): void {
    const first = !this._awareness;
    this._awareness?.destroy();
    const awareness = new Awareness(new Doc());
    this._awareness = awareness;
    this._client.set(awareness.clientID);
    if (first) this._local = { ...this._local, color: awareness.clientID % PRESENCE_COLORS };
    /** Its own changes, and the renewal Yjs makes every 15 s so an idle tab does not expire. */
    awareness.on('update', ({ added, updated }: AwarenessChange, origin: unknown) => {
      if (
        this._greeted &&
        origin === 'local' &&
        [...added, ...updated].includes(awareness.clientID)
      )
        this._subscription.value?.send({
          update: encodeAwarenessUpdate(awareness, [awareness.clientID]),
        });
    });
    awareness.on('change', () => this._refresh());
    this._joinedAt = Date.now();
    this._greeted = false;
    this._subscription.value = this._rpc.subscribe(
      CollabContract,
      'awareness',
      { project: this._project },
      ({ update }) => {
        this._notFound = 0;
        applyAwarenessUpdate(awareness, update, 'server');
        /** The server's first event: from now on, what this tab sends gets through. */
        if (!this._greeted) {
          this._greeted = true;
          this._publish();
        }
      },
      {
        onError: (error) => this._lost(errorCodeOf(error)),
        onEnd: () => this._lost(undefined),
      },
    );
  }

  /**
   * The server drops this tab's entry when the socket closes, and greets it again on the new one:
   * the entry goes then. Meanwhile the others' entries are stale.
   */
  private _follow(state: ConnectionState): void {
    if (state === 'open') return;
    this._greeted = false;
    this._forgetOthers();
  }

  /**
   * The stream ended: joins again after a wait, unless signed out or the project is gone. A
   * refused message is not sent again: the new client sends its current state.
   */
  private _lost(code: string | undefined): void {
    this._subscription.clear();
    this._forgetOthers();
    if (this._done || code === 'UNAUTHORIZED') return;
    if (code === 'NOT_FOUND' && ++this._notFound >= MAX_NOT_FOUND) return;
    if (Date.now() - this._joinedAt >= STABLE_MS) this._failures = 0;
    const delay = RETRY_MS[Math.min(this._failures++, RETRY_MS.length - 1)];
    this._retry = setTimeout(() => this._join(), delay);
  }

  /**
   * Off the channel, the others' entries are stale. Their clocks go too: the server sends the same
   * entries again on the next join, and Yjs ignores a clock it already has.
   */
  private _forgetOthers(): void {
    const awareness = this._awareness;
    if (!awareness) return;
    const others = [...awareness.meta.keys()].filter((client) => client !== awareness.clientID);
    removeAwarenessStates(awareness, others, 'disconnect');
    for (const client of others) awareness.meta.delete(client);
  }

  private _schedule(): void {
    if (this._pending !== undefined) return;
    const wait = this._sentAt + PRESENCE_THROTTLE_MS - Date.now();
    if (wait <= 0) this._publish();
    else this._pending = setTimeout(() => this._publish(), wait);
  }

  /** A new clock each time: after a loss, the others ignore the one they saw leave. */
  private _publish(): void {
    clearTimeout(this._pending);
    this._pending = undefined;
    if (!this._awareness) return;
    this._sentAt = Date.now();
    this._awareness.setLocalState({ ...this._local });
  }

  /** Reads the others' entries; one that does not parse is left out. */
  private _refresh(): void {
    const awareness = this._awareness;
    if (!awareness) return;
    const tabs: PresenceTab[] = [];
    for (const [client, state] of awareness.getStates()) {
      if (client === awareness.clientID) continue;
      const parsed = PresenceState.safeParse(state);
      if (parsed.success) tabs.push({ client, ...parsed.data });
    }
    tabs.sort((a, b) => a.client - b.client);
    const color = pickColor(awareness.clientID, this._local.color, tabs);
    if (color !== this._local.color) {
      this._local = { ...this._local, color };
      this._schedule();
    }
    this._tabs.set(tabs);
    this._users.set(
      byUser(this._you, [{ client: awareness.clientID, user: this._you, ...this._local }, ...tabs]),
    );
  }
}
