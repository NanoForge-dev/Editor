import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  type Disposable,
  DisposableStore,
  Emitter,
  type Event,
  type Logger,
  type Observable,
  ObservableValue,
} from '@nanoforge-dev/editor-kernel';
import type { ProjectModel, ProjectRef, RecentProject, User } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { ApiClient } from '../api/api-client';
import type { EditorEnv } from '../env/editor-env.type';
import { FileHashes } from '../fs/file-hashes';
import { MAX_READ_BYTES, NFIGNORE_FILE, ProjectFileSystem } from '../fs/fs-service';
import { PathJail, gitReason } from '../fs/path-jail';
import { ProjectWatcher } from '../fs/watcher';
import type { GitService } from '../git/git-service';
import { assertSameUser } from '../session/auth';
import type { Session } from '../session/session-store';
import { shortHash } from '../util/hash';
import { KeyedMutex } from '../util/keyed-mutex';
import { type ConfigLoader, executingConfigLoader, staticConfigLoader } from './config-loader';
import { discoverProject } from './discovery';
import { TrustStore } from './trust-store';

const MAX_RECENT = 20;
const GATEWAY_ID = /^[\w-]{1,60}$/;
/** Where a never-pushed clone goes when its repository got commits: outside every project. */
export const KEPT_DIR = '.nf-kept';
const CONFIG_CHANGE = /(^|\/)(nanoforge\.config\.[mc]?[jt]s|package\.json)$/;

/**
 * Root of a gateway project: the `dir` its metadata names inside the clone (the clone itself
 * without one). The metadata comes from the API, so it is jailed like any path, and never
 * leads into `.git` (a project there could write the repository's config: code on the next pull).
 */
export const gatewayProjectRoot = (clone: string, dir: string | null | undefined) =>
  dir ? new PathJail(clone, gitReason).resolve(dir) : Promise.resolve(clone);

/** An opened project: its files, watcher and live model. */
export class OpenProject implements Disposable {
  readonly fs: ProjectFileSystem;
  readonly watcher: ProjectWatcher;
  private readonly _model: ObservableValue<ProjectModel>;
  private readonly _store = new DisposableStore();
  private _rediscovery: ReturnType<typeof setTimeout> | undefined;
  private _lastReading = 0;
  private _newestReading = 0;

  constructor(
    readonly id: string,
    readonly root: string,
    readonly ref: ProjectRef,
    readonly location: string,
    /**
     * Whether its code may run: a local project the user trusted. A hosted project never is (its
     * code runs nowhere on the server); an untrusted local one opens in restricted mode.
     */
    readonly trusted: boolean,
    initial: ProjectModel,
    private readonly _loader: ConfigLoader,
    private readonly _logger: Logger,
    hashes?: FileHashes,
  ) {
    this.fs = new ProjectFileSystem(root, hashes, (path, error) =>
      this._logger.warn(`Skipped ${path}, which cannot be read, in ${location}`, error),
    );
    this._model = new ObservableValue(initial);
    this.watcher = new ProjectWatcher(this.fs.jail, {
      ignoredPaths: () => this._model.get().apps.flatMap((app) => (app.outDir ? [app.outDir] : [])),
      isIgnored: (path, directory) => this.fs.isIgnored(path, directory),
      onError: (error) => this._logger.warn(`Could not watch part of ${location}`, error),
    });
    void this.fs.refreshIgnore();
    void this.fs
      .purgeTrash()
      .catch((error: unknown) => this._logger.warn('Could not empty the old trash', error));
    this._store.add(
      this.watcher.onDidChange((changes) => {
        if (changes.some((change) => CONFIG_CHANGE.test(change.path))) this.scheduleRediscovery();
        if (changes.some((change) => change.path === NFIGNORE_FILE)) void this.fs.refreshIgnore();
      }),
    );
  }

  get name(): string {
    return this._model.get().name;
  }

  get model(): Observable<ProjectModel> {
    return this._model.readonly();
  }

