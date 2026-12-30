import {
  type CommandOrigin,
  type CommandPreview,
  type HistoryCommand,
  type HistoryContext,
  type HistoryService,
  InvalidCommandError,
  type TextEdit,
  applyTextEdits,
} from '@nanoforge-dev/editor-history';
import {
  type Disposable,
  DisposableStore,
  Emitter,
  type Event,
  createToken,
  toDisposable,
} from '@nanoforge-dev/editor-kernel';
import type { ProjectFs } from '@nanoforge-dev/editor-project';
import { textHunks } from '@nanoforge-dev/editor-protocol';

import type { SharedDocument } from '../collab/shared-document';
import type { SharedDocuments } from '../collab/shared-documents';
import type { SharedOperation } from '../collab/shared-operation.type';
import { DOCUMENT_EDITS } from './document-contributions';
import { previewOf } from './document-preview';
import type { DocumentBackend, DocumentChange, OpenDocument } from './document.type';
import { rebaseEdits } from './rebase-edits';
import { remoteEdit } from './remote-edit';

/**
 * Longest text (UTF-16 units) a step remembers, in memory only: the browser's storage outlives a
 * hosted session, and would be written whole after each step.
 * shortcut: past it, any other change to the file still clears the history, store the changes
 * between steps instead of whole texts if files this large are edited by operations.
 */
const MAX_STEP_TEXT = 64_000;

/** The edits that turn `before` into `after`. */
const editsBetween = (before: string, after: string): TextEdit[] =>
  textHunks(before, after).map(({ index, remove, insert }) => ({
    start: index,
    end: index + remove,
    text: insert,
  }));

export const projectFsBackend = (fs: ProjectFs): DocumentBackend => ({
  onDidChange: (listener, disposables) =>
    fs.onDidChange((changes) => listener(changes.map((change) => change.path)), disposables),
  read: (uri) => fs.readText(uri),
  write: (uri, text, expectedHash) => fs.write(uri, text, { expectedHash }),
});

