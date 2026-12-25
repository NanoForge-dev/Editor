import type { Disposable } from '@nanoforge-dev/editor-kernel';

import { decode, encode, hasTags } from '../codec/codec';
import type { ClientMessage, ServerMessage, StreamDefinition } from '../contract/contract.type';
import { RpcError } from '../error/rpc.exception';
import { type StreamEntry, toRpcError } from './router-entries';
import type {
  CallInfo,
  MessageRate,
  RouterOptions,
  StreamCleanup,
  StreamSink,
} from './router.type';

const DEFAULT_MESSAGE_LENGTH = 1024 * 1024;
const DEFAULT_MESSAGE_RATE: MessageRate = { burst: 600, perSecond: 200 };
/** Characters of a message that count as one more message against the rate. */
const RATE_STEP = 16 * 1024;
/** Characters a connection's two-way streams may have waiting before one that adds more is cut off. */
const MAX_QUEUED_LENGTH = 32 * 1024 * 1024;
/** Streams one connection may have at once: far more than an editor's tabs and panels need. */
const MAX_SUBSCRIPTIONS = 500;

interface Subscription {
  readonly id: number;
  readonly controller: AbortController;
  readonly call: CallInfo;
  readonly definition: StreamDefinition | undefined;
  queue: string[];
  /** Characters in `queue`. */
  queued: number;
  onMessage?: (message: unknown) => void;
  cleanup?: StreamCleanup;
  closed: boolean;
  /** Ended (or failed) while events still waited: it goes once they and the end are sent. */
  finishing?: boolean;
}

export class RpcSession implements Disposable {
  private readonly _subscriptions = new Map<number, Subscription>();
  private _blocked = false;
  private _closed = false;
  /** What the connection may still send now, refilled as time passes (see {@link MessageRate}). */
  private _allowance: number;
  private _refilledAt = Date.now();

  constructor(
    private readonly _lookup: (key: string) => StreamEntry<object> | undefined,
    private readonly _context: object,
    private readonly _send: (message: string) => boolean,
    private readonly _options: RouterOptions<object>,
  ) {
    this._allowance = this._rate.burst;
  }

  get subscriptionCount(): number {
    return this._subscriptions.size;
  }

  async receive(raw: string): Promise<void> {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    /** Subscription ids are the client's integer counter: anything else is a broken message. */
    if (message.t !== 'ping' && !Number.isSafeInteger(message.id)) return;
    switch (message.t) {
      case 'ping':
        this._write({ t: 'pong' });
        return;
      case 'unsub':
        this._close(message.id);
        return;
      case 'sub':
        await this._subscribe(message);
        return;
      case 'send':
        this._receiveOn(message, raw);
        return;
    }
  }

  /** Flushes queued events after back-pressure. */
  drain(): void {
    this._blocked = false;
    for (const subscription of this._subscriptions.values()) {
      while (subscription.queue.length && !this._blocked) {
        const text = subscription.queue.shift()!;
        subscription.queued -= text.length;
        this._blocked = !this._send(text);
      }
      if (!subscription.queue.length && subscription.finishing)
        this._subscriptions.delete(subscription.id);
      if (this._blocked) return;
    }
  }

  dispose(): void {
    this._closed = true;
    for (const id of [...this._subscriptions.keys()]) this._close(id);
  }

  private async _subscribe(message: Extract<ClientMessage, { t: 'sub' }>): Promise<void> {
    const key = `${message.ns}.${message.topic}`;
    const found = this._lookup(key);
    /** `authorize` reads the namespace: only the registered one, not another split of the key. */
    const entry = found?.namespace === message.ns ? found : undefined;
    const call: CallInfo = {
      namespace: message.ns,
      name: message.topic,
      kind: 'stream',
      public: false,
    };
    if (this._subscriptions.has(message.id)) return;
    const full = this._subscriptions.size >= MAX_SUBSCRIPTIONS;
    const subscription: Subscription = {
      id: message.id,
      controller: new AbortController(),
      call,
      definition: entry?.definition,
      queue: [],
      queued: 0,
      closed: false,
    };
    this._subscriptions.set(message.id, subscription);
    try {
      if (full || !this._allow(1))
        throw new RpcError('TOO_MANY_REQUESTS', 'Too many subscriptions on this connection');
      if (!entry) throw new RpcError('NOT_FOUND', `Unknown RPC stream "${key}"`);
      await this._options.authorize?.(this._context, call);
      const params = entry.definition.params.parse(message.params);
      const sink: StreamSink<unknown, unknown> = {
        emit: (event) => {
          if (subscription.controller.signal.aborted) return;
          this._emit(message.id, subscription, entry.definition.event.parse(event));
        },
        onMessage: (listener) => {
          subscription.onMessage = listener;
        },
        end: () => this._finish(message.id, { t: 'end', id: message.id }),
        error: (error) => this._fail(message.id, error, call),
      };
      const cleanup = await entry.handler(
        params,
        { ...this._context, signal: subscription.controller.signal },
        sink,
      );
      if (subscription.controller.signal.aborted) {
        disposeCleanup(cleanup);
      } else if (cleanup) {
        subscription.cleanup = cleanup;
      }
    } catch (error) {
      this._fail(message.id, error, call);
    }
  }

