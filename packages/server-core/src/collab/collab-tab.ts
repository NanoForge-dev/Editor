import * as Y from 'yjs';

import {
  COLLAB_TEXT,
  CollabContract,
  type CollabDocumentEvent,
  type CollabDocumentMessage,
} from '@nanoforge-dev/editor-protocol';
import type { RpcClient, RpcError, RpcSubscription } from '@nanoforge-dev/editor-rpc';

type Message =
  | Omit<Extract<CollabDocumentMessage, { type: 'update' }>, 'generation'>
  | Omit<Extract<CollabDocumentMessage, { type: 'save' }>, 'generation'>;

/** Waits for `read` to give something truthy. */
export const until = async <T>(read: () => T, ms = 5000): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Still waiting after ${ms} ms: ${read}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** Test helper: a tab with a shared file open, speaking `collab.document` as an editor does. */
export class CollabTab {
  readonly events: CollabDocumentEvent[] = [];
  error: RpcError | undefined;
  ended = false;
  generation: string | undefined;
  private readonly _subscription: RpcSubscription<CollabDocumentMessage>;
  private _request = 0;

  constructor(
    client: RpcClient,
    project: string,
    path: string,
    /** The doc of a tab that joins again. */
    readonly doc = new Y.Doc(),
  ) {
    this._subscription = client.subscribe(
      CollabContract,
      'document',
      { project, path },
      (event) => this._receive(event),
      { onError: (error) => (this.error = error), onEnd: () => (this.ended = true) },
    );
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== this) this.send({ type: 'update', update });
    });
  }

  get text(): string {
    return this.doc.getText(COLLAB_TEXT).toString();
  }

  insert(index: number, text: string): void {
    this.doc.getText(COLLAB_TEXT).insert(index, text);
  }

  /** Replaces the first `find` of the text. */
  replace(find: string, by: string): void {
    const text = this.doc.getText(COLLAB_TEXT);
    const index = this.text.indexOf(find);
    this.doc.transact(() => {
      text.delete(index, find.length);
      text.insert(index, by);
    });
  }

  send(message: Message): void {
    if (this.generation) this.raw({ ...message, generation: this.generation });
  }

  raw(message: CollabDocumentMessage): void {
    this._subscription.send(message);
  }

  async save(): Promise<Extract<CollabDocumentEvent, { type: 'saved' | 'save-failed' }>> {
    const request = ++this._request;
    this.send({ type: 'save', request });
    return until(() =>
      this.events.find(
        (event): event is Extract<CollabDocumentEvent, { type: 'saved' | 'save-failed' }> =>
          (event.type === 'saved' || event.type === 'save-failed') && event.request === request,
      ),
    );
  }

  of<T extends CollabDocumentEvent['type']>(type: T): Extract<CollabDocumentEvent, { type: T }>[] {
    return this.events.filter(
      (event): event is Extract<CollabDocumentEvent, { type: T }> => event.type === type,
    );
  }

  /** Resolves once the first handshake is done. */
  ready(): Promise<unknown> {
    return until(() => this.of('sync').length || this.error);
  }

  close(): void {
    this._subscription.dispose();
  }

  private _receive(event: CollabDocumentEvent): void {
    this.events.push(event);
    if (event.type === 'welcome') {
      /** Docs of two generations never merge: a real client asks its user what to keep. */
      if (this.generation && this.generation !== event.generation) return;
      this.generation = event.generation;
      this.raw({
        type: 'sync',
        generation: event.generation,
        vector: Y.encodeStateVector(this.doc),
      });
      this.send({ type: 'update', update: Y.encodeStateAsUpdate(this.doc, event.vector) });
    }
    if (event.type === 'sync' || event.type === 'update')
      Y.applyUpdate(this.doc, event.update, this);
  }
}

/** Cuts the client's connection, as a network loss does: it connects again by itself. */
export const disconnect = (client: RpcClient): void =>
  (Reflect.get(client, '_socket') as { close(): void }).close();
