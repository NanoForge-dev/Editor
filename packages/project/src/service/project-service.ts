import {
  type Disposable,
  type Observable,
  ObservableValue,
  createToken,
} from '@nanoforge-dev/editor-kernel';
import {
  type ProjectRef,
  ProjectsContract,
  type RecentProject,
} from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { type CacheFactory, ClientProject, memoryCacheFactory } from './client-project';

/** Opens projects through the editor server; one project is active per window. */
export class ProjectService implements Disposable {
  private readonly _current = new ObservableValue<ClientProject | undefined>(undefined);

  constructor(
    private readonly _rpc: RpcClient,
    private _caches: CacheFactory = memoryCacheFactory(),
  ) {}

  /** Where the next projects opened cache their files (the browser's caches, once known). */
  useCaches(caches: CacheFactory): void {
    this._caches = caches;
  }

  get current(): Observable<ClientProject | undefined> {
    return this._current.readonly();
  }

  /**
   * Opens a project. `trust`: a local folder not trusted yet is trusted first, before this window
   * loads it, so nothing asks for the instance the server closes when it trusts it.
   */
  async open(ref: ProjectRef, options: { trust?: boolean } = {}): Promise<ClientProject> {
    const projects = this._rpc.api(ProjectsContract);
    const opened = await projects.open(ref);
    if (!options.trust || opened.trusted) return this.load(opened.id);
    if (this._current.get()?.id === opened.id) this.close();
    await projects.trust({ id: opened.id });
    const { id } = await projects.open(ref);
    return this.load(id);
  }

  /** Attaches to a project already opened on the server (e.g. `/project/<id>` reload). */
  async load(id: string, onStage?: (stage: 'model' | 'files') => void): Promise<ClientProject> {
    if (this._current.get()?.id === id) return this._current.get()!;
    onStage?.('model');
    const api = this._rpc.api(ProjectsContract);
    const [model, trusted] = await Promise.all([api.model({ id }), api.isTrusted({ id })]);
    const project = new ClientProject(model, this._rpc, this._caches, trusted);
    onStage?.('files');
    await project.fs.initialize();
    this.close();
    this._current.set(project);
    return project;
  }

  /**
   * Trusts the open local project's folder: its code runs from now on (config, plugins, builds,
   * games). The server reopens it and this one closes: load it again (`load`, or a reload).
   */
  async trust(): Promise<void> {
    const current = this._current.get();
    if (!current) return;
    const api = this._rpc.api(ProjectsContract);
    await api.trust({ id: current.id });
    await api.open({ path: current.model.get().location });
    if (this._current.get() === current) this.close();
  }

  /** Throws, as `open` would, when a local folder can't be opened: nothing opens, no code runs. */
  async locate(path: string): Promise<void> {
    await this._rpc.api(ProjectsContract).locate({ path });
  }

  recent(): Promise<RecentProject[]> {
    return this._rpc.api(ProjectsContract).recent(null);
  }

  close(): void {
    const current = this._current.get();
    this._current.set(undefined);
    current?.dispose();
  }

  dispose(): void {
    this.close();
  }
}

export const ProjectServiceToken = createToken<ProjectService>('project.service');
