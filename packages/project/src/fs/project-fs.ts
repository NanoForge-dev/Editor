import {
  type Disposable,
  DisposableStore,
  Emitter,
  type Event,
  MutableDisposable,
  type Observable,
  ObservableValue,
  errorCodeOf,
} from '@nanoforge-dev/editor-kernel';
import {
  CollabContract,
  type FileChange,
  type FileContent,
  type FileEntry,
  FsContract,
  MAX_OPEN_PATHS,
  type OpenElsewhere,
} from '@nanoforge-dev/editor-protocol';
import { type RpcApi, type RpcClient, RpcError } from '@nanoforge-dev/editor-rpc';

import type { ContentCache, TreeCache } from '../cache/cache.type';
import { sha1Hex } from '../cache/sha1';

const decoder = new TextDecoder();
/** Stats of a remote change batch on their way at once (a checkout touches thousands). */
const CONCURRENT_STATS = 16;
/** Cache lookups on their way at once: each one is a read of the browser's storage and a hash. */
const CONCURRENT_LOOKUPS = 32;

/** Hides files from the whole editor (see the server's file system). */
export const NFIGNORE_FILE = '.nfignore';

export interface WriteOptions {
  /** Fails with CONFLICT if the file changed since this hash (null = must not exist). */
  expectedHash?: string | null;
}

/** Whether two entries hold the same content (by hash when both have one). */
const sameContent = (a: FileEntry, b: FileEntry): boolean =>
  a.hash && b.hash ? a.hash === b.hash : a.mtime === b.mtime && a.size === b.size;

const sameEntry = (a: FileEntry, b: FileEntry): boolean =>
  a.kind === b.kind && a.size === b.size && a.mtime === b.mtime && a.hash === b.hash;

const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** Entries by path, and the paths in each folder: listing a folder reads only its own. */
class FileTree extends Map<string, FileEntry> {
  private readonly _children = new Map<string, Set<string>>();

  override set(path: string, entry: FileEntry): this {
    if (!this.has(path)) {
      const parent = parentOf(path);
      const siblings = this._children.get(parent) ?? new Set();
      this._children.set(parent, siblings.add(path));
    }
    return super.set(path, entry);
  }

  override delete(path: string): boolean {
    if (!super.delete(path)) return false;
    const parent = parentOf(path);
    const siblings = this._children.get(parent);
    siblings?.delete(path);
    if (!siblings?.size) this._children.delete(parent);
    return true;
  }

  override clear(): void {
    super.clear();
    this._children.clear();
  }

  /** Paths whose parent folder is `path` (in the order they joined the tree). */
  childPaths(path: string): Iterable<string> {
    return this._children.get(path) ?? [];
  }
}

/**
 * Files of the open project. The tree is loaded once (cached for fast startup), then kept in
 * sync by the server change stream. Contents come from the local cache, keyed by the hash the
 * tree gives each file: a copy is served when its hash is the tree's, whatever the dates say,
 * and a renamed or copied file is already there.
 */
export class ProjectFs implements Disposable {
  private readonly _fs: RpcApi<typeof FsContract>;
  private readonly _tree = new FileTree();
  private readonly _ready = new ObservableValue(false);
  private readonly _onDidChange = new Emitter<readonly FileChange[]>();
  private readonly _store = new DisposableStore();
  private readonly _changes = this._store.add(new MutableDisposable());
  private readonly _onDidLose = new Emitter<void>();
  /** Bumped by `reattach`: a refusal of a request sent before it is old news. */
  private _attached = 0;
  private _treeSave: ReturnType<typeof setTimeout> | undefined;
  /**
   * Ticks at each change of the tree. A reply only updates the paths nothing changed since its
   * request left: a listing or a read sent before a save must not put the older hash back.
   */
  private _clock = 0;
  /** Last tick each path changed at. */
  private readonly _changedAt = new Map<string, number>();
  /** The hash of each path's last save from here: its change coming back is no news. */
  private readonly _saved = new Map<string, string>();
  /** Last tick each path was removed at, with everything under it. */
  private readonly _removedAt = new Map<string, number>();

