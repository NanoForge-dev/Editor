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
  type TextEdit,
  offsetAfter,
} from '@nanoforge-dev/editor-sdk';

import type { monaco } from '../monaco/monaco';
import { textEdits } from '../service/editor-edits';
import { PERSIST_DELAY_MS } from './editor-document';
import type { Conflict, DocumentHost } from './editor-document.type';
import { applyToModel, modelFor } from './model-edits';
import type { UnsavedStore, UnsavedText } from './unsaved-store';

/** Origin of the changes other sessions made, or the disk: they schedule no autosave here. */
const REMOTE: CommandOrigin = { kind: 'remote', id: 'collab' };

/** A connection that stayed up for this long took the text it was sent (as the shared doc waits). */
const ACCEPTED_MS = 3000;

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
 * the tabs of the browser: each merges it, so none loses or repeats what another one typed.
 */
export class SharedEditorDocument implements OpenDocument {
  readonly kind = 'text' as const;
  readonly readOnly = false;
  private readonly _dirty = new ObservableValue(false);
  private readonly _conflict = new ObservableValue<Conflict | undefined>(undefined);
  private readonly _onDidChange = new Emitter<DocumentChange>();
  private readonly _subscriptions: Disposable[] = [];
  private _origin: CommandOrigin | undefined;
  private _remote = false;
  /** Typed here: some of it may not have reached the server when the connection drops. */
  private _typed = false;
  /** Id of the kept copy whose text this document has: it goes once the server has it too. */
  private _kept: string | undefined;
  private _accepted: ReturnType<typeof setTimeout> | undefined;
  private _disposed = false;
  private _persistTimer: ReturnType<typeof setTimeout> | undefined;
  /** The doc closed (file deleted): the text stays here, and saving writes the file again. */
  private _detached = false;
  /**
   * Detached, the hash of the file as this tab last wrote or accepted it: a save over any other
   * version fails, so a change by someone else is never overwritten unseen.
   */
  private _written: string | null | undefined;

  readonly onDidChange: Event<DocumentChange> = this._onDidChange.event;
  /** The file was renamed or moved, by any session: open the new path instead. */
  readonly onDidMove: Event<{ path: string }>;
  /** False while the server is away: saving fails until it is back. */
  readonly connected: Observable<boolean>;

  /**
   * Opens a file on its shared doc. What the browser kept of an earlier session is merged when it
   * is of the same doc. Of another one, its text is applied only when it was based on the file as
   * it is and the doc has no unsaved changes, checked once the store is read (others may have
   * typed meanwhile); otherwise it is a conflict. Throws when the server does not share the file.
   */
  static async open(
    host: DocumentHost,
    path: string,
    lease: SharedLease,
  ): Promise<SharedEditorDocument> {
    const shared = lease.document;
    await shared.ready;
    const unsaved = await host.unsaved.get(path).catch(() => undefined);
    const merged = unsaved?.copy !== undefined && shared.merge(unsaved.copy);
    const apply =
      unsaved !== undefined && !merged && unsaved.baseHash === shared.hash && !shared.dirty.get();
    const conflict =
      unsaved && !merged && !apply && unsaved.text !== shared.text
        ? { diskText: unsaved.text, diskHash: null, shared: true }
        : undefined;
    const model = modelFor(host.monaco, path, shared.text);
    const document = new SharedEditorDocument(host, path, model, lease, conflict);
    document._sync();
    if (unsaved) document._kept = unsaved.id;
    document._typed = merged || apply;
    if (apply) document._replaceAll(unsaved.text, undefined);
    return document;
  }

