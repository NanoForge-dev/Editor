import * as Y from 'yjs';

import { type CommandOrigin, type TextEdit, applyTextEdits } from '@nanoforge-dev/editor-history';
import {
  type Disposable,
  Emitter,
  type Event,
  type Observable,
  ObservableValue,
  errorCodeOf,
} from '@nanoforge-dev/editor-kernel';
import {
  COLLAB_TEXT,
  type CollabAuthor,
  CollabContract,
  type CollabDocumentEvent,
  type CollabDocumentMessage,
  type CollabOperation,
  MAX_OPERATION_LABEL,
} from '@nanoforge-dev/editor-protocol';
import {
  type RpcClient,
  RpcError,
  type RpcErrorCode,
  type RpcSubscription,
} from '@nanoforge-dev/editor-rpc';

import { editsOfDelta, textSha1 } from './shared-text';
import { OPERATION, type SharedChange, SharedUndo, TYPING } from './shared-undo';

/** Waits between tries to join again, longer while the server keeps refusing. */
const RETRY_MS = [250, 1000, 3000, 10_000];
/** A join that got no refusal for this long took the edits it sent. */
const ACCEPTED_MS = 3000;
/** Pause in the edits after which a text of unknown state is checked against the file's hash. */
const RECHECK_MS = 300;
/** Refusals of the same edits after which the text is set aside and a new doc joined (ADR 0008). */
const MAX_REFUSALS = 2;

/** Changes of the server: other sessions, or the disk. */
const REMOTE = Symbol('remote');
/** Changes of a copy of the doc (`merge`): new to this document, and maybe to the server. */
const COPY = Symbol('copy');

/** A change of the shared text, as edits of the text before it. */
export interface SharedTextChange {
  readonly edits: readonly TextEdit[];
  /** Made by another session, or on disk or in a merged copy (`author` null). */
  readonly remote: boolean;
  /** An undo or a redo of this tab: made in the doc, for the editor showing it to follow. */
  readonly undone: boolean;
  readonly author: CollabAuthor | null;
  readonly origin: CommandOrigin | undefined;
}

/** An operation another session made on the shared text. */
export interface RemoteOperation {
  readonly label: string;
  readonly author: CollabAuthor;
  readonly before: string;
  readonly after: string;
}

/** An operation of this tab, undone by what is left of its own changes. */
export interface SharedOperation {
  /** False once its doc is closed or replaced: nothing can be reverted then. */
  readonly live: boolean;
  /** Undoes the operation, or makes it again when it was undone; told to the others by `label`. */
  revert(label: string, origin?: CommandOrigin): void;
  /** It left the history. */
  dispose(): void;
}

/** The whole state of a shared doc: merged into the same generation, it repeats nothing. */
export interface SharedCopy {
  readonly generation: string;
  readonly update: Uint8Array;
}

/** What the server said when this document first joined. */
export interface SharedJoin {
  /** sha1 of the file as the server last read or wrote it. */
  readonly hash: string;
  /** The shared text had changes the file does not have. */
  readonly dirty: boolean;
}

/**
 * The shared doc of one text file (ADR 0008), joined through `collab.document`: its Yjs doc, the
 * handshake on each connection, saves by the server, and whether the text is the file's.
 *
 * Errors follow the contract: any refusal joins again after a wait that grows; another generation,
 * or the same edits refused twice, set this document's text aside (`onDidReset`) and join a new doc.
 */
