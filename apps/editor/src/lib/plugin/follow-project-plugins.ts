import {
  type Disposable,
  type Logger,
  type PluginDescriptor,
  type PluginHost,
  parsePluginManifest,
  toDisposable,
} from '@nanoforge-dev/editor-kernel';
import { type ProjectService } from '@nanoforge-dev/editor-project';
import {
  type PluginListing,
  PluginsContract,
  RegistryContract,
} from '@nanoforge-dev/editor-protocol';
import { type RpcClient } from '@nanoforge-dev/editor-rpc';
import { CoreSettings, type SettingsService } from '@nanoforge-dev/editor-settings';
import type { NotificationService } from '@nanoforge-dev/editor-ui';

export const toDescriptor = (
  listing: PluginListing,
  logger: Logger,
): PluginDescriptor | undefined => {
  if (listing.error) {
    logger.warn(`Plugin at ${listing.baseUrl} skipped: ${listing.error}`);
    return undefined;
  }
  try {
    return {
      source: listing.source,
      baseUrl: new URL(listing.baseUrl, location.origin).href,
      manifest: parsePluginManifest(listing.manifest, listing.baseUrl),
    };
  } catch (error) {
    logger.error(`Invalid plugin manifest at ${listing.baseUrl}`, error);
    return undefined;
  }
};

/**
 * The open project's own plugins (`.nanoforge/plugins`) join the plugin set while it is open; in
 * a local editor, the server entries of those that load run while it is open.
 * Plugins that its packages suggest and that aren't installed are named in a notification, once
 * per project.
 *
 * On a hosted editor (`online`) a project is shared: anyone who can change it can change its
 * plugins, which would run in the others' editors. They load only for the projects the user
 * allowed (`plugins.trustedProjects`); otherwise a notification names them and offers to.
 */
export const followProjectPlugins = (options: {
  rpc: RpcClient;
  projects: ProjectService;
  plugins: PluginHost;
  notifications: NotificationService;
  logger: Logger;
  settings: SettingsService;
  online: boolean;
}): Disposable => {
  const { rpc, plugins, logger, settings } = options;
  const api = rpc.api(PluginsContract);

  const suggested = new Set<string>();
  const offered = new Set<string>();
  let listedFor: string | undefined;
  /** Counts the follow calls: a listing of an earlier one is dropped. */
  let follows = 0;
  let queue = Promise.resolve();

  const trusted = (project: string) =>
    options.online
      ? settings.get(CoreSettings.pluginsTrustedProjects).includes(project)
      : options.projects.current.get()?.trusted !== false;

  /**
   * Keeps a hosted project's own plugins out until allowed, and offers to allow them. A local
   * folder that is not trusted keeps them out too (restricted mode says so).
   */
  const allowed = (project: string | undefined, listings: readonly PluginListing[]) => {
    if (!project || trusted(project)) return listings;
    if (!options.online) return listings.filter((listing) => listing.source !== 'project');
    const own = listings.filter((listing) => listing.source === 'project');
    if (own.length && !offered.has(project)) {
      offered.add(project);
      const names = own
        .map((listing) => (listing.manifest as { name?: string } | null)?.name ?? listing.baseUrl)
        .join(', ');
      options.notifications.notify('warning', 'This project has its own plugins', {
        detail: `${names}. They would run in your editor, and anyone who can change the project can change them.`,
        actions: [
          {
            title: 'Allow its plugins',
            run: async () => {
              const list = settings.get(CoreSettings.pluginsTrustedProjects);
              await settings.set(
                CoreSettings.pluginsTrustedProjects,
                [...list, project],
                'account',
              );
              listedFor = undefined;
              follow(options.projects.current.get()?.id);
            },
          },
        ],
        timeout: 0,
      });
    }
    return listings.filter((listing) => listing.source !== 'project');
  };

  /**
   * Install actions only in a trusted folder: the project's manifests choose the names, and a
   * plugin installed for the user runs in every project. Keyed by trust too, so the actions come
   * once the folder is trusted (the project reopens with the same id).
   */
  const suggest = async (project: string) => {
    const installable = !options.online && trusted(project);
    const key = `${project}\0${installable}`;
    if (suggested.has(key)) return;
    suggested.add(key);
    const missing = (await api.suggestions({ project })).filter(
      (suggestion) => plugins.getPlugin(suggestion.name)?.status.kind !== 'ok',
    );
    if (!missing.length) return;
    const count = missing.length > 1 ? `${missing.length} plugins` : 'a plugin';
    const names = missing.map(({ name }) => name);
    /** Installs them (`registry.installPlugin`); they load once the editor reloads. */
    const install = async (scope: 'project' | 'user') => {
      const registry = rpc.api(RegistryContract);
      const failed: string[] = [];
      for (const name of names) {
        try {
          const { version } = await registry.installPlugin({ name, scope, project });
          if (scope === 'user')
            await settings.set(
              CoreSettings.pluginsAccount,
              Object.fromEntries(
                Object.entries({
                  ...settings.get(CoreSettings.pluginsAccount),
                  [name]: `^${version}`,
                }).sort(([a], [b]) => a.localeCompare(b)),
              ),
              'account',
            );
        } catch (error) {
          failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failed.length)
        options.notifications.notify('error', 'Some plugins could not be installed', {
          detail: failed.join('. '),
        });
      if (failed.length < names.length)
        options.notifications.notify('info', 'Plugins installed: reload the editor to finish', {
          actions: [{ title: 'Reload now', run: () => location.reload() }],
          timeout: 0,
        });
    };
    options.notifications.notify('info', `Packages in this project suggest ${count}`, {
      detail: `${missing
        .map(
          ({ name, suggestedBy }) =>
            `${name} (for ${suggestedBy.map((entry) => entry.package).join(', ')})`,
        )
        .join(', ')}.${
        options.online
          ? ' Install them from a local editor, or ask who runs this one.'
          : installable
            ? ' Install them in this project (.nanoforge/plugins), or for you in every project.'
            : ' Trust this folder to install them.'
      }`,
      ...(installable && {
        actions: [
          { title: 'Install for this project', run: () => void install('project') },
          { title: 'Install for me', run: () => void install('user') },
        ],
      }),
      timeout: options.online ? 15_000 : 0,
    });
  };

  /**
   * Runs the server entries of the project plugins that loaded (allowed, not disabled, not
   * failed), and stops the others: listing a project never runs its code.
   */
  const runServers = (project: string | null) =>
    api.runProjectServers({
      project,
      names: plugins.plugins
        .get()
        .filter((plugin) => plugin.descriptor.source === 'project' && plugin.status.kind === 'ok')
        .map((plugin) => plugin.name),
    });

  function follow(project: string | undefined) {
    if (project === listedFor) return;
    listedFor = project;
    /** Not the id: trusting a folder closes its project and opens it again under the same id. */
    const followed = ++follows;
    const stale = () => followed !== follows;
    queue = queue
      .then(async () => {
        const listings = await api.list(project ? { project } : null);
        if (stale()) return;
        await plugins.update(
          allowed(project, listings).flatMap((listing) => toDescriptor(listing, logger) ?? []),
        );
        if (stale()) return;
        if (!options.online) await runServers(project ?? null);
        if (project && !stale()) await suggest(project);
      })
      .catch((error: unknown) => {
        if (!stale()) logger.error('Could not load the project plugins', error);
      });
  }

  return toDisposable(options.projects.current.subscribe((project) => follow(project?.id)));
};
