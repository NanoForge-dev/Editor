import {
  type CommandOrigin,
  type Disposable,
  type DocumentChange,
  Emitter,
  type Event,
  type Observable,
  ObservableValue,
  type OpenDocument,
  type SharedLease,
  type SharedTextChange,
  type TextEdit,
  offsetAfter,
} from '@nanoforge-dev/editor-sdk';

import type { monaco } from '../monaco/monaco';
import { textEdits } from '../service/editor-edits';
import { PERSIST_DELAY_MS } from './editor-document';
import type { Conflict, DocumentHost } from './editor-document.type';
import { applyToModel, modelFor } from './model-edits';
import { undoTypingOnly } from './undo-typing-only';
import type { AsideText, UnsavedStore, UnsavedText } from './unsaved-store';

/** Origin of the changes other sessions made, or the disk: they schedule no autosave here. */
const REMOTE: CommandOrigin = { kind: 'remote', id: 'collab' };

/** A connection that stayed up for this long took the text it was sent (as the shared doc waits). */
const ACCEPTED_MS = 3000;

/** What the browser keeps of a file: the text typed offline, and the texts to choose from. */
const partsOf = (kept: UnsavedText | undefined) => {
  if (!kept) return { typed: undefined, asides: [] };
  const { asides = [], ...typed } = kept;
  if (typed.baseHash !== null) return { typed, asides };
  const { text, copy } = typed;
  return { typed: undefined, asides: [{ text, ...(copy && { copy }) }, ...asides] };
};

const newId = () => `${Date.now()}-${Math.random()}`;

/**
 * Turns every line ending into LF by deleting the CR of each CRLF: two tabs doing it at once delete
 * the same CRs, where inserts would be there twice.
 * shortcut: a lone CR (old Mac files) is replaced by LF, twice if two tabs open it at once; delete it
 * instead if such files are shared.
 */
const toLf = (text: string): TextEdit[] =>
  [...text.matchAll(/\r(\n)?/g)].map((match) => ({
    start: match.index,
    end: match.index + 1,
    text: match[1] ? '' : '\n',
  }));

/**
 * A file open in the code editor, bound to its shared doc (ADR 0008): the Monaco model and the
 * doc's `Y.Text` hold the same text. Local edits go to the doc as edits, remote ones come into the
 * model without moving the local cursors. Saves are the server's, of everyone's text.
 *
 * The browser keeps the text only while the doc is not connected (edits then wait for the
 * connection): connected, the server stores every edit. It keeps the doc with it, one copy for all
 * the tabs of the browser: merging it never repeats what a tab typed. A text that can't be merged
 * is kept until the user chooses, asked for one at a time (`_asides`).
 */
export class SharedEditorDocument implements OpenDocument {
  readonly kind = 'text' as const;
  readonly readOnly = false;
  private readonly _dirty = new ObservableValue(false);
  private readonly _conflict = new ObservableValue<Conflict | undefined>(undefined);
  private readonly _onDidChange = new Emitter<DocumentChange>();
  private readonly _subscriptions: Disposable[] = [];
  private _origin: CommandOrigin | undefined;
  /** The model follows the doc: what changes in it is not to be sent there. */
  private _following: 'remote' | 'undone' | undefined;
  /** Typed here: some of it may not have reached the server when the connection drops. */
  private _typed = false;
  /**
   * Id of the kept copy whose text this document has: it goes once the server has it too. Empty for
   * none (a copy of a tab that does not share the file has no id).
   */
  private _kept: string | undefined = '';
  private _accepted: ReturnType<typeof setTimeout> | undefined;
  private _disposed = false;
  private _persistTimer: ReturnType<typeof setTimeout> | undefined;
  /** Texts that could not be merged, the first one shown as the conflict. */
  private _asides: AsideText[] = [];
  private _recheck: ReturnType<typeof setTimeout> | undefined;
  /** The doc closed (file deleted): the text stays here, and saving writes the file again. */
  private _detached = false;
  /**
   * Detached, the hash of the file as this tab last wrote or accepted it: a save over any other
   * version fails, so a change by someone else is never overwritten unseen.
   */
  private _written: string | null | undefined;

