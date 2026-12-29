import {
  type Disposable,
  DisposableStore,
  Emitter,
  type Event,
  type Observable,
  ObservableValue,
  fingerprint,
} from '@nanoforge-dev/editor-sdk';
import { type ThemeDefinition, notifyError } from '@nanoforge-dev/editor-sdk/ui';

import { EditorDocument } from '../document/editor-document';
import type { CodeDocument } from '../document/editor-document.type';
import { SharedEditorDocument } from '../document/shared-editor-document';
import { createUnsavedStore } from '../document/unsaved-store';
import { pathOf } from '../monaco/monaco';
import { monacoThemeOf } from '../monaco/monaco-theme';
import { TypeLibraries } from '../typing/type-libraries';
import { SETTING } from './code-editor-settings.const';
import type {
  CodeEditorServiceOptions,
  Comparison,
  EditorGroup,
  EditorLayout,
  OpenOptions,
  Reveal,
} from './code-editor.type';
import { textEdits, toMarker } from './editor-edits';
import { pairRenames } from './pair-renames';

const SCRIPT_LIKE = /\.[cm]?[jt]sx?$/;

const isShared = (document: CodeDocument): boolean =>
  document instanceof SharedEditorDocument && document.shared;
const EMPTY: EditorLayout = { groups: [{ tabs: [], active: undefined }], focused: 0 };

/**
 * State of the Script screen for the open project: open documents, editor groups and tabs,
 * saving (explicit, autosave, actions on save), disk conflicts and diagnostics markers.
 */
export class CodeEditorService implements Disposable {
  readonly types: TypeLibraries;
  private readonly _layout = new ObservableValue<EditorLayout>(EMPTY);
  private readonly _comparisons = new ObservableValue<ReadonlyMap<string, Comparison>>(new Map());
  private readonly _closing = new ObservableValue<{ group: number; path: string } | undefined>(
    undefined,
  );
  private readonly _documents = new Map<string, CodeDocument>();
  private readonly _loading = new Map<string, Promise<CodeDocument>>();
  /** Files being followed to their new path: told by the server, and by the changes on disk. */
  private readonly _moving = new Set<string>();
  /** Documents whose automatic save waits for the server. */
  private readonly _held = new WeakSet<CodeDocument>();
  private readonly _onReveal = new Emitter<Reveal>();
  private readonly _onDidChangeDocuments = new Emitter<void>();
  private readonly _pendingReveals = new Map<number, Reveal>();
  private readonly _store = new DisposableStore();
  private readonly _perDocument = new Map<string, DisposableStore>();
  private readonly _autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _unsaved;

  readonly onReveal: Event<Reveal> = this._onReveal.event;
  /** A document was loaded or released. */
  readonly onDidChangeDocuments: Event<void> = this._onDidChangeDocuments.event;

  /** The code font of the theme last applied: Monaco measures again only when it changes. */
  private _codeFont: string | undefined;

  constructor(private readonly _options: CodeEditorServiceOptions) {
    const { monaco, project, browserPrefix } = _options;
    this._unsaved = createUnsavedStore(`${browserPrefix}${project.id}`);
    this.types = this._store.add(new TypeLibraries(monaco, project, _options.code));
    this._store.add(
      project.fs.onDidChange((changes) => {
        const renames = pairRenames(changes);
        const written = new Set(
          changes.filter((change) => change.type !== 'deleted').map((change) => change.path),
        );
        for (const change of changes) {
          const document = this._documents.get(change.path);
          if (!document || this._moving.has(change.path)) continue;
          if (change.type !== 'deleted' || written.has(change.path)) {
            if (change.type !== 'deleted') void document.onDiskChange(false);
          } else if (renames.has(change.path))
            void this._follow(change.path, renames.get(change.path)!);
          else this._gone(document);
        }
      }),
    );
    if (_options.diagnostics) {
      this._store.add({
        dispose: _options.diagnostics.all.subscribe(() => this._updateMarkers()),
      });
    }
    this._store.add(
      monaco.editor.registerEditorOpener({
        openCodeEditor: (_source, resource, selection) => {
          const position =
            selection && 'lineNumber' in selection
              ? { line: selection.lineNumber, column: selection.column }
              : selection
                ? { line: selection.startLineNumber, column: selection.startColumn }
                : {};
          void this.open(pathOf(resource), position);
          return true;
        },
      }),
    );
  }