  /** Batched changes (from the server watcher and this client's own writes). */
  readonly onDidChange: Event<readonly FileChange[]> = this._onDidChange.event;
  /**
   * The server does not have the project open anymore (the idle sweep closed it while this tab
   * was away): the change stream is gone, and calls fail until it is opened again (`reattach`).
   * @internal for `ClientProject`, which opens it again.
   */
  readonly onDidLose: Event<void> = this._onDidLose.event;

  constructor(
    readonly projectId: string,
    private readonly _rpc: RpcClient,
    private readonly _contents: ContentCache,
    private readonly _treeCache: TreeCache,
  ) {
    this._fs = _rpc.api(FsContract);
  }

  /** True once the tree was fetched from the server (cached trees may be stale before). */
  get ready(): Observable<boolean> {
    return this._ready.readonly();
  }

  /** Loads the cached tree, subscribes to changes, then revalidates against the server. */
  async initialize(): Promise<void> {
    const cached = await this._treeCache.load();
    for (const entry of cached ?? []) this._tree.set(entry.path, entry);
    this._subscribe();
    this._store.add(
      this._rpc.onDidReconnect(() => {
        const attached = this._attached;
        this.refresh().catch((error: unknown) => {
          if (attached === this._attached) this._lost(error);
        });
      }),
    );
    await this.refresh();
  }

  /**
   * Once the server has the project open again: follows its changes again and catches up.
   * @internal for `ClientProject`, which opens it again.
   */
  async reattach(): Promise<void> {
    this._attached++;
    this._subscribe();
    await this.refresh();
  }

  /** Re-fetches the whole tree and reports the differences as changes. */
  async refresh(): Promise<void> {
    const sent = this._clock;
    const entries = await this._fs.list({ project: this.projectId, path: '', recursive: true });
    const next = new Map(entries.map((entry) => [entry.path, entry]));
    /**
     * What changed since the listing left stays as the tree has it. A path the tree does not
     * have yet (a change waiting for its stat) takes the listing's entry, unless it was removed.
     */
    for (const path of new Set([...next.keys(), ...this._tree.keys()])) {
      if (!this._changedSince(path, sent)) continue;
      const current = this._tree.get(path);
      if (current) next.set(path, current);
      else if (this._removedSince(path, sent)) next.delete(path);
    }
    const changes: FileChange[] = [];
    for (const [path, entry] of next) {
      const previous = this._tree.get(path);
      if (!previous) changes.push({ type: 'created', path, kind: entry.kind });
      else if (entry.kind === 'file' && !sameContent(previous, entry)) {
        changes.push({ type: 'changed', path, kind: entry.kind });
      }
    }
    for (const [path, entry] of this._tree) {
      if (!next.has(path)) changes.push({ type: 'deleted', path, kind: entry.kind });
    }
    const tick = ++this._clock;
    for (const [path, entry] of this._tree) {
      const listed = next.get(path);
      if (!listed) this._removedAt.set(path, tick);
      else if (!sameEntry(entry, listed)) this._changedAt.set(path, tick);
    }
    for (const path of next.keys()) if (!this._tree.has(path)) this._changedAt.set(path, tick);
    this._tree.clear();
    for (const [path, entry] of next) this._tree.set(path, entry);
    this._ready.set(true);
    await this._treeCache.save([...next.values()]);
    if (changes.length) this._onDidChange.fire(changes);
  }

  /** Last known entry (synchronous, from the tree). */
  entry(path: string): FileEntry | undefined {
    return this._tree.get(path);
  }

  /** Direct children of a directory, from the tree. */
  children(path: string): FileEntry[] {
    return [...this._tree.childPaths(path)]
      .map((child) => this._tree.get(child)!)
      .sort((a, b) =>
        a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === 'directory' ? -1 : 1,
      );
  }

  get entries(): readonly FileEntry[] {
    return [...this._tree.values()];
  }

  /**
   * `fresh` asks the server even when the cached content looks current: the tree only learns
   * of a change on disk when the watcher reports it. The server then sends the bytes only if the
   * cached copy is out of date.
   */
  async read(path: string, options: { fresh?: boolean } = {}): Promise<FileContent> {
    const [result] = await this._fetch([path], options.fresh ?? false);
    if (!result || 'error' in result)
      throw new RpcError(
        (result?.error.code ?? 'INTERNAL') as RpcError['code'],
        result?.error.message ?? `Could not read ${path}`,
      );
    return result;
  }

