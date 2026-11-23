import {
  type AppInfo,
  type Disposable,
  DisposableStore,
  type EngineLibProvider,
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

/** A project opened in this editor window. */
export class ClientProject implements Disposable, EngineLibProvider {
  private readonly _store = new DisposableStore();
  private readonly _model: ObservableValue<ProjectModel>;
  private readonly _modelStream = this._store.add(new MutableDisposable());
  private _reopening: Promise<void> | undefined;

  readonly fs: ProjectFs;
  /** Apps as the kernel sees them (engine lib gating). */
  readonly apps: Observable<readonly AppInfo[]>;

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
    this._store.dispose();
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
   * recent entry, the same folder with the same trust, and follows it again. Ids are stable, so
   * the tab goes on as it was. Once at a time: the stream errors and the reconnect's refresh all
   * report it.
   */
  private _reopen(): Promise<void> {
    this._reopening ??= (async () => {
      const api = this._rpc.api(ProjectsContract);
      /**
       * shortcut: a folder that moved or changed trust (or a failed open) leaves the tab as it was,
       * until the project page shows its "not open anymore" screen for it.
       */
      const known = (await api.recent(null)).find((project) => project.id === this.id);
      if (!known) return;
      const opened = await api.open(known.ref);
      if (opened.id !== this.id || opened.trusted !== this.trusted) return;
      this._subscribeModel();
      await this.fs.reattach();
    })()
      .catch(() => undefined)
      .finally(() => (this._reopening = undefined));
    return this._reopening;
  }
}
