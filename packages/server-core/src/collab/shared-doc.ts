import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';

import { COLLAB_TEXT } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import { sha1 } from '../util/hash';
import { type DocStore, type StoredDoc, UnreadableDocError } from './doc-store';
import { textHunks } from './text-hunks';
import { checkUpdate, decoded } from './update-check';

/** Largest stored doc: its text, plus what Yjs remembers of its edits. */
export const MAX_DOC_BYTES = 16 * 1024 * 1024;
/** What deletions may add past it, so that a full doc can shrink. */
const DELETE_ROOM = 1024 * 1024;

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
  private _live: Y.Doc;
  private readonly _base: Y.Doc;
  private _hash: string;
  private _size: number;
  /** Updates were added since the file was last written whole: writing it again may shrink it. */
  private _grown: boolean;
  private _broken = false;
  /** The store lacks something this doc did: the next change writes it whole. */
  private _behind = false;
  /** The save being written: what it adds to the base, and the live doc's state vector then. */
  private _saving: { hash: string; update: Uint8Array; vector: Uint8Array } | undefined;

  /**
   * The doc of a file: the stored one, brought up to the file's text, else a new one. Throws
   * `UnreadableDocError` when the stored one is lost.
   */
  static load(store: DocStore, path: string, disk: DiskText): SharedDoc {
    const read = store.read(path);
    if (read) {
      const stored = readable(path, () => savedAs(read, disk));
      /** A guess, and a wrong one would lose the text: it is kept where the user finds it. */
      if (stored.hash !== read.hash && stored.hash !== disk.hash)
        store.keepUnsaved(
          path,
          readable(path, () => textOf(docOf(stored.base)).toString()),
        );
      const doc = readable(path, () => new SharedDoc(store, path, stored));
      /** The text too: crafted edits may be stored in another order than the one they were saved in. */
      const known = stored.hash === disk.hash && textOf(doc._base).toString() === disk.text;
      if (!known) doc.merge(disk);
      else if (!read.whole || stored !== read) doc._write();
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

  /**
   * A change is in this doc that was not stored, or not returned to be relayed. Nobody may use it
   * any longer: load it again.
   */
  get broken(): boolean {
    return this._broken;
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
   * brought nothing. Throws when it is refused, leaving the doc as it was, or when it can't be
   * stored: the doc is then `broken`.
   */
  apply(update: Uint8Array): Uint8Array | undefined {
    const inserts = checkUpdate(this._live, update, this._base.clientID);
    const adds = inserts.some(({ content }) => content instanceof Y.ContentString);
    const max = adds ? MAX_DOC_BYTES : MAX_DOC_BYTES + DELETE_ROOM;
    if (this._size + update.length > max && this._grown) this._write();
    if (this._size + update.length > max)
      throw new RpcError('PAYLOAD_TOO_LARGE', `${this.path} is too large to be shared`);
    return this._whole(() => {
      const change = this._integrate(update);
      if (!change) return undefined;
      if (this._behind) this._write();
      else {
        this._size += this._store.append(this.path, change);
        this._grown = true;
      }
      return change;
    });
  }

  /**
   * Starts a save: the text to write, and what to call once the file holds it, or when it could
   * not be written. The store knows of the save first: a server that stops in between finds its
   * own text on disk, not a change.
   */
  save(): { text: string; saved: () => void; failed: () => void } {
    const { text } = this;
    const hash = sha1(text);
    const update = this._unsaved();
    this._saving = { hash, update, vector: this.vector };
    try {
      this._write();
    } catch {
      /** Saving the file matters more than the store, which `flush` writes later. */
    }
    const failed = () => {
      this._saving = undefined;
      this._behind = true;
      this.flush();
    };
    return { text, saved: () => this._saved(update, hash), failed };
  }

  /** Merges what the file holds now. Returns the change, undefined when the text stays the same. */
  merge(disk: DiskText): Uint8Array | undefined {
    if (this.text === disk.text) {
      this._saved(this._unsaved(), disk.hash);
      return undefined;
    }
    return this._whole(() => {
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
      this._saving = undefined;
      this._write();
      return change;
    });
  }

  /** Stores what the store lacks, if anything. */
  flush(): void {
    if (this._behind && !this._broken) this._write();
  }

  /** The file holds the doc as it was when `update` was all it had on top of the base. */
  private _saved(update: Uint8Array, hash: string): void {
    Y.applyUpdate(this._base, update);
    this._hash = hash;
    this._saving = undefined;
    this._behind = true;
    this.flush();
  }

  /** What the live doc has on top of the base. */
  private _unsaved(): Uint8Array {
    return Y.encodeStateAsUpdate(this._live, Y.encodeStateVector(this._base));
  }

  /** Runs a change that must be done to its end: the doc is broken when it throws. */
  private _whole<T>(change: () => T): T {
    this._broken = true;
    const result = change();
    this._broken = false;
    return result;
  }

  /** Applies a client's update whole, or goes back to the stored doc: Yjs may keep a part of it. */
  private _integrate(update: Uint8Array): Uint8Array | undefined {
    try {
      const change = decoded(() => this._apply(update));
      const { pendingStructs, pendingDs } = this._live.store;
      if (pendingStructs || pendingDs) throw new RpcError('BAD_REQUEST', 'Not a Yjs update');
      return change;
    } catch (error) {
      const stored = this._store.read(this.path);
      if (!stored) throw error;
      this._live = docOf(stored.base, ...stored.updates);
      this._broken = false;
      throw error;
    }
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

  /** Stores the base, then what the live doc has on top of it, compacted. */
  private _write(): void {
    this._behind = true;
    const saving = this._saving;
    this._size = this._store.write(this.path, {
      generation: this.generation,
      hash: this._hash,
      ...(saving && { saving: saving.hash }),
      base: Y.encodeStateAsUpdate(this._base),
      updates: saving
        ? [saving.update, Y.encodeStateAsUpdate(this._live, saving.vector)]
        : [this._unsaved()],
    });
    this._behind = false;
    this._grown = false;
  }
}

/** How much of a text changes to become the other one. */
const distance = (before: string, after: string): number =>
  textHunks(before, after).reduce((sum, { remove, insert }) => sum + remove + insert.length, 0);

/**
 * The stored doc, after the save it was stored for when the file got that one. A file that changed
 * since tells by which text it is closer to.
 */
const savedAs = (stored: StoredDoc, disk: DiskText): StoredDoc => {
  const { generation, saving, base } = stored;
  const [saved, ...updates] = stored.updates;
  if (!saving || !saved) return stored;
  const unmarked = { generation, hash: stored.hash, base, updates: stored.updates };
  if (stored.hash === disk.hash) return unmarked;
  const textAfter = (...made: Uint8Array[]) => textOf(docOf(base, ...made)).toString();
  if (
    saving !== disk.hash &&
    distance(textAfter(), disk.text) <= distance(textAfter(saved), disk.text)
  )
    return unmarked;
  return { generation, hash: saving, base: Y.mergeUpdates([base, saved]), updates };
};

/** Reads the Yjs updates of a stored doc: what they throw means it is lost. */
const readable = <T>(path: string, read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw new UnreadableDocError(path, error);
  }
};
