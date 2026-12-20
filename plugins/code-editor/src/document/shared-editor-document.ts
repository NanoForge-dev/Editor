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
import { minimalEdit } from '../service/editor-edits';
import { PERSIST_DELAY_MS } from './editor-document';
import type { Conflict, DocumentHost } from './editor-document.type';
import { applyToModel, modelFor } from './model-edits';

/** Origin of the changes other sessions made, or the disk: they schedule no autosave here. */
const REMOTE: CommandOrigin = { kind: 'remote', id: 'collab' };

/**
 * A file open in the code editor, bound to its shared doc (ADR 0008): the Monaco model and the
 * doc's `Y.Text` hold the same text. Local edits go to the doc as edits, remote ones come into the
 * model without moving the local cursors. Saves are the server's, of everyone's text.
 *
 * The browser keeps the text only while the doc is not connected (edits then wait for the
 * connection): connected, the server stores every edit.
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
  private _persistTimer: ReturnType<typeof setTimeout> | undefined;
  /** The doc closed (file deleted): the text stays here, and saving writes the file again. */
  private _detached = false;

  readonly onDidChange: Event<DocumentChange> = this._onDidChange.event;

  /**
   * Opens a file on its shared doc. The text the browser kept of an earlier session is applied as
   * one edit only when it was based on the file as it is and the doc has no unsaved changes;
   * otherwise it is a conflict. Throws when the server does not share the file.
   */
  static async open(
    host: DocumentHost,
    path: string,
    lease: SharedLease,
  ): Promise<SharedEditorDocument> {
    const shared = lease.document;
    await shared.ready;
    const unsaved = await host.unsaved.get(path).catch(() => undefined);
    const join = shared.join;
    const apply =
      unsaved !== undefined && join !== undefined && unsaved.baseHash === join.hash && !join.dirty;
    const conflict =
      unsaved && !apply && unsaved.text !== shared.text
        ? { diskText: unsaved.text, diskHash: null, shared: true }
        : undefined;
    const model = modelFor(host.monaco, path, shared.text);
    const document = new SharedEditorDocument(host, path, model, lease, conflict);
    document._normalize();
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
    const listener = model.onDidChangeContent((event) => {
      const edits = event.changes.map((change) => ({
        start: change.rangeOffset,
        end: change.rangeOffset + change.rangeLength,
        text: change.text,
      }));
      if (!this._remote && !this._detached) shared.change(edits, this._origin);
      if (this._detached) this._dirty.set(true);
      this._onDidChange.fire({ uri, edits, origin: this._remote ? REMOTE : this._origin });
      if (!this._remote) this._schedulePersist();
    });
    this._subscriptions.push(
      listener,
      shared.onDidChange((change) => {
        if (change.remote) this._applyRemote(change.edits);
      }),
      shared.onDidReset(({ aside }) => {
        this._remote = true;
        try {
          this._replaceAll(shared.text, REMOTE);
        } finally {
          this._remote = false;
        }
        this._normalize();
        if (aside === this.getText()) return;
        this._conflict.set({ diskText: aside, diskHash: null, shared: true });
        /** Kept over a reload too, until the user chooses. */
        void this._host.unsaved
          .set(this.uri, { text: aside, baseHash: null, time: Date.now() })
          .catch(() => undefined);
      }),
      shared.onDidMerge(() => this._host.merged?.(this)),
      shared.onDidDelete(() => this.onDiskChange(true)),
      { dispose: shared.dirty.subscribe((dirty) => this._detached || this._dirty.set(dirty)) },
      {
        dispose: shared.connected.subscribe((connected) => {
          if (connected && !this._conflict.get()?.shared) this._forget();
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

  /** Has the server write everyone's text, after the actions on save; the file again if deleted. */
  async save(): Promise<void> {
    const conflict = this._conflict.get();
    if (conflict?.shared)
      throw new Error(`${this.uri} has a text kept from an earlier session: choose one first`);
    if (conflict) throw new Error(`${this.uri} was deleted on disk: resolve it first`);
    await this._host.beforeSave(this);
    if (!this._detached) return this._lease.document.save();
    await this._host.backend.write(this.uri, this.getText(), null);
    this._conflict.set(undefined);
    this._dirty.set(false);
  }

  /** Takes the file's text, as the smallest edit: the unsaved edits of others go too. */
  async revert(): Promise<void> {
    const disk = await this._host.backend.read(this.uri);
    this._replaceAll(disk.text, undefined);
    this._conflict.set(undefined);
  }

  /** The server merges changes on disk; a deleted file leaves its text here, to save again. */
  onDiskChange(deleted: boolean): Promise<void> {
    if (!deleted || this._detached) return Promise.resolve();
    this._detached = true;
    if (this._dirty.get()) this._conflict.set({ diskText: null, diskHash: null });
    return Promise.resolve();
  }

  /** Conflict resolution: the text kept of an earlier session replaces the shared one. */
  keepMine(): void {
    const conflict = this._conflict.get();
    if (!conflict) return;
    this._conflict.set(undefined);
    if (conflict.shared && conflict.diskText !== null) {
      this._replaceAll(conflict.diskText, undefined);
      this._forget();
    }
  }

  /** Conflict resolution: the shared text stays, the kept one goes. */
  loadDisk(): void {
    if (!this._conflict.get()?.shared) return;
    this._conflict.set(undefined);
    this._forget();
  }

  /** Replaces the whole text by the smallest edit: whole replaces would repeat text in a CRDT. */
  replaceAll(text: string, origin?: CommandOrigin): void {
    this._replaceAll(text, origin);
  }

  dispose(): void {
    if (this._persistTimer !== undefined) {
      clearTimeout(this._persistTimer);
      this._persist();
    }
    for (const subscription of this._subscriptions) subscription.dispose();
    this._onDidChange.dispose();
    this._lease.dispose();
    this.model.dispose();
  }

  private _replaceAll(text: string, origin: CommandOrigin | undefined): void {
    const edit = minimalEdit(this.getText(), text);
    if (edit.start !== edit.end || edit.text) this.applyEdits([edit], origin);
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
    if (model.getValueLength() !== this._lease.document.length) this._resync();
  }

  /** The model lost track of the doc (line endings): it takes the doc's text again. */
  private _resync(): void {
    this._remote = true;
    try {
      this._replaceAll(this._lease.document.text, REMOTE);
    } finally {
      this._remote = false;
    }
    this._normalize();
  }

  /**
   * Monaco keeps one kind of line ending per model: a text with mixed ones, or a lone CR, is
   * normalized in the model, and the doc takes that change, as saving the file did before.
   */
  private _normalize(): void {
    const shared = this._lease.document.text;
    const value = this.getText();
    if (value !== shared) this._lease.document.change([minimalEdit(shared, value)]);
  }

  private _schedulePersist(): void {
    if (this._detached || this._lease.document.connected.get() || this._conflict.get()?.shared)
      return;
    clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => this._persist(), PERSIST_DELAY_MS);
  }

  private _persist(): void {
    this._persistTimer = undefined;
    if (this._lease.document.connected.get() || this._conflict.get()?.shared) return;
    void this._host.unsaved
      .set(this.uri, {
        text: this.getText(),
        baseHash: this._lease.document.hash ?? null,
        time: Date.now(),
      })
      .catch(() => undefined);
  }

  /** The server has the text: the browser's copy goes. */
  private _forget(): void {
    clearTimeout(this._persistTimer);
    this._persistTimer = undefined;
    void this._host.unsaved.delete(this.uri).catch(() => undefined);
  }
}
