import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { toDisposable } from '@nanoforge-dev/editor-kernel';

import { RpcClient, RpcError, RpcRouter, defineContract, encode } from '../src';
import { connect, flush } from './fixtures/harness';

const Files = defineContract('fs', {
  methods: {
    read: {
      input: z.object({ path: z.string().min(1) }),
      output: z.object({ content: z.instanceof(Uint8Array), size: z.number() }),
    },
    fail: { input: z.null(), output: z.null() },
    version: { input: z.null(), output: z.string(), public: true },
  },
  streams: {
    changes: {
      params: z.object({ glob: z.string() }),
      event: z.object({ path: z.string() }),
    },
    status: { params: z.null(), event: z.number(), coalesce: true },
  },
});

const createRouter = () => {
  const emitters = new Map<string, (path: string) => void>();
  const enders = new Map<string, () => void>();
  let emitStatus: (n: number) => void = () => undefined;
  const cleanup = vi.fn();
  const internal = vi.fn();
  const router = new RpcRouter<{ user: string }>({
    authorize: (context, call) => {
      if (!call.public && context.user !== 'alice') throw new RpcError('UNAUTHORIZED', 'login');
    },
    onError: internal,
  });
  router.implement(Files, {
    methods: {
      read: ({ path }) => ({ content: new TextEncoder().encode(path), size: path.length }),
      fail: () => {
        throw new Error('database exploded');
      },
      version: () => '1.0.0',
    },
    streams: {
      changes: ({ glob }, _context, sink) => {
        emitters.set(glob, (path) => sink.emit({ path }));
        enders.set(glob, () => sink.end());
        return toDisposable(() => {
          emitters.delete(glob);
          cleanup(glob);
        });
      },
      status: (_params, _context, sink) => {
        emitStatus = (n) => sink.emit(n);
      },
    },
  });
  return {
    router,
    emitters,
    enders,
    cleanup,
    internal,
    emitStatus: (n: number) => emitStatus(n),
  };
};

