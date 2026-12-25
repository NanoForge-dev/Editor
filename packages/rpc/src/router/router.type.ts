import { type z } from 'zod';

import type { Disposable } from '@nanoforge-dev/editor-kernel';

import type { Contract } from '../contract/contract.type';

export interface CallInfo {
  readonly namespace: string;
  readonly name: string;
  readonly kind: 'method' | 'stream';
  readonly public: boolean;
}

export type HandlerContext<Ctx> = Ctx & { readonly signal: AbortSignal };

/** What a stream handler may return to be notified when the subscription ends. */
export type StreamCleanup = Disposable | (() => void) | undefined;

export interface StreamSink<E, M = never> {
  emit(event: E): void;
  /**
   * Receives what the subscriber sends (a stream with a `message`), in order. A message that
   * arrives before a listener is set is lost: a protocol starts with an event of the server. A
   * listener that throws ends the subscription with that error.
   */
  onMessage(listener: (message: M) => void): void;
  /** Ends the stream from the server side. */
  end(): void;
  error(error: unknown): void;
}

type MethodHandlers<C extends Contract, Ctx> = {
  [K in keyof C['methods']]: (
    input: z.output<C['methods'][K]['input']>,
    context: HandlerContext<Ctx>,
  ) => z.input<C['methods'][K]['output']> | Promise<z.input<C['methods'][K]['output']>>;
};

type StreamHandlers<C extends Contract, Ctx> = {
  [K in keyof C['streams']]: (
    params: z.output<C['streams'][K]['params']>,
    context: HandlerContext<Ctx>,
    sink: StreamSink<
      z.input<C['streams'][K]['event']>,
      C['streams'][K] extends { readonly message: infer M extends z.ZodType } ? z.output<M> : never
    >,
  ) => StreamCleanup | Promise<StreamCleanup>;
};

export type Implementation<C extends Contract, Ctx> = {
  methods: MethodHandlers<C, Ctx>;
} & (keyof C['streams'] extends never
  ? { streams?: StreamHandlers<C, Ctx> }
  : { streams: StreamHandlers<C, Ctx> });

export interface RouterOptions<Ctx> {
  /** Throws (typically `RpcError('UNAUTHORIZED')`) to refuse a call or subscription. */
  authorize?: (context: Ctx, call: CallInfo) => void | Promise<void>;
  /** Reports unexpected (non RpcError) failures. */
  onError?: (error: unknown, call: CallInfo) => void;
  /** Maximum queued events per subscription before dropping the oldest. */
  maxQueuedEvents?: number;
  /** What one connection may send on its streams (see {@link MessageRate}). */
  messageRate?: MessageRate;
}

/**
 * Rate cap of a connection's messages: `burst` at once, then `perSecond`. A long message counts
 * for several, one more per 16 Ki characters.
 */
export interface MessageRate {
  readonly burst: number;
  readonly perSecond: number;
}

export interface HttpResult {
  readonly status: number;
  readonly body: string;
}