  private readonly _undo: { detach(): void };

  readonly onDidChange: Event<DocumentChange> = this._onDidChange.event;
  /** The file was renamed or moved, by any session: open the new path instead. */
  readonly onDidMove: Event<{ path: string }>;
  /** False while the server is away: saving fails until it is back. */
  readonly connected: Observable<boolean>;

  /**
   * Opens a file on its shared doc. The text the browser kept of an earlier session is applied
   * only when it was based on the file as it is and the doc has no unsaved changes, checked once
   * the store is read (others may have typed meanwhile); otherwise it is a conflict, unless the
   * doc already has it. Throws when the server does not share the file.
   */
  static async open(
    host: DocumentHost,
    path: string,
    lease: SharedLease,
  ): Promise<SharedEditorDocument> {
    const shared = lease.document;
    await shared.ready;
    const unsaved = await host.unsaved.get(path).catch(() => undefined);
    const known = unsaved?.copy && shared.combine(unsaved.copy)?.text === shared.text;
    const safe = unsaved?.baseHash === shared.hash && !shared.dirty.get();
    const merged = !known && safe && unsaved?.copy !== undefined && shared.merge(unsaved.copy);
    const apply = unsaved !== undefined && !known && safe && !merged;
    const model = modelFor(host.monaco, path, shared.text);
    const document = new SharedEditorDocument(host, path, model, lease);
    document._sync();
    if (unsaved) document._kept = unsaved.id;
    /** A doc just closed and reopened may hold text the server never got. */
    document._typed = unsaved !== undefined || !shared.connected.get();
    if (apply) document._replaceAll(unsaved.text, undefined);
    const { typed, asides } = partsOf(unsaved);
    if (typed && !safe) document._ask(typed);
    for (const aside of asides) document._ask(aside);
    return document;
  }

  private constructor(
    private readonly _host: DocumentHost,
    readonly uri: string,
    readonly model: monaco.editor.ITextModel,
    private readonly _lease: SharedLease,
  ) {
    const shared = _lease.document;
    this.onDidMove = shared.onDidMove;
    this.connected = shared.connected;
    const listener = model.onDidChangeContent((event) => {
      const edits = event.changes.map((change) => ({
        start: change.rangeOffset,
        end: change.rangeOffset + change.rangeLength,
        text: change.text,
      }));
      const remote = this._following === 'remote';
      if (!this._following && !this._detached) shared.change(edits, this._origin);
      if (this._detached) this._dirty.set(true);
      this._onDidChange.fire({ uri, edits, origin: remote ? REMOTE : this._origin });
      if (remote) return;
      this._typed = true;
      this._schedulePersist();
    });
    this._undo = undoTypingOnly(model, shared);
    this._subscriptions.push(
      listener,
      shared.onDidChange((change) => {
        if (this._detached) return;
        if (change.undone) this._applyUndone(change);
        if (!change.remote) return;
        this._follow('remote', change.edits);
        if (this._asides.length) this._scheduleRecheck();
      }),
      shared.onDidReset(({ aside }) => {
        if (this._detached) return;
        this._sync();
        /** What was typed here is in the text set aside. */
        this._typed = false;
        this._ask({ text: aside });
        this._store();
      }),
      shared.onDidMerge(() => this._detached || this._host.merged?.(this)),
      shared.onDidDelete(() => this.onDiskChange(true)),
      { dispose: shared.dirty.subscribe((dirty) => this._detached || this._dirty.set(dirty)) },
      {
        dispose: shared.connected.subscribe((connected) => {
          clearTimeout(this._accepted);
          if (this._detached) return;
          if (connected) this._scheduleAccepted();
          else if (this._typed && this._dirty.get() && !shared.closed) this._store();
        }),
      },
    );
  }

  get dirty(): Observable<boolean> {
    return this._dirty.readonly();
  }

  get conflict(): Observable<Conflict | undefined> {
    return this._conflict.readonly();
  }

  /** Edits of others reach this document: closing it loses nothing. */
  get shared(): boolean {
    return !this._detached;
  }

  getText(): string {
    return this.model.getValue();
  }

