import {
  type Disposable,
  Emitter,
  type Event,
  type Observable,
  ObservableValue,
} from '@nanoforge-dev/editor-kernel';
import { CollabContract, type CollabFiles } from '@nanoforge-dev/editor-protocol';
import { type RpcClient, RpcError } from '@nanoforge-dev/editor-rpc';

import { type RemoteOperation, SharedDocument } from './shared-document';

/** A shared document held by someone: dispose it when done. */
export interface SharedLease extends Disposable {
  readonly document: SharedDocument;
}

/** A doc nobody holds stays joined this long: the steps of one operation join it once. */
const LINGER_MS = 5000;
const NONE: CollabFiles = { open: [], unsaved: [] };

/**
 * The shared docs of the open project in a local editor (ADR 0008): one `SharedDocument` per file
 * for this tab, whoever holds it, and the project's list of shared files (`collab.files`).
 */
export class SharedDocuments implements Disposable {
  private readonly _documents = new Map<
    string,
    { document: SharedDocument; holders: number; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly _files = new ObservableValue<CollabFiles>(NONE);
  private readonly _watching: Disposable;
  private readonly _onDidReceiveOperation = new Emitter<RemoteOperation & { path: string }>();

  /** Another session made an operation on a doc this tab joined. */
  readonly onDidReceiveOperation: Event<RemoteOperation & { path: string }> =
    this._onDidReceiveOperation.event;

  constructor(
    private readonly _rpc: RpcClient,
    readonly project: string,
  ) {
    this._watching = this._watch();
  }

  /** The files a session has open, and those with unsaved shared text, as the server last said. */
  get files(): Observable<CollabFiles> {
    return this._files.readonly();
  }

  /** A shared doc exists for the file: a session has it open, or it has unsaved shared text. */
  exists(path: string): boolean {
    const { open, unsaved } = this._files.get();
    return open.includes(path) || unsaved.includes(path) || this._documents.has(path);
  }

  hasUnsaved(path: string): boolean {
    return this._files.get().unsaved.includes(path);
  }

  /** The shared doc of a file, when this tab joined it. */
  joined(path: string): SharedDocument | undefined {
    const document = this._documents.get(path)?.document;
    return document?.closed ? undefined : document;
  }

  /** Joins the shared doc of a file, or takes the one this tab already joined. */
  acquire(path: string): SharedLease {
    let entry = this._documents.get(path);
    if (!entry || entry.document.closed) {
      entry = { document: new SharedDocument(this._rpc, this.project, path), holders: 0 };
      entry.document.onDidReceiveOperation((operation) =>
        this._onDidReceiveOperation.fire({ ...operation, path }),
      );
      this._documents.set(path, entry);
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.holders++;
    const held = entry;
    let released = false;
    return {
      document: held.document,
      dispose: () => {
        if (released) return;
        released = true;
        if (--held.holders > 0) return;
        if (held.document.closed) return this._forget(path, held);
        held.timer = setTimeout(() => this._forget(path, held), LINGER_MS);
      },
    };
  }

  /**
   * Waits for a doc to be joined; false when the server does not share the file. Fails while the
   * server is away: an edit would wait for it with nothing said, and be made much later.
   */
  async join(document: SharedDocument): Promise<boolean> {
    let stop: (() => void) | undefined;
    const away = new Promise<never>((_resolve, reject) => {
      stop = this._rpc.state.subscribe((state) => {
        if (state !== 'reconnecting') return;
        reject(
          new RpcError(
            'UNAVAILABLE',
            'The editor server cannot be reached: try again once it is back',
          ),
        );
      });
    });
    try {
      return await Promise.race([
        away,
        document.ready.then(
          () => true,
          () => false,
        ),
      ]);
    } finally {
      stop?.();
    }
  }

  dispose(): void {
    this._watching.dispose();
    for (const [path, entry] of [...this._documents]) this._forget(path, entry);
    this._onDidReceiveOperation.dispose();
  }

  private _forget(
    path: string,
    entry: { document: SharedDocument; timer?: ReturnType<typeof setTimeout> },
  ): void {
    clearTimeout(entry.timer);
    if (this._documents.get(path) === entry) this._documents.delete(path);
    entry.document.dispose();
  }

  /** Follows `collab.files`, again after a wait when the stream fails. */
  private _watch(): Disposable {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: Disposable | undefined;
    const subscribe = () => {
      subscription = this._rpc.subscribe(
        CollabContract,
        'files',
        { project: this.project },
        (files) => this._files.set(files),
        {
          onError: () => {
            if (!disposed) timer = setTimeout(subscribe, 3000);
          },
        },
      );
    };
    subscribe();
    return {
      dispose: () => {
        disposed = true;
        clearTimeout(timer);
        subscription?.dispose();
      },
    };
  }
}