  get layout(): Observable<EditorLayout> {
    return this._layout.readonly();
  }

  document(path: string): CodeDocument | undefined {
    return this._documents.get(path);
  }

  setting<T>(key: string): T {
    return this._options.settings.get<T>(key);
  }

  observeSetting<T>(key: string): Observable<T> {
    return this._options.settings.observe<T>(key);
  }

  /** Restores tabs (from the widget state) without opening files that are gone. */
  async restore(layout: EditorLayout | undefined): Promise<void> {
    if (!layout?.groups.length) return;
    const exists = (path: string) =>
      !!this._options.project.fs.entry(path) || !!this.types.library(path);
    const groups = layout.groups.slice(0, 2).map((group) => {
      const tabs = group.tabs.filter(exists);
      const active = group.active && tabs.includes(group.active) ? group.active : tabs[0];
      return { tabs, active };
    });
    this._layout.set({ groups, focused: Math.min(layout.focused, groups.length - 1) });
    await Promise.all(
      groups.flatMap((group) => group.tabs.map((path) => this._load(path).catch(() => undefined))),
    );
  }

  /** Opens a file in a tab of the focused (or given) group and shows the position. */
  async open(path: string, options: OpenOptions = {}): Promise<void> {
    await this._load(path);
    const layout = this._layout.get();
    const index = Math.min(options.group ?? layout.focused, layout.groups.length - 1);
    const groups = layout.groups.map((group, i) =>
      i === index
        ? { tabs: group.tabs.includes(path) ? group.tabs : [...group.tabs, path], active: path }
        : group,
    );
    this._layout.set({ groups, focused: index });
    if (options.line) {
      const reveal = { group: index, path, line: options.line, column: options.column ?? 1 };
      this._pendingReveals.set(index, reveal);
      this._onReveal.fire(reveal);
    }
  }

  /** A position to show once the group displays the file (consumed). */
  takeReveal(group: number, path: string): Reveal | undefined {
    const reveal = this._pendingReveals.get(group);
    if (reveal?.path !== path) return undefined;
    this._pendingReveals.delete(group);
    return reveal;
  }

  activate(group: number, path: string): void {
    this._update(group, (current) => ({ ...current, active: path }));
    this.focusGroup(group);
  }

  focusGroup(group: number): void {
    const layout = this._layout.get();
    if (layout.focused !== group && group < layout.groups.length) {
      this._layout.set({ ...layout, focused: group });
    }
  }

  /** The tab waiting for "Save changes?" before it closes (it has unsaved changes). */
  get closing(): Observable<{ group: number; path: string } | undefined> {
    return this._closing.readonly();
  }

  /**
   * Closes a tab, after asking (`closing`) when its file has unsaved changes. A shared file's
   * text stays with its shared doc: its tab closes at once.
   */
  requestClose(group: number, path: string): void {
    const document = this.document(path);
    if (document?.dirty.get() && !isShared(document)) this._closing.set({ group, path });
    else this.close(group, path);
  }

  /** Answers the "Save changes?" question of `closing`: the tab closes once nothing is lost. */
  async finishClose(decision: 'save' | 'discard' | 'cancel'): Promise<void> {
    const pending = this._closing.get();
    this._closing.set(undefined);
    if (!pending || decision === 'cancel') return;
    if (decision === 'save') await this.save(pending.path);
    else await this.revert(pending.path);
    if (!this.document(pending.path)?.dirty.get()) this.close(pending.group, pending.path);
  }