  applyEdits(edits: readonly TextEdit[], origin: CommandOrigin | undefined): TextEdit[] {
    this._origin = origin;
    try {
      return applyToModel(this._host.monaco, this.model, edits);
    } finally {
      this._origin = undefined;
    }
  }

  /**
   * Takes over from the document of the file's old path, edits the server never got included. When
   * they can't be merged the user chooses, after the texts the old one was still asking for.
   */
  takeOver(old: SharedEditorDocument): void {
    const copy = old._lease.document.copy();
    const text = old.getText();
    const merged = copy !== undefined && this._lease.document.merge(copy);
    for (const aside of old._asides) this._ask(aside);
    if (merged) this._typed ||= old._typed;
    else if (old._typed && old._dirty.get()) this._ask({ text, ...(copy && { copy }) });
    this._store();
    const moved = old._asides;
    old._typed = false;
    old._asides = [];
    old._store(moved);
  }

  /** Has the server write everyone's text, after the actions on save; the file again if deleted. */
  async save(): Promise<void> {
    this._checkSavable();
    await this._host.beforeSave(this);
    this._checkSavable();
    if (!this._detached) {
      await this._lease.document.save();
      return this._store();
    }
    /** Back on disk since the delete (restored, or written by someone): the user chooses. */
    if (this._written === undefined && (await this._diskConflict()))
      throw new Error(`${this.uri} is back on disk: resolve it first`);
    let written: { hash: string };
    try {
      written = await this._host.backend.write(this.uri, this.getText(), this._written ?? null);
    } catch (error) {
      /** Someone else wrote it since: the user chooses, as for a file back on disk. */
      await this._diskConflict();
      throw error;
    }
    this._written = written.hash;
    this._conflict.set(undefined);
    this._dirty.set(false);
    this._store();
  }

  /** Takes the file's text, as the changed lines: the unsaved edits of others go too. */
  async revert(): Promise<void> {
    const disk = await this._host.backend.read(this.uri);
    this._replaceAll(disk.text, undefined);
    this._conflict.set(undefined);
    if (!this._detached) return this._showAside();
    this._written = disk.hash;
    this._dirty.set(false);
  }

  /** The server merges changes on disk; a deleted file leaves its text here, to save again. */
  onDiskChange(deleted: boolean): Promise<void> {
    if (!deleted || this._detached) return Promise.resolve();
    this._detached = true;
    this._undo.detach();
    clearTimeout(this._accepted);
    if (this._dirty.get()) this._conflict.set({ diskText: null, diskHash: null });
    return Promise.resolve();
  }

  /**
   * Conflict resolution: the text kept of an earlier session replaces the shared one; detached,
   * the text here will replace the file on disk.
   */
  keepMine(): void {
    const conflict = this._conflict.get();
    if (!conflict) return;
    this._conflict.set(undefined);
    if (conflict.shared && conflict.diskText !== null) {
      this._replaceAll(conflict.diskText, undefined);
      this._answered(conflict.diskText);
    } else this._written = conflict.diskHash;
  }

  /** Conflict resolution: the shared text stays, the kept one goes; detached, the file's text. */
  loadDisk(): void {
    const conflict = this._conflict.get();
    if (!conflict) return;
    this._conflict.set(undefined);
    if (conflict.diskText === null) return;
    if (conflict.shared) return this._answered(conflict.diskText);
    this._replaceAll(conflict.diskText, undefined);
    this._written = conflict.diskHash;
    this._dirty.set(false);
  }

  /** Replaces the whole text by the changed lines: whole replaces would repeat text in a CRDT. */
  replaceAll(text: string, origin?: CommandOrigin): void {
    this._replaceAll(text, origin);
  }

  dispose(): void {
    if (this._persistTimer !== undefined) this._persist();
    clearTimeout(this._accepted);
    clearTimeout(this._recheck);
    this._disposed = true;
    for (const subscription of this._subscriptions) subscription.dispose();
    this._onDidChange.dispose();
    this._lease.dispose();
    this.model.dispose();
  }