  /**
   * Reads several files at once (a project opening, open tabs, type information): the ones the
   * cache has cost nothing, the others come in a few batched requests. Unreadable files are left
   * out.
   */
  async readMany(paths: readonly string[]): Promise<Map<string, FileContent>> {
    const results = await this._fetch(paths, false);
    return new Map(
      results.flatMap((result) => ('error' in result ? [] : [[result.path, result] as const])),
    );
  }

  async readText(
    path: string,
    options: { fresh?: boolean } = {},
  ): Promise<{ text: string; hash: string; mtime: number }> {
    const file = await this.read(path, options);
    return { text: decoder.decode(file.content), hash: file.hash, mtime: file.mtime };
  }

  async write(
    path: string,
    content: Uint8Array | string,
    options: WriteOptions = {},
  ): Promise<FileEntry & { hash: string }> {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    /** Known before the save leaves: its own change from the watcher may come back first. */
    const hash = await sha1Hex(bytes).catch(() => undefined);
    const savedBefore = this._saved.get(path);
    if (hash) this._saved.set(path, hash);
    const result = await this._fs
      .write({
        project: this.projectId,
        path,
        content,
        ...(options.expectedHash !== undefined && { expectedHash: options.expectedHash }),
      })
      .catch((error: unknown) => {
        if (savedBefore === undefined) this._saved.delete(path);
        else this._saved.set(path, savedBefore);
        throw error;
      });
    const existed = this._tree.has(path);
    this._saved.set(path, result.hash);
    this._setEntry(path, {
      path,
      kind: 'file',
      size: result.size,
      mtime: result.mtime,
      hash: result.hash,
    });
    /**
     * Kept only if the server wrote exactly these bytes: the cache must never lie. Stored in the
     * background: the file is saved, and the cache keeps the bytes in memory at once.
     */
    if (hash === result.hash) void this._contents.set(result.hash, bytes).catch(() => undefined);
    this._scheduleTreeSave();
    this._onDidChange.fire([{ type: existed ? 'changed' : 'created', path, kind: 'file' }]);
    return result;
  }

  async mkdir(path: string): Promise<void> {
    const entry = await this._fs.mkdir({ project: this.projectId, path });
    this._setEntry(path, entry);
  }

  async rename(from: string, to: string, overwrite = false): Promise<void> {
    await this._fs.rename({ project: this.projectId, from, to, overwrite });
    await this.refresh();
  }

  async copy(from: string, to: string, overwrite = false): Promise<void> {
    await this._fs.copy({ project: this.projectId, from, to, overwrite });
    await this.refresh();
  }

  /** Moves the entry to the project trash; resolves with its place there (for `restore`). */
  async delete(path: string): Promise<{ trashPath: string }> {
    const kind = this.entry(path)?.kind ?? 'file';
    const result = await this._fs.delete({ project: this.projectId, path });
    this._removeFromTree(path);
    this._scheduleTreeSave();
    this._onDidChange.fire([{ type: 'deleted', path, kind }]);
    return result;
  }

  /**
   * Undo of a creation: deletes the entries, last one first. Throws, deleting nothing, when
   * another session has one of them open.
   */
  async undoCreate(paths: readonly string[]): Promise<void> {
    await this.assertNotOpenElsewhere(paths);
    for (const path of [...paths].reverse()) await this.delete(path);
  }

  /** Throws, naming them, when others have a file at these paths, or under them, open. */
  async assertNotOpenElsewhere(paths: readonly string[]): Promise<void> {
    const { openElsewhere } = this._rpc.api(CollabContract);
    const open: OpenElsewhere[] = [];
    for (let at = 0; at < paths.length; at += MAX_OPEN_PATHS)
      open.push(
        ...(await openElsewhere({
          project: this.projectId,
          paths: paths.slice(at, at + MAX_OPEN_PATHS),
        })),
      );
    if (!open.length) return;
    const names = (users: OpenElsewhere['users']) => users.map(({ name }) => name).join(', ');
    throw new Error(
      `${open.map(({ path, users }) => `${path} is open for ${names(users)}`).join('; ')}. Undo again once it is closed there.`,
    );
  }

