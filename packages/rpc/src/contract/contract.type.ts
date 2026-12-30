import type { z } from 'zod';

export interface MethodDefinition<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  readonly input: I;
  readonly output: O;
  /** Callable without an authenticated session. */
  readonly public?: boolean;
}

export interface StreamDefinition<
  P extends z.ZodType = z.ZodType,
  E extends z.ZodType = z.ZodType,
  M extends z.ZodType = z.ZodType,
> {
  readonly params: P;
  readonly event: E;
  /**
   * When the client cannot keep up, only the latest pending event is kept (state snapshots).
   * Otherwise events are queued (change logs).
   */
  readonly coalesce?: boolean;
  /**
   * What a subscriber may send on the stream (`RpcSubscription.send`). Without it, it only
   * listens. Such a stream never loses an event: a client too slow to take them is cut off, and
   * subscribes again.
   */
  readonly message?: M;
  /** Longest message a subscriber may send, in characters once encoded (1 Mi by default). */
  readonly maxMessageLength?: number;
}

export type MethodMap = Record<string, MethodDefinition>;
export type StreamMap = Record<string, StreamDefinition>;

export interface Contract<
  N extends string = string,
  M extends MethodMap = MethodMap,
  S extends StreamMap = StreamMap,
> {
  readonly namespace: N;
  readonly methods: M;
  readonly streams: S;
}

export type MethodInput<C extends Contract, K extends keyof C['methods']> = z.input<
  C['methods'][K]['input']
>;
export type MethodOutput<C extends Contract, K extends keyof C['methods']> = z.output<
  C['methods'][K]['output']
>;
export type StreamParams<C extends Contract, K extends keyof C['streams']> = z.input<
  C['streams'][K]['params']
>;
export type StreamEvent<C extends Contract, K extends keyof C['streams']> = z.output<
  C['streams'][K]['event']
>;
/** What a subscriber sends on a stream; `never` when the stream only goes one way. */
export type StreamMessage<
  C extends Contract,
  K extends keyof C['streams'],
> = C['streams'][K] extends { readonly message: infer M extends z.ZodType } ? z.input<M> : never;

/** Wire messages of the WebSocket channel. */
export type ClientMessage =
  | { t: 'sub'; id: number; ns: string; topic: string; params: unknown }
  | { t: 'unsub'; id: number }
  | { t: 'send'; id: number; data: unknown }
  | { t: 'ping' };

export type ServerMessage =
  | { t: 'event'; id: number; data: unknown }
  | { t: 'error'; id: number; error: { code: string; message: string; data?: unknown } }
  | { t: 'end'; id: number }
  | { t: 'pong' };