export class SharedDocument implements Disposable {
  private _doc = new Y.Doc();
  private _undo!: SharedUndo;
  private _subscription: RpcSubscription<CollabDocumentMessage> | undefined;
  /** The subscription the server welcomed: edits go to it before its `sync`, after the catch-up. */
  private _welcomed: RpcSubscription<CollabDocumentMessage> | undefined;
  private _generation: string | undefined;
  /** The handshake of the current connection is done: edits reach the server. */
  private readonly _connected = new ObservableValue(false);
  private readonly _dirty = new ObservableValue(true);
  private readonly _onDidChange = new Emitter<SharedTextChange>();
  private readonly _onDidReceiveOperation = new Emitter<RemoteOperation>();
  private readonly _onDidMerge = new Emitter<void>();
  private readonly _onDidMove = new Emitter<{ path: string; author: CollabAuthor | null }>();
  private readonly _onDidDelete = new Emitter<{ author: CollabAuthor | null }>();
  private readonly _onDidReset = new Emitter<{ aside: string }>();
  private readonly _saves = new Map<
    number,
    { resolve: () => void; reject: (error: unknown) => void }
  >();
  private _request = 0;
  private _hash: string | undefined;
  /** A text known to be the file's: the text is dirty when it is not this one. */
  private _clean: string | undefined;
  private _join: SharedJoin | undefined;
  private _ready: Promise<void>;
  private _settle: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  private _tries = 0;
  private _refusals = 0;
  private _retry: ReturnType<typeof setTimeout> | undefined;
  private _accepted: ReturnType<typeof setTimeout> | undefined;
  private _recheck: ReturnType<typeof setTimeout> | undefined;
  /**
   * The doc that replaces this one, joining. Until its first `sync` the old one stays: its text is
   * the one shown, edited and copied, and nothing of it is sent.
   */
  private _next: { doc: Y.Doc; generation: string; hash: string } | undefined;
  private _origin: CommandOrigin | undefined;
  /** The operation being made, with the label the others get, if any. */
  private _operation: { readonly told?: CollabOperation } | undefined;
  private _author: CollabAuthor | null = null;
  private _closed = false;
  private readonly _online: () => void;

  /** Every change of the text, local or remote. */
  readonly onDidChange: Event<SharedTextChange> = this._onDidChange.event;
  /**
   * Another session made an operation. Those made while either side was away are not told: they
   * come merged with the rest.
   */
  readonly onDidReceiveOperation: Event<RemoteOperation> = this._onDidReceiveOperation.event;
  /** The file changed on disk, and that change was merged into the text. */
  readonly onDidMerge: Event<void> = this._onDidMerge.event;
  /** The file was renamed or moved: this document is closed, join `path`. */
  readonly onDidMove: Event<{ path: string; author: CollabAuthor | null }> = this._onDidMove.event;
  /** The file was deleted: this document is closed. */
  readonly onDidDelete: Event<{ author: CollabAuthor | null }> = this._onDidDelete.event;
  /**
   * The text was replaced by the one of a new doc (another generation, or edits the server keeps
   * refusing). `aside` is the text this document had: never merged, the user chooses.
   */
  readonly onDidReset: Event<{ aside: string }> = this._onDidReset.event;

  constructor(
    private readonly _rpc: RpcClient,
    readonly project: string,
    readonly path: string,
  ) {
    this._ready = this._waitReady();
    this._watch();
    this._subscribe();
    /** A lost socket ends no stream: the client subscribes again, and the server says welcome. */
    this._online = _rpc.state.subscribe((state) => {
      if (state === 'open') return;
      this._welcomed = undefined;
      this._connected.set(false);
    });
  }

  /** Resolves with the shared text there; rejects when the server refuses to share the file. */
  get ready(): Promise<void> {
    return this._ready;
  }

  /** What the server said on the first join (after `ready`). */
  get join(): SharedJoin | undefined {
    return this._join;
  }

  get text(): string {
    return this._text().toString();
  }

  /** Length of the text, without building it. */
  get length(): number {
    return this._text().length;
  }

  /** sha1 of the file as the server last read or wrote it. */
  get hash(): string | undefined {
    return this._hash;
  }

  /** The text differs from the file's as last saved or read. */
  get dirty(): Observable<boolean> {
    return this._dirty.readonly();
  }

  /** Edits reach the server now; while false they wait for the next connection. */
  get connected(): Observable<boolean> {
    return this._connected.readonly();
  }

  get closed(): boolean {
    return this._closed;
  }

  /**
   * Applies edits of the current text (as `applyTextEdits`) and returns their inverse. Their line
   * breaks take the text's line ending: a code editor keeps one, and would have to change the rest.
   */
  applyEdits(edits: readonly TextEdit[], origin?: CommandOrigin): TextEdit[] {
    const text = this.text;
    const eol = text.includes('\r\n') ? '\r\n' : text.includes('\n') ? '\n' : undefined;
    const own = eol
      ? edits.map((edit) => ({ ...edit, text: edit.text.replace(/\r?\n/g, eol) }))
      : edits;
    const { inverse } = applyTextEdits(text, own);
    this.change(own, origin);
    return inverse;
  }