  /** Undo of `delete`: brings the entry back from the trash. */
  async restore(trashPath: string, path: string): Promise<void> {
    await this._fs.restore({ project: this.projectId, trashPath, path });
    await this.refresh();
  }

  /** Local editors: shows the entry in the OS file manager. */
  async reveal(path: string): Promise<void> {
    await this._fs.reveal({ project: this.projectId, path });
  }

  dispose(): void {
    if (this._treeSave) {
      clearTimeout(this._treeSave);
      void this._treeCache.save([...this._tree.values()]);
    }
    this._store.dispose();
    this._onDidChange.dispose();
    this._onDidLose.dispose();
  }

  /** The client drops a stream the server refused: a new one replaces it. */
  private _subscribe(): void {
    this._changes.value = this._rpc.subscribe(
      FsContract,
      'changes',
      { project: this.projectId },
      ({ changes }) => void this._applyRemote(changes),
      { onError: this._lost },
    );
  }

  private readonly _lost = (error: unknown): void => {
    if (errorCodeOf(error) === 'NOT_FOUND') this._onDidLose.fire();
  };

  private async _applyRemote(changes: readonly FileChange[]): Promise<void> {
    const relevant: FileChange[] = [];
    /**
     * What requests already on their way say of these paths is older than these changes, and
     * the hash the tree has is no longer known to be current: until the stat answers, reads go to
     * the server. `before` keeps the entries to tell whether the content changed.
     */
    const before = new Map<string, FileEntry>();
    for (const change of changes) {
      this._changedAt.set(change.path, ++this._clock);
      const current = this._tree.get(change.path);
      if (!current?.hash) continue;
      before.set(change.path, current);
      this._tree.set(change.path, { ...current, hash: undefined });
    }
    /**
     * Every change is checked with a stat, deletions included: events come late and out of order
     * (the echo of a deletion after the file was made again), the stat tells what is there now.
     * A few stats are on their way at once; their answers are applied in the batch's order.
     */
    const stats: Promise<{ sent: number; entry: FileEntry | null }>[] = [];
    const stat = (path: string) => {
      const sent = this._clock;
      return this._fs
        .stat({ project: this.projectId, path })
        .catch(() => null)
        .then((entry) => ({ sent, entry }));
    };
    /** Removals of this batch: the stats sent with them are not older than them. */
    const own = new Set<number>();
    for (const [index, change] of changes.entries()) {
      while (stats.length < Math.min(changes.length, index + CONCURRENT_STATS))
        stats.push(stat(changes[stats.length]!.path));
      const { sent, entry } = await stats[index]!;
      if (!entry) {
        if (change.type !== 'deleted' || this._changedSince(change.path, sent, own)) continue;
        const prefix = `${change.path}/`;
        if (![...this._tree.keys()].some((key) => key === change.path || key.startsWith(prefix)))
          continue;
        this._removeFromTree(change.path);
        own.add(this._clock);
        relevant.push(change);
        continue;
      }
      const previous = before.get(change.path) ?? this._tree.get(change.path);
      /** A newer update already has the path: a read's is still told, a save told itself. */
      if (!this._changedSince(change.path, sent, own)) this._setEntry(change.path, entry);
      const now = this._tree.get(change.path);
      /** A save's own echo is absorbed once; any other content lands and forgets the save. */
      const saved = this._saved.get(change.path);
      this._saved.delete(change.path);
      if (!now || (previous && now.kind === 'file' && sameContent(previous, now))) continue;
      if (now.hash !== undefined && now.hash === saved) continue;
      relevant.push({ type: previous ? 'changed' : 'created', path: change.path, kind: now.kind });
    }
    this._scheduleTreeSave();
    if (relevant.length) this._onDidChange.fire(relevant);
    if (changes.some((change) => change.path === NFIGNORE_FILE)) await this.refresh();
  }