describe('RPC calls', () => {
  it('calls typed methods with binary payloads', async () => {
    const { router } = createRouter();
    const { client } = connect(router);
    const result = await client.api(Files).read({ path: 'main.ts' });
    expect(new TextDecoder().decode(result.content)).toBe('main.ts');
    expect(result.size).toBe(7);
  });

  it('validates inputs', async () => {
    const { router } = createRouter();
    const { client } = connect(router);
    await expect(client.api(Files).read({ path: '' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('hides internal errors and reports them', async () => {
    const { router, internal } = createRouter();
    const { client } = connect(router);
    const error = await client
      .api(Files)
      .fail(null)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code: 'INTERNAL', message: 'Internal error' });
    expect(internal).toHaveBeenCalledOnce();
  });

  it('authorizes non public methods', async () => {
    const { router } = createRouter();
    const { client } = connect(router, { user: 'mallory' });
    await expect(client.api(Files).version(null)).resolves.toBe('1.0.0');
    await expect(client.api(Files).read({ path: 'x' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(client.call('fs.missing', null)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('RPC streams', () => {
  it('knows a stream by its own namespace only: the guard decides on it', async () => {
    const authorize = vi.fn();
    const router = new RpcRouter({ authorize });
    const log = vi.fn();
    router.implement(
      defineContract('plugin.@acme/shell', {
        methods: {},
        streams: { log: { params: z.null(), event: z.string() } },
      }),
      { methods: {}, streams: { log } },
    );
    const sent: string[] = [];
    const session = router.createSession({}, (message) => sent.push(message) > 0);
    const subscribe = (id: number, ns: string, topic: string) =>
      session.receive(JSON.stringify({ t: 'sub', id, ns, topic, params: null }));
    subscribe(1, 'plugin', '@acme/shell.log');
    await flush();
    expect(sent.join()).toContain('NOT_FOUND');
    expect(authorize).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    subscribe(2, 'plugin.@acme/shell', 'log');
    await flush();
    expect(authorize).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
  });

  it('delivers events until unsubscribed', async () => {
    const { router, emitters, cleanup } = createRouter();
    const { client } = connect(router);
    const events: string[] = [];
    const subscription = client.subscribe(Files, 'changes', { glob: '**/*.ts' }, (e) =>
      events.push(e.path),
    );
    await flush();
    emitters.get('**/*.ts')!('a.ts');
    await flush();
    subscription.dispose();
    await flush();
    expect(events).toEqual(['a.ts']);
    expect(cleanup).toHaveBeenCalledWith('**/*.ts');
  });

  it('resubscribes after a reconnection', async () => {
    const { router, emitters } = createRouter();
    const { client, sockets } = connect(router);
    const events: string[] = [];
    const reconnected = vi.fn();
    client.onDidReconnect(reconnected);
    client.subscribe(Files, 'changes', { glob: '*' }, (e) => events.push(e.path));
    await flush();
    sockets[0]!.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sockets).toHaveLength(2);
    expect(reconnected).toHaveBeenCalledOnce();
    emitters.get('*')!('after.ts');
    await flush();
    expect(events).toEqual(['after.ts']);
    expect(client.state.get()).toBe('open');
  });

  it('reports stream errors', async () => {
    const { router } = createRouter();
    const { client } = connect(router, { user: 'mallory' });
    const onError = vi.fn();
    client.subscribe(Files, 'changes', { glob: '*' }, () => undefined, { onError });
    await flush();
    await flush();
    expect(onError.mock.calls[0]![0]).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('coalesces snapshot streams under back-pressure', async () => {
    const { router, emitStatus } = createRouter();
    const { client, sockets } = connect(router);
    const values: number[] = [];
    client.subscribe(Files, 'status', null, (n) => values.push(n));
    await flush();
    const socket = sockets[0]!;
    socket.backpressure = true;
    /** Accepted, then the socket reports back-pressure. */
    emitStatus(1);
    emitStatus(2);
    emitStatus(3);
    socket.backpressure = false;
    socket.session!.drain();
    await flush();
    expect(values).toEqual([1, 3]);
  });

  it('ends a stream after the events back-pressure held back', async () => {
    const { router, emitters, enders, cleanup } = createRouter();
    const { client, sockets } = connect(router);
    const received: string[] = [];
    client.subscribe(Files, 'changes', { glob: '*' }, (event) => received.push(event.path), {
      onEnd: () => received.push('end'),
    });
    await flush();
    const socket = sockets[0]!;
    socket.backpressure = true;
    emitters.get('*')!('a.ts');
    emitters.get('*')!('b.ts');
    emitters.get('*')!('c.ts');
    enders.get('*')!();
    expect(cleanup).toHaveBeenCalledWith('*');
    socket.backpressure = false;
    socket.session!.drain();
    await flush();
    expect(received).toEqual(['a.ts', 'b.ts', 'c.ts', 'end']);
    expect(socket.session!.subscriptionCount).toBe(0);
  });

  it('closes dead connections through the heartbeat', async () => {
    vi.useFakeTimers();
    const { router } = createRouter();
    const { client, sockets } = connect(router, undefined, { heartbeatMs: 1000 });
    client.subscribe(Files, 'changes', { glob: '*' }, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.session!.receive = async () => undefined;
    await vi.advanceTimersByTimeAsync(2100);
    expect(sockets[0]!.readyState).toBe(3);
    vi.useRealTimers();
  });
});

describe('RPC stream events on the wire', () => {
  const Frames = defineContract('frames', {
    methods: {},
    streams: { tick: { params: z.null(), event: z.unknown() } },
  });

  it('sends the encoded event as is and revives tags only where they are', async () => {
    let emit: (event: unknown) => void = () => undefined;
    const router = new RpcRouter<{ user: string }>();
    router.implement(Frames, {
      methods: {},
      streams: { tick: (_params, _context, sink) => void (emit = (event) => sink.emit(event)) },
    });
    const { client, sockets } = connect(router);
    const received: unknown[] = [];
    client.subscribe(Frames, 'tick', null, (event) => received.push(event));
    await flush();
    const socket = sockets[0]!;
    const wire: string[] = [];
    const onmessage = socket.onmessage!;
    socket.onmessage = (event) => (wire.push(String(event.data)), onmessage(event));

    const events = [
      { bytes: new Uint8Array([0, 1, 255]), when: new Date('2026-11-23T10:00:00Z') },
      { $bin: 'x', other: 1 },
      { text: 'not a tag: "$bin":"AA==" "$date":"x"' },
      { entities: [{ id: 1, position: { x: 1.5, y: -2 } }], name: '\u2028 "quoted"' },
    ];
    for (const event of events) emit(event);
    await flush();

    const id = (JSON.parse(wire[0]!) as { id: number }).id;
    expect(wire).toEqual(
      events.map((event) => JSON.stringify({ t: 'event', id, data: JSON.parse(encode(event)) })),
    );
    expect(received).toEqual(events);
    expect((received[0] as { bytes: unknown }).bytes).toBeInstanceOf(Uint8Array);
    expect((received[0] as { when: unknown }).when).toBeInstanceOf(Date);
  });

  it('ignores a subscription whose id is not an integer', async () => {
    const handler = vi.fn();
    const router = new RpcRouter<{ user: string }>();
    router.implement(Frames, { methods: {}, streams: { tick: handler } });
    const sent: string[] = [];
    const session = router.createSession({ user: 'alice' }, (message) => sent.push(message) > 0);
    for (const id of ['1,"t":"end"', { n: 1 }, null, 1.5, Number.NaN, undefined]) {
      await session.receive(
        JSON.stringify({ t: 'sub', id, ns: 'frames', topic: 'tick', params: null }),
      );
      await session.receive(JSON.stringify({ t: 'unsub', id }));
    }
    expect(handler).not.toHaveBeenCalled();
    expect(session.subscriptionCount).toBe(0);
    expect(sent).toEqual([]);
    await session.receive(
      JSON.stringify({ t: 'sub', id: 7, ns: 'frames', topic: 'tick', params: null }),
    );
    expect(handler).toHaveBeenCalledOnce();
  });

  it('refuses an event JSON cannot hold, as before', async () => {
    let emit: (event: unknown) => void = () => undefined;
    const router = new RpcRouter<{ user: string }>();
    router.implement(Frames, {
      methods: {},
      streams: { tick: (_params, _context, sink) => void (emit = (event) => sink.emit(event)) },
    });
    const { client } = connect(router);
    client.subscribe(Frames, 'tick', null, () => undefined);
    await flush();
    expect(() => emit(undefined)).toThrow();
  });
});

describe('RpcRouter.implement', () => {
  const Greeter = defineContract('greeter', {
    methods: { hi: { input: z.null(), output: z.string() } },
    streams: { ticks: { params: z.null(), event: z.number() } },
  });

  it('registers nothing when a handler is missing', () => {
    const router = new RpcRouter<object>();
    expect(() => router.implement(Greeter, { methods: { hi: () => 'hi' } } as never)).toThrow(
      'Missing stream handler for greeter.ticks',
    );
    expect(() =>
      router.implement(Greeter, { methods: { hi: () => 'hi' }, streams: { ticks: () => {} } }),
    ).not.toThrow();
  });

  it('accepts a hand-written contract without streams', () => {
    const router = new RpcRouter<object>();
    const contract = { namespace: 'plain', methods: { hi: Greeter.methods.hi } };
    const implement = () =>
      router.implement(contract as never, { methods: { hi: () => 'hi' } } as never);
    const registration = implement();
    expect(implement).toThrow('RPC "plain.hi" is already implemented');
    registration.dispose();
    expect(implement).not.toThrow();
  });
});

describe('RpcClient timeouts', () => {
  /** A server that accepts the request and never answers. */
  const silent = () =>
    new RpcClient({
      baseUrl: 'http://editor.test',
      fetch: ((_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        )) as typeof fetch,
    });

  it('gives up after timeoutMs with a TIMEOUT error', async () => {
    await expect(silent().api(Files).version(null, { timeoutMs: 20 })).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
  });

  it('reports a cancelled call as cancelled, not timed out', async () => {
    const controller = new AbortController();
    const call = silent().api(Files).version(null, { signal: controller.signal, timeoutMs: 1000 });
    controller.abort();
    await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('two-way streams', () => {
  const Chat = defineContract('chat', {
    methods: {},
    streams: {
      room: {
        params: z.object({ name: z.string() }),
        event: z.string(),
        message: z.object({ text: z.string(), bytes: z.instanceof(Uint8Array).optional() }),
        maxMessageLength: 200,
      },
      listen: { params: z.null(), event: z.string() },
    },
  });

  const open = (
    options: { messageRate?: { burst: number; perSecond: number }; maxQueuedEvents?: number } = {},
  ) => {
    const received: { text: string; bytes?: Uint8Array | undefined }[] = [];
    const cleanup = vi.fn();
    let emit: (event: string) => void = () => undefined;
    const router = new RpcRouter<{ user: string }>(options);
    router.implement(Chat, {
      methods: {},
      streams: {
        room: ({ name }, _context, sink) => {
          emit = (event) => sink.emit(event);
          sink.onMessage((message) => {
            if (message.text === 'boom') throw new RpcError('FORBIDDEN', 'no');
            received.push(message);
          });
          sink.emit(`welcome to ${name}`);
          return cleanup;
        },
        listen: (_params, _context, sink) => void sink.emit('listening'),
      },
    });
    const { client, sockets } = connect(router);
    const events: string[] = [];
    const errors: string[] = [];
    const subscription = client.subscribe(
      Chat,
      'room',
      { name: 'a' },
      (event) => events.push(event),
      { onError: (error) => errors.push(error.code) },
    );
    return {
      client,
      sockets,
      subscription,
      received,
      cleanup,
      events,
      errors,
      emit: (event: string) => emit(event),
    };
  };

  it('carries messages to the server in order, bytes included', async () => {
    const { subscription, received, events } = open();
    await flush();
    expect(events).toEqual(['welcome to a']);
    subscription.send({ text: 'one', bytes: new Uint8Array([1, 2, 3]) });
    subscription.send({ text: 'two' });
    expect(received).toEqual([{ text: 'one', bytes: new Uint8Array([1, 2, 3]) }, { text: 'two' }]);
    subscription.dispose();
    subscription.send({ text: 'late' });
    expect(received).toHaveLength(2);
  });

  it.each([
    ['too long', 'PAYLOAD_TOO_LARGE', { text: 'x'.repeat(300) }],
    ['not of the contract', 'BAD_REQUEST', { text: 1 as unknown as string }],
    ['refused by the handler', 'FORBIDDEN', { text: 'boom' }],
  ])('ends the subscription on a message %s', async (_name, code, message) => {
    const { subscription, received, errors, cleanup } = open();
    await flush();
    subscription.send(message);
    subscription.send({ text: 'after' });
    await flush();
    expect(errors).toEqual([code]);
    expect(received).toEqual([]);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('ends the subscription on bytes that do not decode', async () => {
    const { sockets, errors } = open();
    await flush();
    await sockets[0]!.session!.receive(
      '{"t":"send","id":1,"data":{"text":"a","bytes":{"$bin":"***"}}}',
    );
    await flush();
    expect(errors).toEqual(['BAD_REQUEST']);
  });

  it('caps the rate per connection, and lets a slow sender go on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { subscription, received, errors } = open({
        messageRate: { burst: 3, perSecond: 1 },
      });
      await flush();
      for (let i = 0; i < 5; i++) {
        subscription.send({ text: `${i}` });
        vi.setSystemTime(Date.now() + 1100);
      }
      expect(received).toHaveLength(5);
      for (let i = 0; i < 4; i++) subscription.send({ text: 'fast' });
      await flush();
      expect(errors).toEqual(['TOO_MANY_REQUESTS']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cuts off a client too slow to take every event, instead of losing one', async () => {
    const { sockets, emit, errors, cleanup } = open({ maxQueuedEvents: 2 });
    await flush();
    sockets[0]!.backpressure = true;
    for (let i = 0; i < 4; i++) emit(`${i}`);
    await flush();
    expect(errors).toEqual(['UNAVAILABLE']);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('ignores a message on a stream that takes none', async () => {
    const { client, sockets } = open();
    const events: string[] = [];
    client.subscribe(Chat, 'listen', null, (event) => events.push(event));
    await flush();
    await sockets[0]!.session!.receive('{"t":"send","id":2,"data":"x"}');
    await sockets[0]!.session!.receive('{"t":"send","id":99,"data":"x"}');
    expect(events).toEqual(['listening']);
    expect(sockets[0]!.session!.subscriptionCount).toBe(2);
  });

  it('caps the streams of one connection, and what waits for a slow one over all of them', async () => {
    const { client } = open();
    const errors: string[] = [];
    const subscribe = () =>
      client.subscribe(Chat, 'listen', null, () => undefined, {
        onError: (error) => errors.push(error.code),
      });
    const all = Array.from({ length: 499 }, subscribe);
    await flush();
    expect(errors).toEqual([]);
    subscribe();
    await flush();
    expect(errors).toEqual(['TOO_MANY_REQUESTS']);
    all[0]!.dispose();
    subscribe();
    await flush();
    expect(errors).toHaveLength(1);

    const sent: string[] = [];
    const emits: ((event: string) => void)[] = [];
    const router = new RpcRouter<object>();
    router.implement(Chat, {
      methods: {},
      streams: {
        room: (_params, _context, sink) => void emits.push((event) => sink.emit(event)),
        listen: () => undefined,
      },
    });
    const session = router.createSession({}, (text) => {
      sent.push(text);
      return false;
    });
    for (let id = 1; id <= 3; id++)
      await session.receive(
        JSON.stringify({ t: 'sub', id, ns: 'chat', topic: 'room', params: { name: 'a' } }),
      );
    emits[0]!('the connection is slow from here');
    /** 15 Mi characters each: the third one is over for the connection, not for itself. */
    for (const emit of emits) emit('x'.repeat(15 * 1024 * 1024));
    expect(sent.filter((text) => text.includes('too slow'))).toHaveLength(1);
    expect(session.subscriptionCount).toBe(2);
  });
});