  async rediscover(): Promise<ProjectModel> {
    const reading = ++this._lastReading;
    const model = await discoverProject({
      id: this.id,
      root: this.root,
      location: this.location,
      loader: this._loader,
    });
    /** Readings can overlap: one that started before the model's own is out of date. */
    if (reading < this._newestReading) return this._model.get();
    this._newestReading = reading;
    if (!isDeepStrictEqual(model, this._model.get())) this._model.set(model);
    return model;
  }

  /** Reads the project again in a moment, once for several calls. */
  scheduleRediscovery(): void {
    clearTimeout(this._rediscovery);
    this._rediscovery = setTimeout(() => {
      this.rediscover().catch((error: unknown) =>
        this._logger.error(`Rediscovery of ${this.id} failed`, error),
      );
    }, 200);
  }

  dispose(): void {
    clearTimeout(this._rediscovery);
    this._store.dispose();
    this.watcher.dispose();
  }
}

interface RecentStore {
  [userId: string]: (Omit<RecentProject, 'openedAt'> & { openedAt: string })[];
}

/**
 * Opens projects and keeps them alive. Project ids are stable: a hash of the real path
 * (offline) or the gateway id (online), independent from sessions.
 */
export class ProjectRegistry implements Disposable {
  private readonly _projects = new Map<string, OpenProject>();
  /** When each open project was last asked for. */
  private readonly _lastUsed = new Map<string, number>();
  private readonly _opening = new KeyedMutex();
  private readonly _recentLock = new KeyedMutex();
  /** File hashes of every project, kept between runs (`DATA_DIR/file-hashes.json`). */
  private readonly _hashes: FileHashes;
  private readonly _onDidClose = new Emitter<string>();
  /** The folders whose code a local editor may run. */
  readonly trust: TrustStore;

  /** A project was closed (nobody uses it anymore): its runtime can stop too. */
  readonly onDidClose: Event<string> = this._onDidClose.event;

  constructor(
    private readonly _env: EditorEnv,
    private readonly _git: GitService,
    private readonly _api: ApiClient,
    private readonly _logger: Logger,
    /** Whether a local session may reach an open project (a guest of a share: only shared ones). */
    private readonly _mayEnter: (session: Session, id: string) => boolean = () => true,
  ) {
    this._hashes = new FileHashes({
      maxBytes: MAX_READ_BYTES,
      file: join(_env.dataDir, 'file-hashes.json'),
    });
    this.trust = new TrustStore(_env.dataDir, async () =>
      Object.values(await this._readRecent()).flatMap((entries) =>
        entries.flatMap((entry) => ('path' in entry.ref ? [entry.ref.path] : [])),
      ),
    );
  }

  /** Throws when a project's code may not run (hosted, or a local folder not trusted). */
  assertTrusted(project: OpenProject, what: string): void {
    if (project.trusted) return;
    throw new RpcError(
      'FORBIDDEN',
      this._env.mode === 'ONLINE'
        ? `${what} is not available in a hosted editor`
        : `${what} needs a trusted folder: trust ${project.name} first`,
    );
  }

  /**
   * Trusts a local project's folder. The project closes, so it opens again with its code
   * running (its config read by running it).
   */
  async trustProject(project: OpenProject): Promise<void> {
    if (this._env.mode !== 'OFFLINE' || !('path' in project.ref))
      throw new RpcError('FORBIDDEN', 'Only local folders can be trusted');
    await this.trust.trust(project.ref.path);
    this.close(project.id);
  }

  /**
   * Stops trusting a local folder (a new project made where a trusted one was). A project open
   * there closes: it opens again in restricted mode.
   */
  async untrust(realPath: string): Promise<void> {
    await this.trust.untrust(realPath);
    this.close(shortHash(realPath));
  }