  /**
   * Contents of files: from the cache when the tree's hash is there (unless `fresh`), else from
   * the server, which answers `notModified` for a cached copy still current.
   */
  private async _fetch(
    paths: readonly string[],
    fresh: boolean,
  ): Promise<(FileContent | { path: string; error: { code: string; message: string } })[]> {
    const found = new Map<string, FileContent>();
    const cached = new Map<string, Uint8Array>();
    const ask: { path: string; knownHash?: string }[] = [];
    const lookups: { path: string; known?: FileEntry; bytes?: Uint8Array }[] = [];
    let next = 0;
    const lookup = async () => {
      for (let index = next++; index < paths.length; index = next++) {
        const path = paths[index]!;
        const known = this._tree.get(path);
        const bytes = known?.hash ? await this._contents.get(known.hash) : undefined;
        lookups[index] = { path, known, bytes };
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENT_LOOKUPS, paths.length) }, lookup));
    for (const { path, known, bytes } of lookups) {
      if (known?.hash && bytes) {
        if (!fresh) {
          found.set(path, { ...known, content: bytes, hash: known.hash });
          continue;
        }
        cached.set(path, bytes);
        ask.push({ path, knownHash: known.hash });
      } else ask.push({ path });
    }
    const errors = new Map<string, { code: string; message: string }>();
    /** Chunks of 64 files, 4 requests at a time, like reads one by one would overlap. */
    const chunks: (typeof ask)[] = [];
    for (let start = 0; start < ask.length; start += 64) chunks.push(ask.slice(start, start + 64));
    const readChunk = async (chunk: typeof ask) => {
      let pending = chunk;
      while (pending.length) {
        const sent = this._clock;
        const answer = await this._fs.readMany({ project: this.projectId, files: pending });
        for (const result of answer.files) {
          if ('error' in result) {
            errors.set(result.path, result.error);
            continue;
          }
          const entry: FileEntry = {
            path: result.path,
            kind: 'file',
            size: result.size,
            mtime: result.mtime,
            hash: result.hash,
          };
          if (!this._changedSince(result.path, sent)) this._setEntry(result.path, entry);
          if ('notModified' in result) {
            const bytes = cached.get(result.path);
            if (bytes) found.set(result.path, { ...entry, content: bytes, hash: result.hash });
            continue;
          }
          found.set(result.path, result);
          /** Stored in the background: the bytes are already here, and the disk is slow. */
          void this._contents.set(result.hash, result.content).catch(() => undefined);
        }
        const rest = new Set(answer.rest);
        pending = pending.filter((file) => rest.has(file.path));
      }
    };
    const queue = [...chunks];
    const worker = async () => {
      for (let chunk = queue.shift(); chunk; chunk = queue.shift()) await readChunk(chunk);
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    if (ask.length) this._scheduleTreeSave();
    return paths.map(
      (path) =>
        found.get(path) ?? {
          path,
          error: errors.get(path) ?? { code: 'NOT_FOUND', message: `Could not read ${path}` },
        },
    );
  }

  /**
   * Saves the tree a moment after it changed in this session (writes, remote changes, reads):
   * the cache's upkeep reads the saved trees to know which contents projects still use.
   */
  private _scheduleTreeSave(): void {
    clearTimeout(this._treeSave);
    this._treeSave = setTimeout(() => {
      this._treeSave = undefined;
      void this._treeCache.save([...this._tree.values()]);
    }, 1000);
  }

  private _setEntry(path: string, entry: FileEntry): void {
    this._tree.set(path, entry);
    this._changedAt.set(path, ++this._clock);
  }

  /**
   * Whether the tree changed at `path` (or removed a folder holding it) after tick `sent`,
   * removals at the `ignored` ticks aside.
   */
  private _changedSince(path: string, sent: number, ignored?: ReadonlySet<number>): boolean {
    return (this._changedAt.get(path) ?? 0) > sent || this._removedSince(path, sent, ignored);
  }

  /** Whether `path`, or a folder holding it, left the tree after tick `sent`. */
  private _removedSince(path: string, sent: number, ignored?: ReadonlySet<number>): boolean {
    for (let at = path; ; at = at.slice(0, at.lastIndexOf('/'))) {
      const removed = this._removedAt.get(at) ?? 0;
      if (removed > sent && !ignored?.has(removed)) return true;
      if (!at.includes('/')) return false;
    }
  }

  private _removeFromTree(path: string): void {
    this._removedAt.set(path, ++this._clock);
    for (const key of [...this._tree.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this._tree.delete(key);
    }
  }
}