  private _checkSavable(): void {
    const conflict = this._conflict.get();
    if (conflict?.shared)
      throw new Error(`${this.uri} has a text kept from an earlier session: choose one first`);
    if (conflict) throw new Error(`${this.uri} changed on disk: resolve it first`);
    if (this._detached || this._lease.document.connected.get()) return;
    throw new Error(
      'The editor server cannot be reached. Your text is kept in this browser: save again once it is back',
    );
  }

  /** Detached: sets the disk conflict when the file exists, and tells whether it does. */
  private async _diskConflict(): Promise<boolean> {
    const disk = await this._host.backend.read(this.uri).catch(() => undefined);
    if (disk) this._conflict.set({ diskText: disk.text, diskHash: disk.hash });
    return disk !== undefined;
  }

  private _replaceAll(text: string, origin: CommandOrigin | undefined): void {
    const edits = textEdits(this.getText(), text);
    if (edits.length) this.applyEdits(edits, origin);
  }

  /** An undo made in the doc: the change of this tab it is, shown where the user is typing. */
  private _applyUndone({ edits, origin }: SharedTextChange): void {
    this._origin = origin;
    try {
      this._follow('undone', edits);
    } finally {
      this._origin = undefined;
    }
    const last = edits.at(-1);
    if (!last) return;
    const moved = edits
      .slice(0, -1)
      .reduce((delta, { start, end, text }) => delta + text.length - (end - start), 0);
    const position = this.model.getPositionAt(last.start + moved + last.text.length);
    for (const editor of this._host.monaco.editor.getEditors()) {
      if (editor.getModel() !== this.model || !editor.hasTextFocus()) continue;
      editor.setPosition(position);
      editor.revealPositionInCenterIfOutsideViewport(position);
    }
  }

  /** Applies edits of the doc without moving the local cursors, and checks the texts still match. */
  private _follow(change: 'remote' | 'undone', edits: readonly TextEdit[]): void {
    const { monaco } = this._host;
    const model = this.model;
    const editors = monaco.editor.getEditors().filter((editor) => editor.getModel() === model);
    const selections = editors.map((editor) =>
      (editor.getSelections() ?? []).map((selection) => ({
        anchor: model.getOffsetAt(selection.getSelectionStart()),
        active: model.getOffsetAt(selection.getPosition()),
      })),
    );
    this._following = change;
    try {
      applyToModel(monaco, model, edits);
    } finally {
      this._following = undefined;
    }
    editors.forEach((editor, index) => {
      const saved = selections[index];
      if (!saved?.length) return;
      editor.setSelections(
        saved.map(({ anchor, active }) => {
          const from = model.getPositionAt(offsetAfter(anchor, edits));
          const to = model.getPositionAt(offsetAfter(active, edits));
          return new monaco.Selection(from.lineNumber, from.column, to.lineNumber, to.column);
        }),
      );
    });
    /** The model lost track of the doc (line endings). */
    if (model.getValueLength() !== this._lease.document.length) this._sync();
  }

  /**
   * Monaco keeps one kind of line ending per model: a doc with mixed ones, or a lone CR, takes LF
   * (`toLf`), as saving the file did before. Then the model takes the doc's text.
   */
  private _sync(): void {
    const shared = this._lease.document;
    let text = shared.text;
    if (/\r(?!\n)/.test(text) || (text.includes('\r\n') && /(?<!\r)\n/.test(text))) {
      shared.operate(undefined, () => shared.change(toLf(text))).operation?.dispose();
      text = shared.text;
    }
    const { EndOfLineSequence } = this._host.monaco.editor;
    const eol = text.includes('\r\n') ? '\r\n' : text.includes('\n') ? '\n' : undefined;
    this._following = 'remote';
    try {
      if (eol && this.model.getEOL() !== eol)
        this.model.setEOL(eol === '\n' ? EndOfLineSequence.LF : EndOfLineSequence.CRLF);
      this._replaceAll(text, REMOTE);
    } finally {
      this._following = undefined;
    }
  }