  async open(session: Session, ref: ProjectRef): Promise<OpenProject> {
    const { user } = session;
    const project =
      'path' in ref
        ? await this._openLocal(ref.path)
        : await this._openGateway(session, ref.gatewayId);
    assertSameUser(session, user?.id);
    session.projects.add(project.id);
    this._lastUsed.set(project.id, Date.now());
    if (user) await this._remember(user, project);
    return project;
  }

  /** Returns an opened project the session may access, else throws NOT_FOUND. */
  get(session: Session, id: string): OpenProject {
    const project = this._projects.get(id);
    const allowed =
      session.mode === 'OFFLINE'
        ? this._mayEnter(session, id)
        : session.user !== null && session.projects.has(id);
    if (!project || !allowed) throw new RpcError('NOT_FOUND', `Project ${id} is not open`);
    this._lastUsed.set(id, Date.now());
    return project;
  }

  /** Ids of the open projects. */
  get openIds(): string[] {
    return [...this._projects.keys()];
  }

  /**
   * Closes the projects nobody uses: no `inUse` (a connected editor holds it) and not asked for
   * during `idleMs`. Each one keeps a watcher, so a hosted server must not keep them all.
   */
  sweep(inUse: (id: string) => boolean, idleMs: number, now = Date.now()): void {
    for (const id of this.openIds) {
      if (!inUse(id) && now - (this._lastUsed.get(id) ?? 0) > idleMs) this.close(id);
    }
  }

  close(id: string): void {
    const project = this._projects.get(id);
    if (!project) return;
    this._projects.delete(id);
    this._lastUsed.delete(id);
    project.dispose();
    this._logger.info(`Closed project ${project.name} (${id})`);
    this._onDidClose.fire(id);
  }

  async recent(user: User): Promise<RecentProject[]> {
    const store = await this._readRecent();
    return (store[user.id] ?? []).map((entry) => ({
      ...entry,
      openedAt: new Date(entry.openedAt),
    }));
  }

  forget(user: User, id: string): Promise<void> {
    return this._updateRecent((store) => {
      store[user.id] = (store[user.id] ?? []).filter((entry) => entry.id !== id);
    });
  }

  dispose(): void {
    void this._hashes.flush();
    for (const project of this._projects.values()) project.dispose();
    this._projects.clear();
    this._onDidClose.dispose();
  }

  /**
   * Checks that a local folder could be opened, without opening it or running its code: throws as
   * `open` does (FORBIDDEN on a hosted editor or outside the root folder, NOT_FOUND).
   */
  async locate(path: string): Promise<void> {
    await this._localFolder(path);
  }

  private async _openLocal(path: string): Promise<OpenProject> {
    const real = await this._localFolder(path);
    const trusted = await this.trust.isTrusted(real);
    return this._getOrCreate(shortHash(real), real, { path: real }, real, trusted);
  }