/** FNV-1a fingerprint of a text (undo validity checks, not security). */
export const fingerprint = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}:${text.length}`;
};

/**
 * The single path for editing documents: edits go to the open document when there is one
 * (the editor stays in sync, no dirty-buffer conflicts), else to the file's shared doc when one
 * exists in a local editor (ADR 0008: another session has the file open, or it has unsaved
 * shared text), otherwise to the backend (files).
 */
export class DocumentService implements Disposable {
  private readonly _open = new Map<string, OpenDocument>();
  private readonly _written = new Map<string, string>();
  private readonly _onDidChange = new Emitter<DocumentChange>();
  private readonly _onDidChangeExternally = new Emitter<string>();
  private readonly _onDidOpen = new Emitter<string>();
  private readonly _store = new DisposableStore();

  /** Every applied change, from open documents and file edits. */
  readonly onDidChange: Event<DocumentChange> = this._onDidChange.event;
  /** A file the editor edited was changed by something else (hand edit, git…). */
  readonly onDidChangeExternally: Event<string> = this._onDidChangeExternally.event;
  readonly onDidOpen: Event<string> = this._onDidOpen.event;

  private readonly _historyContexts = new Map<string, HistoryContext>();

  constructor(
    private readonly _backend: DocumentBackend,
    /** Gives each document an undo context (`file:<uri>`) for `edit`. */
    private readonly _history?: HistoryService,
    /** The shared docs of the project, in a local editor. */
    readonly shared?: SharedDocuments,
  ) {
    this._store.add(_backend.onDidChange((uris) => void this._checkExternal(uris)));
    if (shared)
      this._store.add(
        shared.onDidReceiveOperation(({ path, label, author, before, after }) => {
          const command = remoteEdit(label, previewOf(path, before, after), author);
          void this.historyContext(path)?.stack.record(command);
        }),
      );
  }

  register(document: OpenDocument): Disposable {
    if (this._open.has(document.uri)) throw new Error(`${document.uri} is already open`);
    this._open.set(document.uri, document);
    const forward = document.onDidChange((change) => this._onDidChange.fire(change));
    this._onDidOpen.fire(document.uri);
    return toDisposable(() => {
      forward.dispose();
      if (this._open.get(document.uri) === document) this._open.delete(document.uri);
    });
  }

  get(uri: string): OpenDocument | undefined {
    return this._open.get(uri);
  }

  get openUris(): string[] {
    return [...this._open.keys()];
  }

  /** Where documents live when they are not open (editors read and write through it). */
  get backend(): DocumentBackend {
    return this._backend;
  }

  /** Open documents with unsaved changes. */
  get dirtyUris(): string[] {
    return [...this._open.values()].filter((doc) => doc.dirty.get()).map((doc) => doc.uri);
  }

  /** Saves an open document if it has unsaved changes (a closed one is always saved). */
  async save(uri: string): Promise<void> {
    const open = this._open.get(uri);
    if (open?.dirty.get()) await open.save();
  }

  /** Saves every open document with unsaved changes; resolves with the ones that failed. */
  async saveAll(): Promise<{ uri: string; error: unknown }[]> {
    const failed: { uri: string; error: unknown }[] = [];
    for (const uri of this.dirtyUris) {
      await this._open
        .get(uri)
        ?.save()
        .catch((error: unknown) => failed.push({ uri, error }));
    }
    return failed;
  }

  async getText(uri: string): Promise<string> {
    const open = this._open.get(uri);
    if (open) return open.getText();
    const shared = await this._withShared(uri, (document) => document.text);
    return shared ?? (await this._backend.read(uri)).text;
  }

  /** Applies edits once (not undoable); returns their inverse. */
  async applyEdits(
    uri: string,
    edits: readonly TextEdit[],
    origin?: CommandOrigin,
  ): Promise<TextEdit[]> {
    const { inverse, operation } = await this._apply(uri, edits, origin);
    operation?.dispose();
    return inverse;
  }

  /** The undo context of a document (`file:<uri>`), created on first use. */
  historyContext(uri: string): HistoryContext | undefined {
    if (!this._history) return undefined;
    let context = this._historyContexts.get(uri);
    if (!context) {
      const id = documentHistoryId(uri);
      context =
        this._history.get(id) ??
        this._history.registerContext({ id, label: uri.split('/').at(-1) ?? uri });
      this._historyContexts.set(uri, context);
    }
    return context;
  }

  /**
   * Applies edits as one undo step of the document's history context. With `basedOn` (as in
   * `editCommand`), it fails when the text changed since the edits were computed.
   */
  async edit(
    uri: string,
    edits: readonly TextEdit[],
    options: { label: string; origin?: CommandOrigin; mergeKey?: string; basedOn?: string },
  ): Promise<void> {
    const context = this.historyContext(uri);
    const command = this.editCommand(uri, edits, options);
    if (context) await context.stack.push(command);
    else await command.do();
  }

  /**
   * An undoable edit. On a shared doc, undo/redo revert what is left of the edit itself, as long
   * as this tab keeps the doc joined (ADR 0008). Elsewhere they apply around what else changed in
   * the document since (typing, a git pull…); when that leaves the place of the edit uncertain (see `rebaseEdits`), the step is
   * invalid and its history is cleared. It carries a preview of the changed lines and can be
   * serialized (history kept across reloads, see `restoreEditCommand`: a restored step needs the
   * very text it left).
   * With `basedOn` (the `fingerprint` of the text the edits were computed on), the edit fails
   * when the text changed since: offsets would land elsewhere.
   */
  editCommand(
    uri: string,
    edits: readonly TextEdit[],
    options: { label: string; origin?: CommandOrigin; mergeKey?: string; basedOn?: string },
  ): HistoryCommand {
    return this._editCommand(
      { uri, forward: [...edits], inverse: [], expected: '' },
      options,
      false,
      options.basedOn,
    );
  }

  /** Rebuilds an edit command from `serialize()` data (already applied). */
  restoreEditCommand(data: unknown, label: string): HistoryCommand | undefined {
    const state = data as Partial<EditState> | undefined;
    if (!state?.uri || !Array.isArray(state.forward) || !Array.isArray(state.inverse))
      return undefined;
    return this._editCommand(
      {
        uri: state.uri,
        forward: state.forward,
        inverse: state.inverse,
        expected: state.expected ?? '',
        ...(state.preview && { preview: state.preview }),
      },
      { label },
      true,
    );
  }

  dispose(): void {
    for (const context of this._historyContexts.values()) context.dispose();
    this._historyContexts.clear();
    this._store.dispose();
    this._onDidChange.dispose();
    this._onDidChangeExternally.dispose();
    this._onDidOpen.dispose();
  }

  /**
   * Applies edits; gives the text right after them, before anyone else's change. On a shared doc
   * they are one operation, told to the others with the label.
   */
  private async _apply(
    uri: string,
    edits: readonly TextEdit[],
    origin: CommandOrigin | undefined,
    label?: string,
  ): Promise<Applied> {
    if (!edits.length) return { inverse: [], after: await this.getText(uri) };
    const open = this._open.get(uri);
    if (open) {
      const apply = () => open.applyEdits(edits, origin);
      const joined = this.shared?.joined(uri);
      const { result: inverse, operation } = joined
        ? joined.operate(label, apply)
        : { result: apply(), operation: undefined };
      return { inverse, after: open.getText(), operation };
    }
    const shared = await this._withShared(uri, async (document): Promise<Applied> => {
      const { result, operation } = document.operate(label, () =>
        document.applyEdits(edits, origin),
      );
      const after = document.text;
      /** As a write through the backend: the file has the edit, and everyone's text with it. */
      try {
        await document.save();
      } catch (error) {
        /** No step will undo it: it must not stay, to be saved by someone else. */
        if (operation?.revertible) operation.revert(label && `Undo: ${label}`, origin);
        operation?.dispose();
        throw error;
      }
      return { inverse: result, after, operation };
    });
    if (shared) {
      this._onDidChange.fire({ uri, edits, origin });
      return shared;
    }
    const current = await this._backend.read(uri);
    const { text, inverse } = applyTextEdits(current.text, edits);
    const { hash } = await this._backend.write(uri, text, current.hash);
    this._written.set(uri, hash);
    this._onDidChange.fire({ uri, edits, origin });
    return { inverse, after: text };
  }

  /** Reverts what is left of an operation; undefined when it can't be (`revertible`). */
  private async _revert(
    uri: string,
    operation: SharedOperation,
    origin: CommandOrigin | undefined,
    label: string,
  ): Promise<Applied | undefined> {
    const revert = (read: () => string): Applied | undefined => {
      if (!operation.revertible) return undefined;
      const before = read();
      operation.revert(label, origin);
      const after = read();
      return { inverse: editsBetween(after, before), after, operation };
    };
    const open = this._open.get(uri);
    if (open) return revert(() => open.getText());
    return this._withShared(uri, async (document) => {
      const before = document.text;
      const reverted = revert(() => document.text);
      if (!reverted) return undefined;
      try {
        await document.save();
      } catch (error) {
        /** The step stays where it was in the history: so does the text. */
        if (operation.revertible) operation.revert(label, origin);
        throw error;
      }
      this._onDidChange.fire({ uri, edits: editsBetween(before, reverted.after), origin });
      return reverted;
    });
  }

  private _editCommand(
    state: EditState,
    options: { label: string; origin?: CommandOrigin; mergeKey?: string },
    applied: boolean,
    basedOn?: string,
  ): HistoryCommand {
    /** The document after the command, to find the lines of the edit after other changes. */
    let known: string | undefined;
    /** The edits as last made on a shared doc: reverting it undoes them, then makes them again. */
    let shared: SharedOperation | undefined;
    const keep = (applied: Applied) => {
      const { after, operation } = applied;
      if (operation !== shared) shared?.dispose();
      shared = operation;
      state.expected = fingerprint(after);
      known = after.length <= MAX_STEP_TEXT ? after : undefined;
      return applied;
    };
    const run = async (operations: readonly TextEdit[], label: string) =>
      keep(await this._apply(state.uri, operations, options.origin, label));
    /** The last edits moved: checked (`isValid`), then run, usually on the same text. */
    let last: { edits: readonly TextEdit[]; text: string; moved: TextEdit[] | undefined };
    /** The edits where their lines are now; undefined when those changed. */
    const current = async (edits: readonly TextEdit[]) => {
      const text = await this.getText(state.uri);
      if (fingerprint(text) === state.expected) return edits;
      if (known === undefined) return undefined;
      if (last?.edits !== edits || last.text !== text)
        last = { edits, text, moved: rebaseEdits(edits, known, text) };
      return last.moved;
    };
    const again = async (edits: readonly TextEdit[], label: string) => {
      const reverted =
        shared?.revertible && (await this._revert(state.uri, shared, options.origin, label));
      if (reverted) return keep(reverted).inverse;
      const operations = await current(edits);
      if (!operations) throw new InvalidCommandError(options.label);
      return (await run(operations, label)).inverse;
    };
    let undone = false;
    const command: HistoryCommand & { preview?: CommandPreview } = {
      label: options.label,
      ...(options.origin && { origin: options.origin }),
      ...(options.mergeKey && { mergeKey: options.mergeKey }),
      get sizeBytes() {
        const edits = state.forward.reduce((total, edit) => total + edit.text.length * 2 + 16, 0);
        return edits + (known?.length ?? 0) * 2;
      },
      ...(state.preview && { preview: state.preview }),
      do: async () => {
        if (applied) return;
        if (basedOn !== undefined && fingerprint(await this.getText(state.uri)) !== basedOn)
          throw new Error(`${state.uri} changed while the edit was prepared: try again`);
        const before = await this.getText(state.uri);
        const { inverse, after } = await run(state.forward, options.label);
        state.inverse = inverse;
        state.preview = previewOf(state.uri, before, after);
        (command as { preview?: CommandPreview }).preview = state.preview;
      },
      undo: async () => {
        applied = false;
        state.forward = await again(state.inverse, `Undo: ${options.label}`);
        undone = true;
      },
      redo: async () => {
        state.inverse = await again(state.forward, `Redo: ${options.label}`);
        undone = false;
      },
      /** A text that can't be read (server away) says nothing of the step: running it tells why. */
      isValid: async () =>
        !!shared?.revertible ||
        (await current(undone ? state.forward : state.inverse).catch(() => null)) !== undefined,
      dispose: () => {
        shared?.dispose();
        shared = undefined;
      },
      serialize: () => ({ type: DOCUMENT_EDITS, label: options.label, data: { ...state } }),
    };
    return command;
  }

  /**
   * Runs on the file's shared doc when one exists; undefined when there is none, or when the
   * server does not share the file (it is then written through the backend). Throws while the
   * server is away.
   */
  private async _withShared<T>(
    uri: string,
    run: (document: SharedDocument) => T | Promise<T>,
  ): Promise<T | undefined> {
    if (!this.shared?.exists(uri)) return undefined;
    const lease = this.shared.acquire(uri);
    try {
      return (await this.shared.join(lease.document)) ? await run(lease.document) : undefined;
    } finally {
      lease.dispose();
    }
  }

  private async _checkExternal(uris: readonly string[]): Promise<void> {
    for (const uri of uris) {
      const written = this._written.get(uri);
      if (!written || this._open.has(uri)) continue;
      const current = await this._backend.read(uri).then(
        (file) => file.hash,
        () => null,
      );
      if (current === written) continue;
      this._written.delete(uri);
      this._onDidChangeExternally.fire(uri);
    }
  }
}

export const DocumentServiceToken = createToken<DocumentService>('code.documents');

/** Id of a document's undo context. */
export const documentHistoryId = (uri: string): string => `file:${uri}`;

/** What applying edits did. */
interface Applied {
  readonly inverse: TextEdit[];
  readonly after: string;
  /** Set on a shared doc. */
  readonly operation?: SharedOperation | undefined;
}

interface EditState {
  uri: string;
  forward: TextEdit[];
  inverse: TextEdit[];
  /** Fingerprint of the document after the command (undo validity). */
  expected: string;
  preview?: CommandPreview;
}
