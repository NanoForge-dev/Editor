import type { z } from 'zod';

import type { Disposable } from '@nanoforge-dev/editor-kernel';

import type { Contract } from '../contract/contract.type';

/** Per call: cancel it (`signal`), or give up after `timeoutMs` with a `TIMEOUT` error. */
export interface CallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type RpcApi<C extends Contract> = {
  [K in keyof C['methods']]: (
    input: z.input<C['methods'][K]['input']>,
    options?: CallOptions,
  ) => Promise<z.output<C['methods'][K]['output']>>;
};

/** A stream being listened to. */
export interface RpcSubscription<M = never> extends Disposable {
  /**
   * Sends a message on a stream that takes some. Nothing is kept while the connection is down, nor
   * before the server's first event of each connection: a protocol starts again from that event.
   */
  send(message: M): void;
}

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** Minimal WebSocket surface (browser WebSocket, `ws`, test doubles). */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface RpcClientOptions {
  /** Origin of the editor server, e.g. `http://localhost:5173`. */
  baseUrl: string;
  fetch?: typeof fetch;
  /** Extra headers per call (active project, …). */
  headers?: () => Record<string, string>;
  createSocket?: (url: string) => SocketLike;
  heartbeatMs?: number;
  /** Reconnect delays in ms; the last one repeats. */
  reconnectDelays?: readonly number[];
}
