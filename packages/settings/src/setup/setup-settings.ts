import {
  type Container,
  CoreServices,
  type Disposable,
  DisposableStore,
  observe,
} from '@nanoforge-dev/editor-kernel';
import type { ClientProject } from '@nanoforge-dev/editor-project';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { AccountSyncStore } from '../account-sync/account-sync-store';
import type { AccountDocument, AccountRemote } from '../account-sync/account-sync.type';
import { rpcAccountRemote } from '../account-sync/rpc-account-remote';
import { CoreSettings } from '../definition/core-settings';
import { IndexedDbKeyValueStore } from '../key-value/indexed-db.key-value-store';
import type { KeyValueStore } from '../key-value/key-value-store.type';
import { MemoryKeyValueStore } from '../key-value/memory.key-value-store';
import { SettingsRegistry, SettingsRegistryToken } from '../registry/settings-registry';
import { SettingsService, SettingsServiceToken } from '../service/settings-service';
import { JsonFileScopeStore } from '../store/json-file.scope-store';
import { KeyValueScopeStore } from '../store/key-value.scope-store';
import {
  PROJECT_LOCAL_SETTINGS_FILE,
  PROJECT_SETTINGS_FILE,
  projectFileAdapter,
} from '../store/project-file-adapter';
import { RemoteProjectLocalStore } from '../store/remote-project-local.scope-store';

export interface SettingsSetupOptions {
  services: Container;
  rpc: RpcClient;
  mode: 'OFFLINE' | 'ONLINE';
  /**
   * A guest of a shared local editor: the project's `local.json` is the host's, so the guest's
   * projectLocal scope is kept by the server under its own user.
   */
  guest?: boolean;
  /** Identifies whose account data the browser caches (a user id). */
  userId: string;
  /**
   * A hosted editor with no signed-in user: the server refuses its account calls, so the account
   * scope stays in this browser and nothing is synced.
   */
  signedOut?: boolean;
  kv?: KeyValueStore;
}

export interface SettingsSetup extends Disposable {
  readonly settings: SettingsService;
  readonly registry: SettingsRegistry;
  readonly account: AccountSyncStore;
  /** Attaches the project and projectLocal scopes of a project (detached on dispose). */
  attachProject(project: ClientProject): Promise<Disposable>;
}

/** The account document kept in the browser, for an editor that has no account to sync with. */
const browserAccountRemote = (kv: KeyValueStore, key: string): AccountRemote => ({
  get: async () => (await kv.get<AccountDocument>(key)) ?? { revision: null, values: {} },
  put: async (baseRevision, values) => {
    const revision = String(Number(baseRevision ?? 0) + 1);
    await kv.set(key, { revision, values });
    return { revision };
  },
});

/**
 * Creates the settings services of an editor window: machine scope in IndexedDB, account scope
 * synced through the editor server, project scopes attached per project.
 */
export const setupSettings = async (options: SettingsSetupOptions): Promise<SettingsSetup> => {
  const { services, rpc } = options;
  const store = new DisposableStore();
  const logger = services.get(CoreServices.Logger).getLogger('settings');
  const kv =
    options.kv ??
    (IndexedDbKeyValueStore.isSupported()
      ? new IndexedDbKeyValueStore()
      : new MemoryKeyValueStore());

  const registry = new SettingsRegistry();
  store.add(registry.register(...Object.values(CoreSettings)));
  const settings = store.add(new SettingsService(registry, logger));
  services.provide(SettingsRegistryToken, registry);
  services.provide(SettingsServiceToken, settings);

  store.add(await settings.setStore('machine', new KeyValueScopeStore(kv, 'scope:machine')));

  const accountKey = `scope:account:${options.userId}`;
  const server = options.signedOut ? undefined : rpcAccountRemote(rpc);
  const remote = server ?? browserAccountRemote(kv, `${accountKey}:document`);
  const account = store.add(
    new AccountSyncStore(remote, kv, accountKey, {
      isSynced: (key) => registry.get(key)?.sync ?? true,
    }),
  );
  store.add(await settings.setStore('account', account));
  if (server) store.add({ dispose: server.watch(() => void account.sync()) });

  const i18n = services.get(CoreServices.Localization);
  store.add(observe(settings.observe(CoreSettings.locale), (locale) => i18n.setLocale(locale)));

  const attachProject = async (project: ClientProject): Promise<Disposable> => {
    const attached = new DisposableStore();
    const projectStore = new JsonFileScopeStore(
      projectFileAdapter(project.fs, PROJECT_SETTINGS_FILE),
    );
    const localStore =
      options.mode === 'ONLINE' || options.guest
        ? new RemoteProjectLocalStore(rpc, project.id)
        : new JsonFileScopeStore(
            projectFileAdapter(project.fs, PROJECT_LOCAL_SETTINGS_FILE, { gitignored: true }),
          );
    attached.add(projectStore);
    attached.add(localStore);
    try {
      attached.add(await settings.setStore('project', projectStore));
      attached.add(await settings.setStore('projectLocal', localStore));
    } catch (error) {
      attached.dispose();
      throw error;
    }
    return attached;
  };

  return { settings, registry, account, attachProject, dispose: () => store.dispose() };
};