  /** A message of the subscriber. One that is refused ends its subscription with the reason. */
  private _receiveOn(message: Extract<ClientMessage, { t: 'send' }>, raw: string): void {
    const subscription = this._subscriptions.get(message.id);
    if (!subscription?.onMessage || subscription.closed) return;
    const { definition } = subscription;
    try {
      if (!definition?.message) throw new RpcError('BAD_REQUEST', 'This stream takes no message');
      const max = definition.maxMessageLength ?? DEFAULT_MESSAGE_LENGTH;
      if (raw.length > max)
        throw new RpcError('PAYLOAD_TOO_LARGE', `A message has ${max} characters at most`);
      if (!this._allow(1 + raw.length / RATE_STEP))
        throw new RpcError('TOO_MANY_REQUESTS', 'Too many messages: slow down');
      let data: unknown;
      try {
        data = hasTags(raw) ? decode(JSON.stringify(message.data)) : message.data;
      } catch {
        throw new RpcError('BAD_REQUEST', 'Malformed message');
      }
      subscription.onMessage(definition.message.parse(data));
    } catch (error) {
      this._fail(message.id, error, subscription.call);
    }
  }

  private get _rate(): MessageRate {
    return this._options.messageRate ?? DEFAULT_MESSAGE_RATE;
  }

  /** Takes `cost` from the connection's allowance; false when it has spent it. */
  private _allow(cost: number): boolean {
    const { burst, perSecond } = this._rate;
    const now = Date.now();
    const refill = (Math.max(0, now - this._refilledAt) / 1000) * perSecond;
    this._allowance = Math.min(burst, this._allowance + refill);
    this._refilledAt = now;
    if (cost > this._allowance) return false;
    this._allowance -= cost;
    return true;
  }

  /** Characters waiting on the two-way streams. */
  private get _queued(): number {
    let queued = 0;
    for (const each of this._subscriptions.values())
      if (each.definition?.message) queued += each.queued;
    return queued;
  }

  private _emit(id: number, subscription: Subscription, event: unknown): void {
    const data = encode(event);
    /** `encode` gives undefined for a value JSON can't hold: throw, as the parse used to. */
    if (data === undefined) throw new TypeError('A stream event must be a JSON value');
    /** Splice the encoded event: same text as `JSON.stringify({ t, id, data })`, without re-parsing it. */
    const text = `{"t":"event","id":${id},"data":${data}}`;
    if (this._blocked) {
      if (subscription.definition?.coalesce) {
        subscription.queue = [text];
        subscription.queued = text.length;
        return;
      }
      subscription.queue.push(text);
      subscription.queued += text.length;
      const max = this._options.maxQueuedEvents ?? 10_000;
      const tooMany = subscription.queue.length > max;
      if (!subscription.definition?.message) {
        if (tooMany) subscription.queued -= subscription.queue.shift()!.length;
      } else if (tooMany || this._queued > MAX_QUEUED_LENGTH) {
        subscription.queue = [];
        subscription.queued = 0;
        const error = new RpcError('UNAVAILABLE', 'The connection is too slow: subscribe again');
        this._fail(id, error, subscription.call);
      }
      return;
    }
    this._blocked = !this._send(text);
  }

  private _fail(id: number, error: unknown, call: CallInfo): void {
    const rpcError = toRpcError(error);
    if (rpcError.code === 'INTERNAL') this._options.onError?.(error, call);
    this._finish(id, { t: 'error', id, error: rpcError.toJSON() });
  }

  /**
   * Ends a subscription with its last message. Events still queued by back-pressure go first:
   * the end waits behind them, and the subscription goes once they are sent.
   */
  private _finish(id: number, message: ServerMessage): void {
    const subscription = this._subscriptions.get(id);
    if (!subscription?.queue.length || subscription.finishing) {
      this._write(message);
      this._close(id);
      return;
    }
    const text = JSON.stringify(message);
    subscription.queue.push(text);
    subscription.queued += text.length;
    subscription.finishing = true;
    subscription.closed = true;
    subscription.controller.abort();
    disposeCleanup(subscription.cleanup);
  }

  private _write(message: ServerMessage): void {
    if (this._closed && message.t !== 'end') return;
    this._blocked = !this._send(JSON.stringify(message)) || this._blocked;
  }

  private _close(id: number): void {
    const subscription = this._subscriptions.get(id);
    if (!subscription || subscription.closed) return;
    subscription.closed = true;
    subscription.controller.abort();
    this._subscriptions.delete(id);
    disposeCleanup(subscription.cleanup);
  }
}

const disposeCleanup = (cleanup: StreamCleanup) => {
  if (!cleanup) return;
  if (typeof cleanup === 'function') cleanup();
  else cleanup.dispose();
};
