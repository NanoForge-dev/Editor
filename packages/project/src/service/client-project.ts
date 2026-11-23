import {
  type AppInfo,
  type Disposable,
  DisposableStore,
  Emitter,
  type EngineLibProvider,
  type Event,
  MutableDisposable,
  type Observable,
  ObservableValue,
  derived,
  errorCodeOf,
} from '@nanoforge-dev/editor-kernel';
import { type ProjectModel, ProjectsContract } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import type { ContentCache, TreeCache } from '../cache/cache.type';
import { MemoryContentCache } from '../cache/memory.content-cache';
import { MemoryTreeCache } from '../cache/memory.tree-cache';
import { ProjectFs } from '../fs/project-fs';

/** Where a project's files are cached (`ProjectCaches` in browsers that can keep them). */
export interface CacheFactory {
  contents(projectId: string): ContentCache;
  tree(projectId: string): TreeCache;
  /** Called when a project opens; the lease is disposed when it closes. */
  opened?(projectId: string): Disposable;
}

/** Caches that live as long as the page (tests, browsers without storage). */
export const memoryCacheFactory = (): CacheFactory => {
  const contents = new MemoryContentCache();
  return { contents: () => contents, tree: () => new MemoryTreeCache() };
};

/** Answers that say the project can't be opened again here (others may pass: offline, timeout). */
const DEFINITE = new Set(['NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED']);

/** A project opened in this editor window. */
export class ClientProject implements Disposable, EngineLibProvider {
  private readonly _store = new DisposableStore();
  private readonly _model: ObservableValue<ProjectModel>;
  private readonly _modelStream = this._store.add(new MutableDisposable());
  private readonly _onDidLose = new Emitter<void>();
  private _reopening: Promise<void> | undefined;
  /** When the last reopen began: a project lost again right after it is given up. */
  private _reopenedAt = -Infinity;
  /** Given up or disposed: nothing is opened again. */
  private _done = false;
  /** Lost again while the reopen was following the project again. */
  private _lostAgain = false;

  readonly fs: ProjectFs;
  /** Apps as the kernel sees them (engine lib gating). */
  readonly apps: Observable<readonly AppInfo[]>;
  /**
   * The server closed the project and it can't be opened again here (no recent entry, another id
   * or trust, a refused request, or lost again at once): the tab should say it is not open
   * anymore. Fires once. A failure that may pass (offline, timeout) waits for the next loss.
   * @internal for the project page.
   */
  readonly onDidLose: Event<void> = this._onDidLose.event;

  constructor(
    initial: ProjectModel,
    private readonly _rpc: RpcClient,
    caches: CacheFactory,
    /**
     * Whether its code may run here. An untrusted local folder is open in restricted mode: its
     * config is read without running it, and its plugins, builds and games don't run.
     */
    readonly trusted: boolean,
  ) {
    this._model = new ObservableValue(initial);
    this.fs = this._store.add(
      new ProjectFs(initial.id, _rpc, caches.contents(initial.id), caches.tree(initial.id)),
    );
    const lease = caches.opened?.(initial.id);
    if (lease) this._store.add(lease);
    this._subscribeModel();
    this._store.add(this.fs.onDidLose(() => void this._reopen()));
    this.apps = derived([this._model], (model) =>
      model.apps.map((app) => ({
        id: app.id,
        name: app.name,
        type: app.type,
        engineLibs: app.engineLibs,
      })),
    );
  }

  get id(): string {
    return this._model.get().id;
  }

  get model(): Observable<ProjectModel> {
    return this._model.readonly();
  }

  dispose(): void {
    this._done = true;
    this._store.dispose();
    this._onDidLose.dispose();
  }

  private _subscribeModel(): void {
    this._modelStream.value = this._rpc.subscribe(
      ProjectsContract,
      'model',
      { id: this.id },
      (model) => this._model.set(model),
      {
        onError: (error) => {
          if (errorCodeOf(error) === 'NOT_FOUND') void this._reopen();
        },
      },
    );
  }

  /**
   * The server closed the project (idle sweep) while this tab was away: opens it again from its
   * recent entry and follows it again. Ids are stable, so the tab goes on as it was. The server
   * decides the trust; a project that comes back with another id or trust than this tab runs
   * with is given up, so the tab never runs code under a trust it was not opened with. Once at a
   * time: the stream errors and the reconnect's refresh all report it.
   */
  private _reopen(): Promise<void> {
    if (this._done) return Promise.resolve();
    if (this._reopening) {
      this._lostAgain = true;
      return this._reopening;
    }
    /** The sweep closes a project after 30 minutes unused: lost again so soon, it stays lost. */
    if (Date.now() - this._reopenedAt < 30_000) {
      this._giveUp();
      return Promise.resolve();
    }
    this._reopening = (async () => {
      this._reopenedAt = Date.now();
      const api = this._rpc.api(ProjectsContract);
      const known = (await api.recent(null)).find((project) => project.id === this.id);
      if (this._done) return;
      if (!known) return this._giveUp();
      const opened = await api.open(known.ref);
      if (this._done) return;
      /**
       * shortcut: the server copy opened here stays open (the contract has no close, and the
       * session holds it); the sweep frees it once the tab is gone. Add a close when it matters.
       */
      if (opened.id !== this.id || opened.trusted !== this.trusted) return this._giveUp();
      /** What was told before the open was the same loss. */
      this._lostAgain = false;
      this._subscribeModel();
      await this.fs.reattach();
      if (this._lostAgain && !this._done) this._giveUp();
    })()
      .catch((error: unknown) => {
        if (this._done) return;
        if (DEFINITE.has(errorCodeOf(error) ?? '')) return this._giveUp();
        /** It may pass: the next reconnect's refusal tries again. */
        this._reopenedAt = -Infinity;
      })
      .finally(() => (this._reopening = undefined));
    return this._reopening;
  }

  private _giveUp(): void {
    this._done = true;
    this._onDidLose.fire();
  }
}