  /** Closes a tab. The document is released when no group shows it anymore. */
  close(group: number, path: string): void {
    this.closeComparison(path);
    this._update(group, (current) => {
      const index = current.tabs.indexOf(path);
      const tabs = current.tabs.filter((tab) => tab !== path);
      const active =
        current.active === path
          ? (tabs[Math.min(index, tabs.length - 1)] ?? undefined)
          : current.active;
      return { tabs, active };
    });
    let layout = this._layout.get();
    if (layout.groups.length > 1 && !layout.groups[group]?.tabs.length) {
      const groups = layout.groups.filter((_, i) => i !== group);
      layout = { groups, focused: Math.min(layout.focused, groups.length - 1) };
      this._layout.set(layout);
    }
    if (!layout.groups.some((candidate) => candidate.tabs.includes(path))) this._release(path);
  }

  /** Shows the active file of the focused group in a second group on the right. */
  splitRight(): void {
    const layout = this._layout.get();
    const active = layout.groups[layout.focused]?.active;
    if (layout.groups.length > 1) {
      if (active) void this.open(active, { group: 1 });
      return;
    }
    this._layout.set({
      groups: [...layout.groups, { tabs: active ? [active] : [], active }],
      focused: 1,
    });
  }

  /** Files shown side by side with another text (a previous version), by path. */
  get comparisons(): Observable<ReadonlyMap<string, Comparison>> {
    return this._comparisons.readonly();
  }

  /** Opens a file and shows it next to another text, e.g. its last committed version. */
  async compare(path: string, comparison: Comparison): Promise<void> {
    await this.open(path);
    this._comparisons.set(new Map(this._comparisons.get()).set(path, comparison));
  }

  closeComparison(path: string): void {
    if (!this._comparisons.get().has(path)) return;
    const next = new Map(this._comparisons.get());
    next.delete(path);
    this._comparisons.set(next);
  }

  activePath(): string | undefined {
    const layout = this._layout.get();
    return layout.groups[layout.focused]?.active;
  }

  async save(path = this.activePath()): Promise<void> {
    const document = path ? this._documents.get(path) : undefined;
    if (!document || document.readOnly) return;
    await this._guard(`save ${path}`, () => document.save());
  }

  async saveAll(): Promise<void> {
    const failed = await this._options.documents.saveAll();
    for (const { uri, error } of failed) this._report(`Could not save ${uri}`, error);
  }

  async revert(path = this.activePath()): Promise<void> {
    const document = path ? this._documents.get(path) : undefined;
    await this._guard(`revert ${path}`, async () => document?.revert());
  }

  /**
   * Reformats a file with Prettier (the project's, see `code.format`), as the changed lines, and
   * only when the text is still the one formatted: text typed meanwhile, by anyone, is never lost.
   */
  async format(path = this.activePath()): Promise<void> {
    const document = path ? this._documents.get(path) : undefined;
    if (!document || document.readOnly || !this._options.code || !path) return;
    const before = document.getText();
    const result = await this._options.code.format(path, before);
    if (result.formatter === 'none' || document.getText() !== before) return;
    const edits = textEdits(before, result.text);
    if (edits.length) {
      await this._options.documents.edit(path, edits, {
        label: 'Format with Prettier',
        basedOn: fingerprint(before),
      });
    }
  }

  async organizeImports(path = this.activePath()): Promise<void> {
    const document = path ? this._documents.get(path) : undefined;
    if (!document || document.readOnly || !this._options.code || !path || !SCRIPT_LIKE.test(path))
      return;
    const before = document.getText();
    const edits = await this._options.code.organizeImports(path);
    if (edits.length && document.getText() === before) {
      await this._options.documents.edit(path, edits, {
        label: 'Organize imports',
        basedOn: fingerprint(before),
      });
    }
  }

  /** Focus left the editor, a tab or the window: autosave when asked to. */
  focusLost(): void {
    if (this.setting<boolean>(SETTING.autoSaveOnFocusLoss)) void this._autoSaveAll();
  }

  applyTheme(theme: ThemeDefinition): void {
    this._options.monaco.editor.defineTheme('nanoforge', monacoThemeOf(theme));
    this._options.monaco.editor.setTheme('nanoforge');
    /** A theme's code font (`font-code`) changes the glyph widths Monaco measured. */
    const font = theme.tokens?.['font-code'];
    if (font !== this._codeFont) {
      this._codeFont = font;
      this._options.monaco.editor.remeasureFonts();
    }
  }