  private _schedulePersist(): void {
    if (this._detached || this._lease.document.connected.get()) return;
    clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => this._persist(), PERSIST_DELAY_MS);
  }

  /** Connected again, what is kept stays until the server has taken the text (`ACCEPTED_MS`). */
  private _persist(): void {
    clearTimeout(this._persistTimer);
    this._persistTimer = undefined;
    if (!this._detached && !this._lease.document.connected.get()) this._store();
  }

  /** Has the user choose between the shared text and one that could not be merged. */
  private _ask({ text, copy }: AsideText): void {
    if (this._has({ text, copy }) || this._asides.some((aside) => aside.text === text)) return;
    this._asides.push({ text, ...(copy && { copy }) });
    this._showAside();
  }

  private _answered(text: string): void {
    const answered = this._asides.filter((aside) => aside.text === text);
    this._asides = this._asides.filter((aside) => aside.text !== text);
    this._showAside();
    this._store(answered);
  }

  /** The shared text is that one, or came from it: there is nothing to choose. */
  private _has({ text, copy }: AsideText): boolean {
    const shared = this._lease.document;
    return text === shared.text || (!!copy && shared.combine(copy)?.text === shared.text);
  }

  /** Shows the first text to choose from, those the doc got since left out. */
  private _showAside(): void {
    this._asides = this._asides.filter((aside) => !this._has(aside));
    const conflict = this._conflict.get();
    if (conflict && !conflict.shared) return;
    const diskText = this._asides[0]?.text;
    if (diskText === conflict?.diskText) return;
    this._conflict.set(
      diskText === undefined ? undefined : { diskText, diskHash: null, shared: true },
    );
  }

  /** The text of another tab may reach the doc after all. */
  private _scheduleRecheck(): void {
    clearTimeout(this._recheck);
    this._recheck = setTimeout(() => this._detached || this._showAside(), PERSIST_DELAY_MS);
  }

  /**
   * Brings the browser's copy up to date. It holds the doc while the server may lack some of it,
   * and the texts to choose from; it goes with the last of them. There is one copy for all the tabs
   * of the browser: each changes only what is its own there, `gone` being what it asks no more.
   */
  private _store(gone: readonly AsideText[] = []): void {
    clearTimeout(this._persistTimer);
    this._persistTimer = undefined;
    /** As it is now: the document may close before the store answers. */
    const now =
      this._typed && !this._detached && !this._lease.document.connected.get()
        ? this._typedText()
        : undefined;
    this._update((kept) => {
      const parts = partsOf(kept);
      const other = parts.typed?.id === this._kept ? undefined : parts.typed;
      const typed = now ? this._takeIn(other, now) : other;
      if (now) this._kept = typed?.id;
      const texts = new Set(gone.map(({ text }) => text));
      const asides = [...parts.asides, ...this._asides].filter((aside) => {
        if (texts.has(aside.text) || this._has(aside)) return false;
        return texts.add(aside.text);
      });
      if (typed) return { ...typed, ...(asides.length && { asides }) };
      const [first, ...rest] = asides;
      /** Based on no file: never applied without asking. */
      return (
        first && {
          ...first,
          baseHash: null,
          time: Date.now(),
          ...(rest.length && { asides: rest }),
        }
      );
    });
  }

  /** The doc, with the hash of the file it is based on. */
  private _typedText(): UnsavedText {
    const { text, hash } = this._lease.document;
    const copy = this._lease.document.copy();
    return {
      text,
      baseHash: hash ?? null,
      time: Date.now(),
      id: newId(),
      ...(copy && { copy }),
    };
  }

  /**
   * The text typed here with what another tab typed: merged when both are based on the same file
   * and doc, else the user chooses.
   */
  private _takeIn(other: UnsavedText | undefined, now: UnsavedText): UnsavedText {
    if (!other || this._has(other)) return now;
    const shared = this._lease.document;
    const both =
      other.copy && other.baseHash === now.baseHash ? shared.combine(other.copy) : undefined;
    if (!both) this._ask(other);
    else if (this._disposed || !shared.merge(other.copy!)) return { ...now, ...both };
    else return this._typedText();
    return now;
  }

  private _scheduleAccepted(): void {
    this._accepted = setTimeout(() => this._store(), ACCEPTED_MS);
  }

  private _update(change: Parameters<UnsavedStore['update']>[1]): void {
    void this._host.unsaved.update(this.uri, change).catch(() => undefined);
  }
}
