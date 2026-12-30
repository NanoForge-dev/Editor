import { version as svelteVersion } from 'svelte/package.json';

import {
  HistoryService,
  HistoryServiceToken,
  registerHistoryCommands,
} from '@nanoforge-dev/editor-history';
import {
  type Container,
  CoreServices,
  type Disposable,
  DisposableStore,
  LogLevel,
  type Logger,
  type Observable,
  PluginHost,
  PluginHostToken,
  consoleSink,
  createCoreContainer,
  switchObservable,
} from '@nanoforge-dev/editor-kernel';
import {
  BrowserDataPrefixToken,
  ProjectService,
  ProjectServiceToken,
  browserDataPrefix,
  keepBrowserDataOf,
} from '@nanoforge-dev/editor-project';
import { PluginsContract, SessionContract, type SessionInfo } from '@nanoforge-dev/editor-protocol';
import { RpcClient, RpcClientToken, USER_HEADER } from '@nanoforge-dev/editor-rpc';
import { RuntimeSettings } from '@nanoforge-dev/editor-runtime';
import { version as sdkVersion } from '@nanoforge-dev/editor-sdk/package.json';
import {
  AccountSyncToken,
  CoreSettings,
  REQUIRED_PLUGINS,
  type SettingsService,
  followCurrentProject,
  settingsContributionHandler,
  setupSettings,
} from '@nanoforge-dev/editor-settings';
import {
  ChangesetPreviewServiceToken,
  IconThemeServiceToken,
  KeybindingServiceToken,
  LAYOUT_HISTORY_CONTEXT,
  NotificationServiceToken,
  PromptServiceToken,
  type Shell,
  StyleServiceToken,
  ThemeServiceToken,
  TourServiceToken,
  notifyError,
  setupShell,
} from '@nanoforge-dev/editor-ui';

import { installSharedModules } from '$lib/plugin/shared-modules';
import { registerCorePanels } from '$lib/project/register-core-panels';

import { AdoptionService, AdoptionServiceToken } from '../adoption/adoption-service';
import { registerCoreChecks } from '../adoption/core-checks';
import { followProjectCode } from '../code/follow-project-code';
import { followProjectPlugins, toDescriptor } from '../plugin/follow-project-plugins';
import { followProjectPresence } from '../presence/follow-project-presence';
import { followProjectCaches } from '../project/follow-project-caches';
import { followProjectTrust } from '../project/follow-project-trust';
import { followProjectRuntime } from '../runtime/follow-project-runtime';
import { followConnection } from '../share/follow-connection';
import { WorkspaceActions, WorkspaceActionsToken } from '../workspace/workspace-actions';
import { followSaved } from './follow-saved';
import { registerAppContributions } from './register-app-contributions';

/** How long startup waits for the editor server before saying it does not answer. */
const STARTUP_TIMEOUT_MS = 20_000;

export interface Editor extends Disposable {
  readonly services: Container;
  readonly rpc: RpcClient;
  readonly plugins: PluginHost;
  readonly projects: ProjectService;
  readonly settings: SettingsService;
  readonly history: HistoryService;
  readonly shell: Shell;
  /** Id of the project whose settings scopes are attached. */
  readonly projectSettings: Observable<string | undefined>;
  readonly session: SessionInfo;
  readonly logger: Logger;
}

/**
 * Reloads the page when someone else signed in from another tab or window: it still shows, and
 * keeps in the browser, the work of the user it loaded for. An expired session changes nothing.
 */
const reloadForAnotherUser = (rpc: RpcClient, userId: string): Disposable => {
  const check = () => {
    if (document.visibilityState === 'hidden') return;
    void rpc
      .api(SessionContract)
      .info(null)
      .then(({ user }) => {
        if (user && user.id !== userId) location.reload();
      })
      .catch(() => undefined);
  };
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  return {
    dispose: () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    },
  };
};

/**
 * Boots the editor in the browser: shared modules for plugins, the kernel container with the
 * core client services, then the plugin host.
 */