  private constructor(
    private readonly _host: DocumentHost,
    readonly uri: string,
    readonly model: monaco.editor.ITextModel,
    private readonly _lease: SharedLease,
    conflict: Conflict | undefined,
  ) {
    this._conflict.set(conflict);
    const shared = _lease.document;
    this.onDidMove = shared.onDidMove;
    this.connected = shared.connected;
    const listener = model.onDidChangeContent((event) => {
      const edits = event.changes.map((change) => ({
        start: change.rangeOffset,
        end: change.rangeOffset + change.rangeLength,
        text: change.text,
      }));
      if (!this._remote && !this._detached) shared.change(edits, this._origin);
      if (this._detached) this._dirty.set(true);
      this._onDidChange.fire({ uri, edits, origin: this._remote ? REMOTE : this._origin });
      if (this._remote) return;
      this._typed = true;
      this._schedulePersist();
    });
    this._subscriptions.push(
      listener,
      shared.onDidChange((change) => {
        if (change.remote) this._applyRemote(change.edits);
      }),
      shared.onDidReset(({ aside }) => {
        this._sync();
        if (aside === this.getText()) return;
        this._conflict.set({ diskText: aside, diskHash: null, shared: true });
        this._keepAside(aside);
      }),
      shared.onDidMerge(() => this._host.merged?.(this)),
      shared.onDidDelete(() => this.onDiskChange(true)),
      { dispose: shared.dirty.subscribe((dirty) => this._detached || this._dirty.set(dirty)) },
      {
        dispose: shared.connected.subscribe((connected) => {
          clearTimeout(this._accepted);
          if (connected) this._scheduleAccepted();
          else if (this._typed && this._dirty.get() && !shared.closed) this._persist();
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
   * they can't be merged, the user chooses.
   */
  takeOver(old: SharedEditorDocument): void {
    const copy = old._lease.document.copy();
    const text = old.getText();
    const merged = copy !== undefined && this._lease.document.merge(copy);
    this._typed ||= old._typed;
    if (!merged && old._typed && old._dirty.get() && text !== this.getText()) {
      this._conflict.set({ diskText: text, diskHash: null, shared: true });
      this._keepAside(text);
    } else this._schedulePersist();
    old._typed = false;
    old._forget();
  }

  /** Has the server write everyone's text, after the actions on save; the file again if deleted. */
  async save(): Promise<void> {
    const conflict = this._conflict.get();
    if (conflict?.shared)
      throw new Error(`${this.uri} has a text kept from an earlier session: choose one first`);
    if (conflict) throw new Error(`${this.uri} changed on disk: resolve it first`);
    this._checkConnected();
    await this._host.beforeSave(this);
    if (!this._detached) {
      this._checkConnected();
      await this._lease.document.save();
      return this._forget();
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
  }

  /** Takes the file's text, as the changed lines: the unsaved edits of others go too. */
  async revert(): Promise<void> {
    const disk = await this._host.backend.read(this.uri);
    this._replaceAll(disk.text, undefined);
    this._conflict.set(undefined);
    if (!this._detached) return;
    this._written = disk.hash;
    this._dirty.set(false);
  }

  /** The server merges changes on disk; a deleted file leaves its text here, to save again. */
  onDiskChange(deleted: boolean): Promise<void> {
    if (!deleted || this._detached) return Promise.resolve();
    this._detached = true;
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
      this._forget();
    } else if (!conflict.shared) this._written = conflict.diskHash;
  }

  /** Conflict resolution: the shared text stays, the kept one goes; detached, the file's text. */
  loadDisk(): void {
    const conflict = this._conflict.get();
    if (!conflict) return;
    this._conflict.set(undefined);
    if (conflict.shared) return this._forget();
    if (conflict.diskText === null) return;
    this._replaceAll(conflict.diskText, undefined);
    this._written = conflict.diskHash;
    this._dirty.set(false);
  }

  /** Replaces the whole text by the changed lines: whole replaces would repeat text in a CRDT. */
  replaceAll(text: string, origin?: CommandOrigin): void {
    this._replaceAll(text, origin);
  }

  dispose(): void {
    if (this._persistTimer !== undefined) {
      clearTimeout(this._persistTimer);
      this._persist();
    }
    clearTimeout(this._accepted);
    this._disposed = true;
    for (const subscription of this._subscriptions) subscription.dispose();
    this._onDidChange.dispose();
    this._lease.dispose();
    this.model.dispose();
  }

  private _checkConnected(): void {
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

  /** Applies remote edits without moving the local cursors, and checks the texts still match. */
  private _applyRemote(edits: readonly TextEdit[]): void {
    const { monaco } = this._host;
    const model = this.model;
    const editors = monaco.editor.getEditors().filter((editor) => editor.getModel() === model);
    const selections = editors.map((editor) =>
      (editor.getSelections() ?? []).map((selection) => ({
        anchor: model.getOffsetAt(selection.getSelectionStart()),
        active: model.getOffsetAt(selection.getPosition()),
      })),
    );
    this._remote = true;
    try {
      applyToModel(monaco, model, edits);
    } finally {
      this._remote = false;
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
      shared.change(toLf(text));
      text = shared.text;
    }
    const { EndOfLineSequence } = this._host.monaco.editor;
    const eol = text.includes('\r\n') ? '\r\n' : text.includes('\n') ? '\n' : undefined;
    this._remote = true;
    try {
      if (eol && this.model.getEOL() !== eol)
        this.model.setEOL(eol === '\n' ? EndOfLineSequence.LF : EndOfLineSequence.CRLF);
      this._replaceAll(text, REMOTE);
    } finally {
      this._remote = false;
    }
  }

  private _schedulePersist(): void {
    if (this._detached || this._lease.document.connected.get() || this._conflict.get()?.shared)
      return;
    clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => this._persist(), PERSIST_DELAY_MS);
  }

  /** Keeps the doc, with what another tab of the browser kept of it: there is one copy for all. */
  private _persist(): void {
    this._persistTimer = undefined;
    const shared = this._lease.document;
    if (shared.connected.get() || this._conflict.get()?.shared) return;
    const id = newId();
    const value = (): UnsavedText => {
      const copy = shared.copy();
      return {
        text: this.getText(),
        baseHash: shared.hash ?? null,
        time: Date.now(),
        id,
        ...(copy && { copy }),
      };
    };
    /** As it is now: the document may close before the store answers. */
    const now = value();
    this._update((kept) => {
      const merged = kept?.copy && kept.id !== this._kept && shared.merge(kept.copy);
      this._kept = id;
      return merged ? value() : now;
    });
  }

  /** Keeps a text that can't be merged over a reload too, until the user chooses. */
  private _keepAside(text: string): void {
    const id = newId();
    this._kept = id;
    this._update(() => ({ text, baseHash: null, time: Date.now(), id }));
  }

  private _scheduleAccepted(): void {
    this._accepted = setTimeout(() => {
      let more = false;
      this._update((kept) => {
        if (!kept || this._conflict.get()?.shared) return kept;
        if (!this._lease.document.connected.get()) return kept;
        if (kept.id === this._kept) return undefined;
        /** Kept by another tab, maybe gone since: sent from here, then dropped the same way. */
        more = kept.copy !== undefined && this._lease.document.merge(kept.copy);
        if (more) this._kept = kept.id;
        return kept;
      }).then(() => more && !this._disposed && this._scheduleAccepted());
    }, ACCEPTED_MS);
  }

  /** The text is safe elsewhere, or the user dropped it: this document's kept copy goes. */
  private _forget(): void {
    clearTimeout(this._persistTimer);
    this._persistTimer = undefined;
    this._update((kept) => (kept?.id === this._kept ? undefined : kept));
  }

  private _update(change: Parameters<UnsavedStore['update']>[1]): Promise<void> {
    return this._host.unsaved.update(this.uri, change).catch(() => undefined);
  }
}