  /** Runs an editor command, when the editor gave a way to. */
  runCommand(id: string): void {
    this._options.runCommand?.(id);
  }

  dispose(): void {
    for (const timer of this._autoSaveTimers.values()) clearTimeout(timer);
    for (const path of [...this._documents.keys()]) this._release(path);
    this._store.dispose();
    this._onReveal.dispose();
    this._onDidChangeDocuments.dispose();
  }

  private _update(group: number, update: (group: EditorGroup) => EditorGroup): void {
    const layout = this._layout.get();
    this._layout.set({
      ...layout,
      groups: layout.groups.map((current, i) => (i === group ? update(current) : current)),
    });
  }

  /** Closes the tabs of a file in every group. */
  private _closeEverywhere(path: string): void {
    for (;;) {
      const group = this._layout
        .get()
        .groups.findIndex((candidate) => candidate.tabs.includes(path));
      if (group < 0) return;
      this.close(group, path);
    }
  }

  /** The file of a document is no longer there: only unsaved text keeps its tabs. */
  private _gone(document: CodeDocument): void {
    if (!document.dirty.get() && !document.readOnly) this._closeEverywhere(document.uri);
    else void document.onDiskChange(true);
  }

  /** Retargets a file's tabs, once per move. When the new path can't be opened, it is a deletion. */
  private async _follow(from: string, to: string): Promise<void> {
    if (this._moving.has(from)) return;
    this._moving.add(from);
    try {
      await this._retarget(from, to);
    } catch (error) {
      this._options.logger.warn(`Could not follow ${from}`, error);
      const document = this._documents.get(from);
      if (document) this._gone(document);
    } finally {
      this._moving.delete(from);
    }
  }

  /** A file was renamed or moved: its tabs show the new path, unsaved text included. */
  private async _retarget(from: string, to: string): Promise<void> {
    const old = this._documents.get(from);
    const unsaved = old?.dirty.get() ? old.getText() : undefined;
    const next = await this._load(to);
    /** A shared doc moves with its file, unsaved text included: it is merged, not copied. */
    if (unsaved !== undefined && !isShared(next) && next.getText() !== unsaved)
      next.applyEdits([{ start: 0, end: next.getText().length, text: unsaved }], undefined);
    if (old instanceof SharedEditorDocument && next instanceof SharedEditorDocument)
      next.takeOver(old);
    const layout = this._layout.get();
    this._layout.set({
      ...layout,
      groups: layout.groups.map((group) => ({
        tabs: [...new Set(group.tabs.map((tab) => (tab === from ? to : tab)))],
        active: group.active === from ? to : group.active,
      })),
    });
    this.closeComparison(from);
    this._release(from);
  }

  private _load(path: string): Promise<CodeDocument> {
    const open = this._documents.get(path);
    if (open) return Promise.resolve(open);
    let loading = this._loading.get(path);
    if (!loading) {
      loading = this._createDocument(path).finally(() => this._loading.delete(path));
      this._loading.set(path, loading);
    }
    return loading;
  }

  private async _createDocument(path: string): Promise<CodeDocument> {
    const { monaco, documents, code } = this._options;
    const host = {
      monaco,
      backend: documents.backend,
      unsaved: this._unsaved,
      beforeSave: (document: CodeDocument) => this._beforeSave(document),
      merged: (document: SharedEditorDocument) =>
        this._options.notifications?.notify(
          'info',
          `${document.uri.split('/').at(-1)} changed on disk`,
          { detail: 'The change was merged into the shared text: unsaved edits were kept.' },
        ),
    };
    const packaged = path === 'nf_modules' || path.startsWith('nf_modules/');
    const library = packaged
      ? (await documents.backend.read(path)).text
      : this._options.project.fs.entry(path)
        ? undefined
        : this.types.library(path);
    const document =
      library === undefined
        ? await this._openProjectFile(host, path)
        : EditorDocument.library(host, path, library);
    const store = new DisposableStore();
    if (!document.readOnly) {
      documents.historyContext(path);
      this.types.modelOpened(path);
      store.add(documents.register(document));
      if (code && SCRIPT_LIKE.test(path)) store.add(code.watchDiagnostics(path));
      store.add(
        document.onDidChange(({ origin }) => {
          void this.types.resolveImports(path, document.getText());
          if (!origin) this._scheduleAutoSave(path);
        }),
      );
      void this.types.resolveImports(path, document.getText());
      if (document instanceof SharedEditorDocument) {
        store.add(document.onDidMove(({ path: to }) => void this._follow(path, to)));
        /** The automatic save that waited for the server. */
        const unsubscribe = document.connected.subscribe((connected) => {
          if (connected && this._held.delete(document) && this._canAutoSave(document))
            void this.save(path);
        });
        store.add({ dispose: unsubscribe });
      }
    }
    this._documents.set(path, document);
    this._perDocument.set(path, store);
    this._updateMarkers();
    this._onDidChangeDocuments.fire();
    return document;
  }