export const createEditor = async (
  onProgress: (step: string, done: number, total: number, description?: string) => void = () =>
    undefined,
): Promise<Editor> => {
  const TOTAL = 4;
  onProgress(
    'Connecting to the editor server',
    0,
    TOTAL,
    'Checking your session with the editor server.',
  );
  installSharedModules();
  const store = new DisposableStore();
  const services = store.add(createCoreContainer());
  const logs = services.get(CoreServices.Logger);
  logs.level = LogLevel.Debug;
  store.add(logs.addSink((entry) => entry.level >= LogLevel.Info && consoleSink(entry)));
  const logger = logs.getLogger('editor');

  /** Who this page is for: a hosted editor refuses its calls once someone else signs in. */
  let pageUser: SessionInfo['user'] = null;
  const rpc = store.add(
    new RpcClient({
      baseUrl: location.origin,
      headers: (): Record<string, string> =>
        pageUser ? { [USER_HEADER]: encodeURIComponent(pageUser.id) } : {},
    }),
  );
  const projects = store.add(new ProjectService(rpc));
  services.provide(RpcClientToken, rpc);
  services.provide(ProjectServiceToken, projects);
  services.provide(CoreServices.EngineLibs, {
    apps: switchObservable(
      {
        get: () => projects.current.get()?.apps,
        subscribe: (run) => projects.current.subscribe((project) => run(project?.apps)),
      },
      [],
    ),
  });

  const session = await rpc.api(SessionContract).info(null, { timeoutMs: STARTUP_TIMEOUT_MS });
  pageUser = session.user;
  /** Yjs only where files are shared (ADR 0008): a hosted editor never downloads it. */
  const collab =
    session.mode === 'OFFLINE' ? import('@nanoforge-dev/editor-code/collab') : undefined;
  /**
   * A hosted editor answers signed-in users only, and a shared one answers joined guests only:
   * without a user, the page asks to sign in or to join.
   */
  const signedOut = !session.user;
  onProgress(
    'Loading settings',
    1,
    TOTAL,
    session.mode === 'ONLINE'
      ? 'Reading your preferences and syncing your NanoForge account settings.'
      : 'Reading your editor preferences.',
  );
  const settingsSetup = store.add(
    await setupSettings({
      services,
      rpc,
      mode: session.mode,
      guest: session.guest,
      userId: session.user?.id ?? 'anonymous',
      signedOut,
    }),
  );
  store.add(settingsSetup.registry.register(...Object.values(RuntimeSettings)));
  const projectSettings = store.add(
    followCurrentProject(settingsSetup, projects.current, (error, project) =>
      logger.error(
        `The settings of project ${project.id} could not be read: defaults apply`,
        error,
      ),
    ),
  );
  const { settings } = settingsSetup;
  services.provide(AccountSyncToken, settingsSetup.account);
  store.add(followSaved(settings, settingsSetup.account));
  store.add(followProjectCaches({ services, projects, settings, session }));
  const browserPrefix = browserDataPrefix(session);
  services.provide(BrowserDataPrefixToken, browserPrefix);
  /** Not while signed out: an expired session would lose the user's unsaved edits. */
  if (session.mode === 'ONLINE' && session.user) {
    void keepBrowserDataOf(browserPrefix).catch((error: unknown) =>
      logger.error('What other users left in this browser could not be removed', error),
    );
    store.add(reloadForAnotherUser(rpc, session.user.id));
  }

  const history = store.add(
    new HistoryService({
      limit: settings.observe(CoreSettings.historyLimit),
      mergeWindowMs: settings.observe(CoreSettings.historyMergeWindow),
      localOrigin: { kind: 'user', id: session.user?.id ?? 'anonymous' },
    }),
  );
  services.provide(HistoryServiceToken, history);
  store.add(
    registerHistoryCommands(
      services.get(CoreServices.Commands),
      services.get(CoreServices.ContextKeys),
      history,
      { fallbackContext: LAYOUT_HISTORY_CONTEXT },
    ),
  );

  onProgress('Loading plugins', 2, TOTAL, 'Finding built-in, installed and local plugins.');
  const listings = signedOut
    ? []
    : await rpc.api(PluginsContract).list(null, { timeoutMs: STARTUP_TIMEOUT_MS });
  const plugins = store.add(
    new PluginHost({
      services,
      editorVersion: __EDITOR_VERSION__,
      runtimeVersions: { svelte: svelteVersion, sdk: sdkVersion },
      disabled: new Set(
        settings
          .get(CoreSettings.pluginsDisabled)
          .filter((name) => !REQUIRED_PLUGINS.includes(name)),
      ),
    }),
  );
  store.add(
    plugins.registerContributionHandler(settingsContributionHandler(settingsSetup.registry)),
  );
  services.provide(PluginHostToken, plugins);

  const shell = store.add(
    setupShell({
      extensions: services.get(CoreServices.Extensions),
      commands: services.get(CoreServices.Commands),
      contextKeys: services.get(CoreServices.ContextKeys),
      settings,
      logger: logs.getLogger('ui'),
      plugins,
    }),
  );
  services.provide(NotificationServiceToken, shell.notifications);
  services.provide(PromptServiceToken, shell.prompts);
  services.provide(KeybindingServiceToken, shell.keybindings);
  services.provide(StyleServiceToken, shell.styles);
  services.provide(ThemeServiceToken, shell.themes);
  services.provide(IconThemeServiceToken, shell.iconThemes);
  services.provide(TourServiceToken, shell.tours);
  /** `editor.local`: games, git and installs work here (tour steps, menus). */
  services.get(CoreServices.ContextKeys).set('editor.local', session.mode === 'OFFLINE');
  store.add(registerCorePanels(services.get(CoreServices.Extensions)));
  const code = store.add(
    followProjectCode({
      services,
      projects,
      rpc,
      sharedDocuments: (await collab)?.SharedDocuments,
      plugins,
      notifications: shell.notifications,
      history,
      browserPrefix,
      logger: logs.getLogger('editor'),
    }),
  );
  store.add(followProjectPresence({ services, projects, rpc, session }));
  if (session.mode === 'OFFLINE')
    store.add(followConnection(rpc.state, shell.notifications, session.guest));
  store.add(
    followProjectRuntime({
      services,
      projects,
      rpc,
      settings,
      logs,
      notifications: shell.notifications,
      enabled: session.mode === 'OFFLINE',
    }),
  );
  const workspace = store.add(
    new WorkspaceActions({
      services,
      projects,
      rpc,
      history,
      notifications: shell.notifications,
      prompts: shell.prompts,
      local: session.mode === 'OFFLINE',
    }),
  );
  services.provide(WorkspaceActionsToken, workspace);
  services.provide(ChangesetPreviewServiceToken, shell.changesets);
  store.add(registerCoreChecks(services, session, workspace));
  services.provide(
    AdoptionServiceToken,
    store.add(
      new AdoptionService({
        services,
        projects,
        settings,
        workspace,
        previews: shell.changesets,
        notifications: shell.notifications,
        logger: services.get(CoreServices.Logger).getLogger('adoption'),
      }),
    ),
  );
  store.add(registerAppContributions(services, session));
  store.add(
    history.onDidInvalidate(({ contextId, reason }) => {
      if (reason !== 'manual') {
        shell.notifications.notify(
          'warning',
          `Undo history of ${history.get(contextId)?.label ?? contextId} was cleared`,
          {
            detail:
              'What a step changed was modified since: its undo and redo steps were all removed.',
          },
        );
      }
    }),
  );

  store.add(
    history.onDidFail(({ action, label, error }) =>
      notifyError(shell.notifications, `Could not ${action}: ${label}`, error),
    ),
  );

  onProgress(
    'Starting plugins',
    3,
    TOTAL,
    listings.length
      ? `Checking and activating ${listings.length} plugin${listings.length > 1 ? 's' : ''}.`
      : 'No plugin to activate.',
  );
  await plugins.start(listings.flatMap((listing) => toDescriptor(listing, logger) ?? []));

  store.add(
    followProjectPlugins({
      rpc,
      projects,
      plugins,
      notifications: shell.notifications,
      logger,
      settings,
      online: session.mode === 'ONLINE',
    }),
  );
  store.add(
    followProjectTrust({
      projects,
      notifications: shell.notifications,
      commands: services.get(CoreServices.Commands),
      local: session.mode === 'OFFLINE',
      reload: () => location.reload(),
    }),
  );

  if (!signedOut)
    store.add(
      rpc.subscribe(PluginsContract, 'devChanges', null, ({ name, listing }) => {
        const descriptor = toDescriptor(listing, logger);
        if (descriptor?.manifest.entry.worker) {
          code.reloadWorkerPlugin(
            name,
            new URL(descriptor.manifest.entry.worker, descriptor.baseUrl).href,
          );
        }
        if (descriptor)
          plugins
            .reload(name, descriptor)
            .catch((error: unknown) => logger.error(`Reload of ${name} failed`, error));
      }),
    );

  return {
    services,
    rpc,
    plugins,
    projects,
    settings,
    history,
    shell,
    projectSettings: projectSettings.attached,
    session,
    logger,
    dispose: () => store.dispose(),
  };
};