  /**
   * Applies edits of the current text, non-overlapping, without computing their inverse. Outside
   * of `operate` they are typing.
   */
  change(edits: readonly TextEdit[], origin?: CommandOrigin): void {
    if (!edits.length) return;
    const text = this._text();
    /** An undo step is a word at most, as in the code editor. A line break or a paste is one alone. */
    const alone = edits.some((edit) => /\n|../.test(edit.text));
    if (!this._operation && (alone || edits.some((edit) => /^\s/.test(edit.text))))
      this._undo.breakTyping();
    this._origin = origin;
    try {
      this._doc.transact(
        () => {
          for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
            if (edit.end > edit.start) text.delete(edit.start, edit.end - edit.start);
            if (edit.text) text.insert(edit.start, edit.text);
          }
        },
        this._operation ? OPERATION : TYPING,
      );
      if (alone && !this._operation) this._undo.breakTyping();
    } finally {
      this._origin = undefined;
    }
  }

  /**
   * Runs `run`, whose changes of this doc are one operation: Ctrl+Z leaves it, `operation` undoes
   * it (undefined when nothing changed here). With a label, the others list it in their history.
   */
  operate<T>(
    label: string | undefined,
    run: () => T,
  ): { result: T; operation: SharedOperation | undefined } {
    const result: T[] = [];
    const change = this._undo.capture(() => this._operating(label, () => void result.push(run())));
    return { result: result[0]!, operation: change && this._operationOf(change) };
  }

  get canUndo(): boolean {
    return !this._closed && this._undo.canUndo;
  }

  get canRedo(): boolean {
    return !this._closed && this._undo.canRedo;
  }

  /** Undoes the last typing of this tab: never an operation, nor what others did. */
  undo(): boolean {
    return !this._closed && this._undo.undo();
  }

  redo(): boolean {
    return !this._closed && this._undo.redo();
  }

  /** The doc as it is, edits the server does not have included. Undefined before it joins. */
  copy(): SharedCopy | undefined {
    if (this._generation === undefined) return undefined;
    return { generation: this._generation, update: Y.encodeStateAsUpdate(this._doc) };
  }

  /** The text and the doc with what a copy adds, changing nothing. Undefined for another doc. */
  combine(copy: SharedCopy): { text: string; copy: SharedCopy } | undefined {
    const own = this.copy();
    if (own?.generation !== copy.generation) return undefined;
    const doc = new Y.Doc();
    try {
      for (const { update } of [own, copy]) Y.applyUpdate(doc, update);
      const text = doc.getText(COLLAB_TEXT).toString();
      return { text, copy: { ...own, update: Y.encodeStateAsUpdate(doc) } };
    } finally {
      doc.destroy();
    }
  }

  /** Adds what a copy has more, for everyone. False when it is of another doc: nothing changes. */
  merge(copy: SharedCopy): boolean {
    if (this._closed || copy.generation !== this._generation) return false;
    Y.applyUpdate(this._doc, copy.update, COPY);
    return true;
  }

  /** Asks the server to write the shared text to the file, everyone's edits included. */
  save(): Promise<void> {
    if (this._closed) return Promise.reject(new Error(`${this.path} is not shared anymore`));
    const request = ++this._request;
    return new Promise<void>((resolve, reject) => {
      this._saves.set(request, { resolve, reject });
      this._sendSave(request);
    });
  }

  dispose(): void {
    this._close(new Error(`${this.path} was closed`));
    this._onDidChange.dispose();
    this._onDidReceiveOperation.dispose();
    this._onDidMerge.dispose();
    this._onDidMove.dispose();
    this._onDidDelete.dispose();
    this._onDidReset.dispose();
  }

  private _text(): Y.Text {
    return this._doc.getText(COLLAB_TEXT);
  }

  private _operating(label: string | undefined, run: () => void): void {
    this._operation =
      label === undefined ? {} : { told: { label: label.slice(0, MAX_OPERATION_LABEL) } };
    try {
      run();
    } finally {
      this._operation = undefined;
    }
  }

  private _operationOf(made: SharedChange): SharedOperation {
    const undo = this._undo;
    const isLive = () => !this._closed && undo === this._undo;
    let change: SharedChange | undefined = made;
    return {
      get live() {
        return isLive();
      },
      revert: (label, origin) => {
        if (!change || !isLive()) return;
        const reverted = change;
        this._origin = origin;
        try {
          this._operating(label, () => (change = undo.revert(reverted)));
        } finally {
          this._origin = undefined;
        }
      },
      dispose: () => {
        if (change && isLive()) undo.drop(change);
        change = undefined;
      },
    };
  }

  private _waitReady(): Promise<void> {
    const ready = new Promise<void>((resolve, reject) => (this._settle = { resolve, reject }));
    ready.catch(() => undefined);
    return ready;
  }

  /** Follows the doc: changes go out, and are told as edits. */
  private _watch(): void {
    this._undo = new SharedUndo(this._text());
    this._doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      const operation = this._operation?.told;
      this._send({ type: 'update', update, ...(operation && { operation }) });
    });
    this._text().observe((event, transaction) => {
      this._updateDirty();
      this._scheduleRecheck();
      const { origin } = transaction;
      const remote = origin === REMOTE || origin === COPY;
      this._onDidChange.fire({
        edits: editsOfDelta(event.delta),
        remote,
        undone: origin instanceof Y.UndoManager,
        author: remote ? this._author : null,
        origin: remote ? undefined : this._origin,
      });
    });
  }

  private _subscribe(): void {
    this._connected.set(false);
    this._subscription = this._rpc.subscribe(
      CollabContract,
      'document',
      { project: this.project, path: this.path },
      (event) => this._receive(event),
      { onError: (error) => this._onError(error), onEnd: () => this._onEnd() },
    );
  }

  private _receive(event: CollabDocumentEvent): void {
    switch (event.type) {
      case 'welcome':
        return this._welcome(event);
      case 'sync':
        Y.applyUpdate(this._next?.doc ?? this._doc, event.update, REMOTE);
        return this._synced();
      case 'update':
        return this._update(event);
      case 'saved':
        this._settleSave(event.request, undefined);
        return this._onFile(event.hash);
      case 'save-failed':
        return this._settleSave(
          event.request,
          new RpcError(event.code as RpcErrorCode, event.message),
        );
      case 'merged':
        this._onFile(event.hash);
        return this._onDidMerge.fire();
      case 'moved':
        this._onDidMove.fire({ path: event.path, author: event.author });
        return this._close(new Error(`${this.path} was moved to ${event.path}`));
      case 'deleted':
        this._onDidDelete.fire({ author: event.author });
        return this._close(new Error(`${this.path} was deleted`));
    }
  }

  private _update({
    update,
    author,
    operation,
  }: Extract<CollabDocumentEvent, { type: 'update' }>): void {
    /** Of the text shown: the next doc's is not there yet. */
    const listed = operation && author && !this._next;
    const before = listed ? this.text : '';
    this._author = author;
    try {
      Y.applyUpdate(this._next?.doc ?? this._doc, update, REMOTE);
    } finally {
      this._author = null;
    }
    if (!listed) return;
    const after = this.text;
    if (after !== before)
      this._onDidReceiveOperation.fire({ label: operation.label, author, before, after });
  }

  private _welcome(event: Extract<CollabDocumentEvent, { type: 'welcome' }>): void {
    if (this._next)
      this._next = { doc: new Y.Doc(), generation: event.generation, hash: event.hash };
    else if (this._generation !== undefined && this._generation !== event.generation) {
      /** Docs of two generations never merge: the text would be there twice. */
      this._setAside();
      return;
    } else {
      this._generation = event.generation;
      this._welcomed = this._subscription;
      this._hash = event.hash;
    }
    const doc = this._next?.doc ?? this._doc;
    this._join ??= { hash: event.hash, dirty: event.dirty };
    this._subscription?.send({
      type: 'sync',
      generation: event.generation,
      vector: Y.encodeStateVector(doc),
    });
    this._subscription?.send({
      type: 'update',
      generation: event.generation,
      update: Y.encodeStateAsUpdate(doc, event.vector),
    });
    clearTimeout(this._accepted);
    this._accepted = setTimeout(() => (this._refusals = 0), ACCEPTED_MS);
  }

  private _synced(): void {
    const first = !this._connected.get() && this._settle !== undefined;
    /** Told before the connection: nobody saves, or sends, the old text as the new doc's. */
    const replaced = this._next !== undefined;
    if (this._next) this._replace(this._next);
    this._connected.set(true);
    this._tries = 0;
    if (!replaced) {
      if (first && this._join && !this._join.dirty && this._clean === undefined)
        this._clean = this.text;
      else if (this._hash) this._known(this._hash);
    }
    this._updateDirty();
    for (const request of this._saves.keys()) this._sendSave(request);
    if (first) {
      this._settle!.resolve();
      this._settle = undefined;
    }
  }

  /** The next doc takes this one's place, and its text the old one's (`onDidReset`). */
  private _replace(next: { doc: Y.Doc; generation: string; hash: string }): void {
    const aside = this.text;
    this._rejectReplaced();
    this._doc.destroy();
    this._next = undefined;
    this._doc = next.doc;
    this._generation = next.generation;
    this._welcomed = this._subscription;
    this._clean = undefined;
    this._watch();
    this._known(next.hash);
    this._onDidReset.fire({ aside });
  }

  /** The server read or wrote the file: of the doc it shares, which may still be the next one. */
  private _onFile(hash: string): void {
    if (this._next) this._next.hash = hash;
    else this._known(hash);
  }

  /** The file holds a text whose sha1 is `hash`: is it this one? */
  private _known(hash: string): void {
    this._hash = hash;
    const text = this.text;
    void textSha1(text).then((sha1) => {
      if (this._closed || this.text !== text) return;
      this._clean = sha1 === hash ? text : undefined;
      this._updateDirty();
    });
  }

  /**
   * Joined dirty, the doc does not know the file's text: an edit may bring the text back to it
   * (revert, undo), which the sha1 of the text tells once the edits pause.
   */
  private _scheduleRecheck(): void {
    if (this._clean !== undefined || this._hash === undefined) return;
    clearTimeout(this._recheck);
    this._recheck = setTimeout(() => {
      this._recheck = undefined;
      if (!this._closed && this._clean === undefined && this._hash) this._known(this._hash);
    }, RECHECK_MS);
  }

  private _updateDirty(): void {
    const clean = this._clean;
    const text = this._text();
    this._dirty.set(
      clean === undefined || text.length !== clean.length || text.toString() !== clean,
    );
  }

  private _send(message: {
    type: 'update';
    update: Uint8Array;
    operation?: CollabOperation;
  }): void {
    if (this._subscription && this._subscription === this._welcomed && this._generation)
      this._subscription.send({ ...message, generation: this._generation });
  }

  private _sendSave(request: number): void {
    if (this._connected.get() && this._generation)
      this._subscription?.send({ type: 'save', generation: this._generation, request });
  }

  private _settleSave(request: number | null, error: unknown): void {
    const save = request === null ? undefined : this._saves.get(request);
    if (!save) return;
    this._saves.delete(request!);
    if (error) save.reject(error);
    else save.resolve();
  }

  private _rejectSaves(error: unknown): void {
    for (const save of this._saves.values()) save.reject(error);
    this._saves.clear();
  }

  /** They were asked for this text, not for the one of the next doc. */
  private _rejectReplaced(): void {
    this._rejectSaves(new Error(`${this.path} was not saved: its shared text was replaced`));
  }

  private _onError(error: RpcError): void {
    this._subscription = undefined;
    this._connected.set(false);
    if (this._closed) return;
    if (this._settle && this._join === undefined) {
      /** Never joined: the file is not shared (not a text file, too large, a hosted editor). */
      this._settle.reject(error);
      this._settle = undefined;
      this._close(error);
      return;
    }
    const code = errorCodeOf(error);
    if (code === 'CONFLICT') return this._setAside();
    if (code === 'BAD_REQUEST' || code === 'PAYLOAD_TOO_LARGE') {
      clearTimeout(this._accepted);
      if (++this._refusals >= MAX_REFUSALS) return this._setAside();
    }
    this._later();
  }

  private _onEnd(): void {
    this._subscription = undefined;
    this._connected.set(false);
    if (!this._closed) this._later();
  }

  private _later(): void {
    clearTimeout(this._retry);
    const wait = RETRY_MS[Math.min(this._tries++, RETRY_MS.length - 1)];
    this._retry = setTimeout(() => {
      this._retry = undefined;
      if (!this._closed) this._subscribe();
    }, wait);
  }

  /** Joins with a new doc, which never merges with this one: it replaces it once synced. */
  private _setAside(): void {
    this._refusals = 0;
    this._rejectReplaced();
    this._subscription?.dispose();
    this._subscription = undefined;
    this._connected.set(false);
    this._next = { doc: new Y.Doc(), generation: '', hash: '' };
    this._later();
  }

  private _close(error: unknown): void {
    if (this._closed) return;
    this._closed = true;
    this._online();
    clearTimeout(this._retry);
    clearTimeout(this._accepted);
    clearTimeout(this._recheck);
    this._subscription?.dispose();
    this._subscription = undefined;
    this._connected.set(false);
    this._rejectSaves(error);
    this._settle?.reject(error);
    this._settle = undefined;
    this._doc.destroy();
  }
}
