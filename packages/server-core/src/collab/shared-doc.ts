import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';

import { COLLAB_TEXT } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import { type DocStore, type StoredDoc, UnreadableDocError } from './doc-store';
import { textHunks } from './text-hunks';

/** Largest stored doc: its text, plus what Yjs remembers of its edits. */
export const MAX_DOC_BYTES = 16 * 1024 * 1024;

/** The text of a file as the server last read or wrote it. */
export interface DiskText {
  readonly text: string;
  readonly hash: string;
}

const textOf = (doc: Y.Doc) => doc.getText(COLLAB_TEXT);

const docOf = (...updates: Uint8Array[]): Y.Doc => {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc;
};

/**
 * The shared doc of one file, stored as it changes.
 *
 * `_base` is the doc as it was when the server last read or wrote the file: its text is the
 * file's. A change on disk is made there, as an edit of that state, and merges into the live doc
 * like any edit made at the same time: what nobody saved yet stays.
 */
export class SharedDoc {
  readonly generation: string;
  private readonly _live: Y.Doc;
  private readonly _base: Y.Doc;
  private _hash: string;
  private _size: number;
  /** Updates were added since the file was last written whole: writing it again may shrink it. */
  private _grown: boolean;
  /** An update could not be stored: the next one writes the whole doc. */
  private _behind = false;

  /**
   * The doc of a file: the stored one, brought up to the file's text, else a new one. Throws
   * `UnreadableDocError` when the stored one is lost.
   */
  static load(store: DocStore, path: string, disk: DiskText): SharedDoc {
    const stored = store.read(path);
    if (stored) {
      const doc = readable(path, () => new SharedDoc(store, path, stored));
      if (stored.hash !== disk.hash) doc.merge(disk);
      else if (!stored.whole) doc._write();
      return doc;
    }
    const base = new Y.Doc();
    textOf(base).insert(0, disk.text);
    const doc = new SharedDoc(store, path, {
      generation: randomUUID(),
      hash: disk.hash,
      base: Y.encodeStateAsUpdate(base),
      updates: [],
    });
    doc._write();
    return doc;
  }

  /** The unsaved text of a stored doc, undefined when its file has it all. */
  static unsavedText(path: string, { base, updates }: StoredDoc): string | undefined {
    return readable(path, () => {
      const text = textOf(docOf(base, ...updates)).toString();
      return text === textOf(docOf(base)).toString() ? undefined : text;
    });
  }

  private constructor(
    private readonly _store: DocStore,
    readonly path: string,
    stored: StoredDoc,
  ) {
    this.generation = stored.generation;
    this._hash = stored.hash;
    this._base = docOf(stored.base);
    this._live = docOf(stored.base, ...stored.updates);
    this._size = [stored.base, ...stored.updates].reduce((size, { length }) => size + length, 0);
    this._grown = stored.updates.length > 0;
  }

  /** sha1 of the file as last read or written. */
  get hash(): string {
    return this._hash;
  }

  get text(): string {
    return textOf(this._live).toString();
  }

  /** The shared text is not the file's. */
  get dirty(): boolean {
    const live = textOf(this._live);
    const base = textOf(this._base);
    return live.length !== base.length || live.toString() !== base.toString();
  }

  get vector(): Uint8Array {
    return Y.encodeStateVector(this._live);
  }

  /** The update a client lacks, given its state vector. */
  diff(vector: Uint8Array): Uint8Array {
    return decoded(() => Y.encodeStateAsUpdate(this._live, vector));
  }

  /**
   * Applies and stores a client's update. Returns what it changed, to relay; undefined when it
   * brought nothing. Throws, leaving the doc as it was, when it does not decode or is too large.
   */
  apply(update: Uint8Array): Uint8Array | undefined {
    if (this._size + update.length > MAX_DOC_BYTES && this._grown) this._write();
    if (this._size + update.length > MAX_DOC_BYTES)
      throw new RpcError('PAYLOAD_TOO_LARGE', `${this.path} is too large to be shared`);
    /** Decoded whole first: `applyUpdate` would keep what it read before an error. */
    decoded(() => Y.decodeUpdate(update));
    const change = decoded(() => this._apply(update));
    const { store } = this._live;
    if (store.pendingStructs || store.pendingDs) {
      /** It builds on edits the server never got: kept, they would wait (and weigh) forever. */
      store.pendingStructs = null;
      store.pendingDs = null;
      if (change) this._append(change);
      throw new RpcError('BAD_REQUEST', 'The update builds on changes the server does not have');
    }
    if (change) this._append(change);
    return change;
  }

  /** The text to write now, and what to call once the file holds it. */
  snapshot(): { text: string; saved: (hash: string) => void } {
    const update = Y.encodeStateAsUpdate(this._live, Y.encodeStateVector(this._base));
    return {
      text: this.text,
      saved: (hash) => {
        Y.applyUpdate(this._base, update);
        this._hash = hash;
        this._write();
      },
    };
  }

  /** Merges what the file holds now. Returns the change, undefined when the text stays the same. */
  merge(disk: DiskText): Uint8Array | undefined {
    const unsaved = this.snapshot();
    if (unsaved.text === disk.text) {
      unsaved.saved(disk.hash);
      return undefined;
    }
    const before = Y.encodeStateVector(this._base);
    const base = textOf(this._base);
    this._base.transact(() => {
      for (const { index, remove, insert } of textHunks(base.toString(), disk.text).reverse()) {
        base.delete(index, remove);
        base.insert(index, insert);
      }
    });
    const change = this._apply(Y.encodeStateAsUpdate(this._base, before));
    this._hash = disk.hash;
    this._write();
    return change;
  }

  private _apply(update: Uint8Array): Uint8Array | undefined {
    let change: Uint8Array | undefined;
    const keep = (made: Uint8Array) => {
      change = made;
    };
    this._live.on('update', keep);
    try {
      Y.applyUpdate(this._live, update);
    } finally {
      this._live.off('update', keep);
    }
    return change;
  }

  private _append(update: Uint8Array): void {
    if (this._behind) {
      this._write();
      return;
    }
    this._behind = true;
    this._size += this._store.append(this.path, update);
    this._behind = false;
    this._grown = true;
  }

  /** Stores the base, then what the live doc has on top of it, compacted. */
  private _write(): void {
    this._behind = true;
    this._size = this._store.write(this.path, {
      generation: this.generation,
      hash: this._hash,
      base: Y.encodeStateAsUpdate(this._base),
      updates: [Y.encodeStateAsUpdate(this._live, Y.encodeStateVector(this._base))],
    });
    this._behind = false;
    this._grown = false;
  }
}

/** Reads the Yjs updates of a stored doc: what they throw means it is lost. */
const readable = <T>(path: string, read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw new UnreadableDocError(path, error);
  }
};

/** Runs a Yjs decoder on a client's bytes: what it throws is the client's mistake. */
const decoded = <T>(run: () => T): T => {
  try {
    return run();
  } catch {
    throw new RpcError('BAD_REQUEST', 'Not a Yjs update');
  }
};