  /** A project file: on its shared doc in a local editor, else on its own (not shared there). */
  private async _openProjectFile(
    host: Parameters<typeof EditorDocument.open>[0],
    path: string,
  ): Promise<CodeDocument> {
    const shared = this._options.documents.shared;
    if (shared) {
      const lease = shared.acquire(path);
      try {
        return await SharedEditorDocument.open(host, path, lease);
      } catch {
        lease.dispose();
      }
    }
    return EditorDocument.open(host, path);
  }

  private _release(path: string): void {
    const document = this._documents.get(path);
    if (!document) return;
    clearTimeout(this._autoSaveTimers.get(path));
    this._autoSaveTimers.delete(path);
    this._perDocument.get(path)?.dispose();
    this._perDocument.delete(path);
    this._documents.delete(path);
    document.dispose();
    if (!document.readOnly) this.types.modelClosed(path);
    this._onDidChangeDocuments.fire();
  }

  private async _beforeSave(document: CodeDocument): Promise<void> {
    if (this.setting<boolean>(SETTING.organizeImportsOnSave)) {
      await this.organizeImports(document.uri).catch((error: unknown) =>
        this._options.logger.warn(`Could not organize the imports of ${document.uri}`, error),
      );
    }
    if (this.setting<boolean>(SETTING.formatOnSave)) {
      await this.format(document.uri).catch((error: unknown) =>
        this._report(`Could not format ${document.uri}`, error),
      );
    }
  }

  private _scheduleAutoSave(path: string): void {
    if (!this.setting<boolean>(SETTING.autoSaveAfterDelay)) return;
    clearTimeout(this._autoSaveTimers.get(path));
    this._autoSaveTimers.set(
      path,
      setTimeout(() => {
        this._autoSaveTimers.delete(path);
        const document = this._documents.get(path);
        if (document && this._canAutoSave(document)) void this.save(path);
      }, this.setting<number>(SETTING.autoSaveDelayMs)),
    );
  }

  private async _autoSaveAll(): Promise<void> {
    for (const document of this._documents.values()) {
      if (this._canAutoSave(document)) await this.save(document.uri);
    }
  }

  /** Nobody asked for an automatic save: it waits for the server instead of failing again and again. */
  private _canAutoSave(document: CodeDocument): boolean {
    if (!document.dirty.get() || document.conflict.get()) return false;
    if (!(document instanceof SharedEditorDocument) || !isShared(document)) return true;
    if (!document.connected.get()) this._held.add(document);
    return document.connected.get();
  }

  private _updateMarkers(): void {
    const { monaco, diagnostics } = this._options;
    if (!diagnostics) return;
    for (const document of this._documents.values()) {
      if (document.readOnly) continue;
      monaco.editor.setModelMarkers(
        document.model,
        'nanoforge',
        diagnostics
          .forUri(document.uri)
          .map((diagnostic) => toMarker(monaco, document.model, diagnostic)),
      );
    }
  }

  private async _guard(action: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this._report(`Could not ${action}`, error);
    }
  }

  private _report(title: string, error: unknown): void {
    this._options.logger.warn(title, error);
    notifyError(this._options.notifications, title, error);
  }
}
