import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  type Disposable,
  DisposableStore,
  type Logger,
  type LoggerService,
  type PluginManifest,
} from '@nanoforge-dev/editor-kernel';
import type { Contract, Implementation, RpcRouter } from '@nanoforge-dev/editor-rpc';

import type { RequestContext } from '../session/auth';
import type { LocatedPlugin, PluginSourceKind } from './plugin-sources';

/** Server-side services a plugin server entry may use. */
export interface ServerPluginServices {
  readonly [name: string]: unknown;
}

/** What a plugin's `entry.server` module receives in `activate`. */
export interface ServerPluginContext<S extends ServerPluginServices = ServerPluginServices> {
  readonly name: string;
  readonly manifest: PluginManifest;
  readonly subscriptions: DisposableStore;
  readonly logger: Logger;
  readonly services: S;
  /** RPC namespace of the plugin: contracts must use it (`plugin.<name>`). */
  readonly namespace: string;
  implement<C extends Contract>(
    contract: C,
    implementation: Implementation<C, RequestContext>,
  ): Disposable;
}

export interface ServerPluginModule {
  activate?(context: ServerPluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export const pluginNamespace = (name: string) => `plugin.${name}`;

/** Which copy of a plugin wins when several sources hold it (later sources shadow earlier ones). */
const SOURCE_RANK: Record<PluginSourceKind, number> = {
  bundled: 0,
  installed: 1,
  project: 2,
  dev: 3,
};

interface ActiveServerPlugin {
  readonly plugin: LocatedPlugin;
  readonly module: ServerPluginModule;
  readonly store: DisposableStore;
}

/** Runs `entry.server` of enabled plugins inside the editor server (trusted plugins). */
export class ServerPluginHost implements Disposable {
  private readonly _active = new Map<string, ActiveServerPlugin>();
  /**
   * The last activation asked for, per name: a request for the same folder shares it, one for
   * another copy runs after it. Requests apply in order, except that a running copy of a higher
   * source (`SOURCE_RANK`) keeps running over one asked for later, which becomes its shadowed copy.
   * `project`: a project copy is somewhere in the chain, or may run again if the copy fails (a
   * project sync waits for it).
   */
  private readonly _activating = new Map<
    string,
    { dir: string; project: boolean; done: Promise<void> }
  >();
  /**
   * The project plugins the last `syncProject` wanted, and its count: a project copy asked for
   * before it and not wanted by it never starts (its project closed meanwhile).
   */
  private _project = { sync: 0, dirs: new Set<string>() };
  /**
   * Plugins a copy of the same name and a higher source replaced, run again when that copy stops.
   * shortcut: one per name (a dev copy over a project copy over an installed one forgets the
   * installed one), keep a stack if that case shows up.
   */
  private readonly _shadowed = new Map<string, LocatedPlugin>();

  constructor(
    private readonly _router: RpcRouter<RequestContext>,
    private readonly _services: ServerPluginServices,
    private readonly _logs: LoggerService,
  ) {}

  get active(): string[] {
    return [...this._active.keys()];
  }

  activate(plugin: LocatedPlugin): Promise<void> {
    const name = plugin.manifest?.name;
    if (
      !name ||
      !plugin.manifest?.entry.server ||
      this._active.get(name)?.plugin.dir === plugin.dir
    )
      return Promise.resolve();
    const pending = this._activating.get(name);
    if (pending?.dir === plugin.dir) return pending.done;
    const { sync } = this._project;
    const done = (pending?.done ?? Promise.resolve())
      .then(() => (this._outdated(plugin, sync) ? undefined : this._replace(plugin)))
      .finally(() => {
        if (this._activating.get(name)?.done === done) this._activating.delete(name);
      });
    this._activating.set(name, {
      dir: plugin.dir,
      project:
        plugin.source === 'project' ||
        pending?.project === true ||
        this._active.get(name)?.plugin.source === 'project' ||
        this._shadowed.get(name)?.source === 'project',
      done,
    });
    return done;
  }

  /**
   * Runs the server entries of exactly these project plugins (those the editor enabled for the
   * open project) and stops every other project plugin's, those of a previous project included.
   * A plugin a project copy had replaced runs again. A newer call takes over: this one stops.
   */
  async syncProject(plugins: readonly LocatedPlugin[]): Promise<void> {
    const wanted = new Set(plugins.map((plugin) => plugin.dir));
    const sync = this._project.sync + 1;
    this._project = { sync, dirs: wanted };
    const names = new Set(plugins.map((plugin) => plugin.manifest?.name));
    /** shortcut: a hung project activate holds every later sync; add a timeout if that shows up. */
    await Promise.all(
      [...this._activating]
        .filter(([name, pending]) => pending.project || names.has(name))
        .map(([, pending]) => pending.done),
    );
    if (this._project.sync !== sync) return;
    for (const [name, shadowed] of [...this._shadowed]) {
      if (shadowed.source === 'project' && !wanted.has(shadowed.dir)) this._shadowed.delete(name);
    }
    for (const [name, active] of [...this._active]) {
      if (this._project.sync !== sync) return;
      if (active.plugin.source === 'project' && !wanted.has(active.plugin.dir))
        await this.deactivate(name);
    }
    for (const plugin of plugins) {
      if (this._project.sync !== sync) return;
      await this.activate(plugin);
    }
  }

  /**
   * Stops a plugin's server entry; with `dir`, only when the running copy is that folder's. A
   * plugin the stopped copy had replaced runs again. shortcut: updating an installed copy that
   * shadows a bundled one starts the bundled copy for a moment (this restores it, the next `activate`
   * replaces it); skip the restore during an update if that ever matters.
   */
  async deactivate(name: string, dir?: string): Promise<void> {
    if (dir && this._shadowed.get(name)?.dir === dir) this._shadowed.delete(name);
    const stopped = await this._stop(name, dir);
    if (!stopped) return;
    const shadowed = this._shadowed.get(name);
    this._shadowed.delete(name);
    if (shadowed) await this.activate(shadowed);
  }

  /**
   * Stops every server entry; no shadowed copy runs again. `_stop` logs its own errors.
   * shortcut: an activation still pending for a name not yet active is not stopped (it can start
   * after this); cancel pending activations if the host is ever disposed before shutdown.
   */
  dispose(): void {
    this._shadowed.clear();
    for (const name of [...this._active.keys()]) void this._stop(name);
  }

  /** Whether a project copy asked for during sync `sync` is no longer wanted. */
  private _outdated(plugin: LocatedPlugin, sync: number): boolean {
    return (
      plugin.source === 'project' &&
      sync !== this._project.sync &&
      !this._project.dirs.has(plugin.dir)
    );
  }

  /**
   * Activates a plugin, stopping first another copy of the same name: the lower source of the two
   * becomes the shadowed copy (a copy asked for under a higher one waits behind it).
   */
  private async _replace(plugin: LocatedPlugin): Promise<void> {
    const name = plugin.manifest!.name;
    const current = this._active.get(name);
    if (current?.plugin.dir === plugin.dir) return;
    if (current && SOURCE_RANK[current.plugin.source] > SOURCE_RANK[plugin.source]) {
      this._shadowed.set(name, plugin);
      return;
    }
    if (current) {
      if (SOURCE_RANK[plugin.source] > SOURCE_RANK[current.plugin.source])
        this._shadowed.set(name, current.plugin);
      await this._stop(name, undefined, false);
    }
    await this._activate(plugin);
    const shadowed = this._shadowed.get(name);
    if (shadowed && !this._active.has(name)) {
      this._shadowed.delete(name);
      if (shadowed.source !== 'project' || this._project.dirs.has(shadowed.dir))
        await this._activate(shadowed);
    }
  }

  /**
   * Stops a server entry; resolves with the plugin it was, or nothing when none ran. `wait`: let
   * an activation in progress finish first (not from inside that activation).
   */
  private async _stop(name: string, dir?: string, wait = true): Promise<LocatedPlugin | undefined> {
    if (wait) await this._activating.get(name)?.done;
    const active = this._active.get(name);
    if (!active || (dir && active.plugin.dir !== dir)) return undefined;
    this._active.delete(name);
    try {
      await active.module.deactivate?.();
    } catch (error) {
      this._logs.getLogger(`${name}(server)`).error('Server entry failed to deactivate', error);
    }
    this._dispose(name, active.store);
    return active.plugin;
  }

  private async _activate(plugin: LocatedPlugin): Promise<void> {
    const manifest = plugin.manifest!;
    const entry = manifest.entry.server!;
    const logger = this._logs.getLogger(`${manifest.name}(server)`);
    const store = new DisposableStore();
    const namespace = pluginNamespace(manifest.name);
    try {
      const url = pathToFileURL(join(plugin.dir, entry));
      url.searchParams.set('v', String(Date.now()));
      const imported = (await import(url.href)) as ServerPluginModule & {
        default?: ServerPluginModule;
      };
      const module = imported.default ?? imported;
      const context: ServerPluginContext = {
        name: manifest.name,
        manifest,
        subscriptions: store,
        logger,
        services: this._services,
        namespace,
        implement: (contract, implementation) => {
          if (contract.namespace !== namespace) {
            throw new Error(
              `${manifest.name} can only implement contracts in the "${namespace}" namespace`,
            );
          }
          return store.add(this._router.implement(contract, implementation));
        },
      };
      await module.activate?.(context);
      this._active.set(manifest.name, { plugin, module, store });
      logger.info('Server entry activated');
    } catch (error) {
      this._dispose(manifest.name, store);
      logger.error('Server entry failed to activate', error);
    }
  }

  /** Disposes a server entry's subscriptions: one that throws is logged, never stops the caller. */
  private _dispose(name: string, store: DisposableStore): void {
    try {
      store.dispose();
    } catch (error) {
      this._logs
        .getLogger(`${name}(server)`)
        .error('Server entry failed to dispose its subscriptions', error);
    }
  }
}
