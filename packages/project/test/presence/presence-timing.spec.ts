import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { Doc } from 'yjs';

import { ObservableValue } from '@nanoforge-dev/editor-kernel';
import type { ConnectionState, RpcClient } from '@nanoforge-dev/editor-rpc';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import { PresenceService, pickColor } from '../../src/presence/presence-service';

/** A stream the service subscribed to: what it sent, and how the test ends it. */
interface FakeStream {
  readonly sent: Uint8Array[];
  readonly event: (update: Uint8Array) => void;
  readonly error: (error: RpcError) => void;
  disposed: boolean;
}

const fakeRpc = () => {
  const state = new ObservableValue<ConnectionState>('open');
  const streams: FakeStream[] = [];
  const rpc = {
    state: state.readonly(),
    subscribe: (
      _contract: unknown,
      _topic: string,
      _params: unknown,
      onEvent: (event: { update: Uint8Array }) => void,
      handlers: { onError: (error: RpcError) => void },
    ) => {
      const stream: FakeStream = {
        sent: [],
        event: (update) => onEvent({ update }),
        error: handlers.onError,
        disposed: false,
      };
      streams.push(stream);
      return {
        send: ({ update }: { update: Uint8Array }) => {
          if (!stream.disposed && state.get() === 'open') stream.sent.push(update);
        },
        dispose: () => (stream.disposed = true),
      };
    },
  } as unknown as RpcClient;
  return { rpc, state, streams };
};

/** What another tab reads of the entries a stream sent. */
const readBy = (stream: FakeStream) => {
  const other = new Awareness(new Doc());
  for (const update of stream.sent) applyAwarenessUpdate(other, update, 'server');
  const states = [...other.getStates()].filter(([client]) => client !== other.clientID);
  other.destroy();
  return states.map(([, state]) => state as Record<string, unknown>);
};

const YOU = { id: 'local', name: 'me' };

/** The server's first event on a stream, to a tab alone on the project. */
const greet = (stream: FakeStream) => {
  const nobody = new Awareness(new Doc());
  stream.event(encodeAwarenessUpdate(nobody, []));
  nobody.destroy();
};

describe('presence timing', () => {
  let services: PresenceService[];
  const start = (rpc: RpcClient) => {
    const service = new PresenceService(rpc, 'pong', YOU);
    services.push(service);
    return service;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    services = [];
  });

  afterEach(() => {
    for (const service of services) service.dispose();
    vi.useRealTimers();
  });

  it('sends its entry once greeted, then at most every 100 ms with the last state', async () => {
    const { rpc, streams } = fakeRpc();
    start(rpc).update({ file: 'a.ts' });
    const stream = streams[0]!;
    expect(stream.sent).toHaveLength(0);
    greet(stream);
    expect(stream.sent).toHaveLength(1);
    expect(readBy(stream)[0]).toMatchObject({ file: 'a.ts' });
    const service = services[0]!;
    service.update({ file: 'b.ts' });
    service.update({ file: 'c.ts' });
    service.update({ file: 'c.ts' });
    expect(stream.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(stream.sent).toHaveLength(2);
    expect(readBy(stream)[0]).toMatchObject({ file: 'c.ts', selection: null, entity: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(stream.sent).toHaveLength(2);
  });

  it('sends the renewal of an idle entry, so the others never time it out', () => {
    const { rpc, streams } = fakeRpc();
    const service = start(rpc);
    greet(streams[0]!);
    /**
     * What y-protocols does every 15 s for a quiet tab. Its clock is lib0's `Date.now`, bound when
     * the module loads, so fake timers can't reach it: the renewal is made by hand here.
     */
    const awareness = Reflect.get(service, '_awareness') as Awareness;
    awareness.setLocalState(awareness.getLocalState());
    expect(streams[0]!.sent).toHaveLength(2);
  });

  it('joins again with a new client after a refusal, waiting longer each time', async () => {
    const { rpc, streams } = fakeRpc();
    const service = start(rpc);
    const first = service.client.get();
    streams[0]!.error(new RpcError('TOO_MANY_REQUESTS', 'slow down'));
    await vi.advanceTimersByTimeAsync(999);
    expect(streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(streams).toHaveLength(2);
    expect(service.client.get()).not.toBe(first);
    greet(streams[1]!);
    expect(streams[1]!.sent).toHaveLength(1);

    streams[1]!.error(new RpcError('UNAVAILABLE', 'loaded again'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(streams).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(streams).toHaveLength(3);
  });

  it('stops once signed out, or when the project stays gone', async () => {
    const signedOut = fakeRpc();
    start(signedOut.rpc);
    signedOut.streams[0]!.error(new RpcError('UNAUTHORIZED', 'Not signed in'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signedOut.streams).toHaveLength(1);

    const gone = fakeRpc();
    start(gone.rpc);
    for (let lost = 0; lost < 5; lost++) {
      gone.streams.at(-1)!.error(new RpcError('NOT_FOUND', 'No such project'));
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(gone.streams).toHaveLength(5);
  });

  it('sends its entry again once greeted on a new connection, and forgets the others meanwhile', () => {
    const { rpc, state, streams } = fakeRpc();
    const service = start(rpc);
    greet(streams[0]!);
    const other = new Awareness(new Doc());
    other.setLocalState({
      user: { id: 'user-ada', name: 'ada' },
      color: 1,
      file: null,
      selection: null,
      entity: null,
    });
    streams[0]!.event(encodeAwarenessUpdate(other, [other.clientID]));
    expect(service.tabs.get().map(({ client }) => client)).toEqual([other.clientID]);

    state.set('reconnecting');
    expect(service.tabs.get()).toEqual([]);
    state.set('open');
    expect(streams[0]!.sent).toHaveLength(1);
    /** The server greets it again with the same entry. */
    streams[0]!.event(encodeAwarenessUpdate(other, [other.clientID]));
    expect(streams[0]!.sent).toHaveLength(2);
    expect(service.tabs.get().map(({ user }) => user.name)).toEqual(['ada']);
    other.destroy();
  });

  it('leaves out an entry that does not parse', () => {
    const { rpc, streams } = fakeRpc();
    const service = start(rpc);
    for (const state of [
      { color: 1, file: null, selection: null, entity: null },
      {
        user: { id: 'user-ada', name: 'ada' },
        color: 'red',
        file: null,
        selection: null,
        entity: null,
      },
      {
        user: { id: 'user-ada', name: 'ada' },
        color: 1,
        file: '../x',
        selection: null,
        entity: null,
      },
    ]) {
      const other = new Awareness(new Doc());
      other.setLocalState(state);
      streams[0]!.event(encodeAwarenessUpdate(other, [other.clientID]));
      other.destroy();
    }
    expect(service.tabs.get()).toEqual([]);
  });
});

describe('pickColor', () => {
  it('keeps its color unless an older tab has it, then takes a free one', () => {
    expect(pickColor(5, 2, [{ client: 9, color: 2 }])).toBe(2);
    expect(pickColor(5, 2, [{ client: 1, color: 2 }])).toBe(0);
    expect(
      pickColor(5, 0, [
        { client: 1, color: 0 },
        { client: 2, color: 1 },
      ]),
    ).toBe(2);
    const full = Array.from({ length: 8 }, (_, color) => ({ client: color, color }));
    expect(pickColor(99, 3, full)).toBe(3);
  });
});