  /** The real path of a local project's folder, inside the root folder. */
  private async _localFolder(path: string): Promise<string> {
    if (this._env.mode === 'ONLINE') {
      throw new RpcError('FORBIDDEN', 'Local projects cannot be opened on a hosted editor');
    }
    const target = resolve(this._env.fsRoot, path);
    const rel = relative(this._env.fsRoot, target);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new RpcError('FORBIDDEN', `Projects must be inside ${this._env.fsRoot}`);
    }
    const info = await stat(target).catch(() => undefined);
    if (!info?.isDirectory()) throw new RpcError('NOT_FOUND', `No project directory at ${path}`);
    return realpath(target);
  }

  private async _openGateway(session: Session, gatewayId: string): Promise<OpenProject> {
    if (this._env.mode !== 'ONLINE') {
      throw new RpcError('FORBIDDEN', 'Gateway projects need an online editor');
    }
    if (!GATEWAY_ID.test(gatewayId)) {
      throw new RpcError('BAD_REQUEST', `Not a project id: ${gatewayId.slice(0, 80)}`);
    }
    const gateway = await this._api.gatewayProject(session, gatewayId);
    const id = `gw-${gatewayId}`;
    return this._opening.run(id, async () => {
      const root = join(this._env.fsRoot, id);
      const url = gateway.gatewayProjectRegistryUrl;
      if (this._git.isRepository(root) && !this._projects.has(id))
        await this._sync(root, url, gateway.token);
      if (!this._git.isRepository(root)) {
        await mkdir(dirname(root), { recursive: true });
        await this._git.clone(url, root, gateway.token);
      }
      const projectRoot = await gatewayProjectRoot(
        root,
        gateway.gatewayProjectRegistryMetadata.dir,
      );
      return this._getOrCreate(id, projectRoot, { gatewayId }, gateway.name, false);
    });
  }

  /**
   * Brings a clone up to its remote before it opens. A clone never pushed (no upstream) waits for
   * its setup while the remote is empty. Once the remote has commits, one holding nothing is
   * removed to be cloned again, and one with files but no commit (written before hosted projects
   * could be set up) gets the remote's commits pulled under them (git refuses to overwrite one).
   * One whose first commit was never pushed is moved aside, never deleted: that commit may hold
   * such files too.
   */
  private async _sync(root: string, url: string, token: string): Promise<void> {
    if (await this._git.hasUpstream(root)) {
      await this._git.pull(root, url, token);
      return;
    }
    const commits = await this._git.hasCommits(root);
    if (!commits && (await readdir(root)).every((name) => name === '.git')) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    if (!(await this._git.remoteHasCommits(root, { url, token }))) return;
    if (!commits) {
      await this._git.pull(root, url, token);
      return;
    }
    const kept = join(this._env.fsRoot, KEPT_DIR, `${basename(root)}-${Date.now()}`);
    await mkdir(dirname(kept), { recursive: true });
    await rename(root, kept);
    this._logger.warn(
      `${basename(root)} was never pushed and its repository has commits now: moved to ${kept}`,
    );
  }

  private _getOrCreate(
    id: string,
    root: string,
    ref: ProjectRef,
    location: string,
    trusted: boolean,
  ): Promise<OpenProject> {
    return this._opening.run(`open:${id}`, async () => {
      const existing = this._projects.get(id);
      if (existing) return existing;
      const loader = trusted ? executingConfigLoader : staticConfigLoader;
      const model = await discoverProject({ id, root, location, loader });
      const project = new OpenProject(
        id,
        root,
        ref,
        location,
        trusted,
        model,
        loader,
        this._logger,
        this._hashes,
      );
      this._projects.set(id, project);
      this._logger.info(`Opened project ${model.name} (${id}) at ${root}`);
      return project;
    });
  }

  private _remember(user: User, project: OpenProject): Promise<void> {
    const entry = {
      id: project.id,
      name: project.name,
      location: project.location,
      ref: project.ref,
      openedAt: new Date().toISOString(),
    };
    return this._updateRecent((store) => {
      store[user.id] = [
        entry,
        ...(store[user.id] ?? []).filter((item) => item.id !== project.id),
      ].slice(0, MAX_RECENT);
    });
  }

  /** Read, change and write the recent projects one at a time: two opens never lose a list. */
  private _updateRecent(change: (store: RecentStore) => void): Promise<void> {
    return this._recentLock.run('recent', async () => {
      const store = await this._readRecent();
      change(store);
      await this._writeRecent(store);
    });
  }

  private get _recentFile(): string {
    return join(this._env.dataDir, 'recent-projects.json');
  }

  private async _readRecent(): Promise<RecentStore> {
    if (!existsSync(this._recentFile)) return {};
    try {
      return JSON.parse(await readFile(this._recentFile, 'utf8')) as RecentStore;
    } catch (error) {
      this._logger.warn(`Ignoring unreadable ${basename(this._recentFile)}`, error);
      return {};
    }
  }

  private async _writeRecent(store: RecentStore): Promise<void> {
    await mkdir(this._env.dataDir, { recursive: true });
    const temp = `${this._recentFile}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`);
      await rename(temp, this._recentFile);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
}
