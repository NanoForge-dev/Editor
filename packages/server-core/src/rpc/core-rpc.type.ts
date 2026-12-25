import type { ApiClient } from '../api/api-client';
import type { CollabService } from '../collab/collab-service';
import type { EditorEnv } from '../env/editor-env.type';
import type { GitService } from '../git/git-service';
import type { LocatedPlugin, PluginSources } from '../plugin/plugin-sources';
import type { CliService } from '../process/cli-service';
import type { ProjectRegistry } from '../project/project-registry';
import type { ProjectSetup } from '../project/project-setup';
import type { TemplateCatalog } from '../project/template-catalog';
import type { RuntimeManager } from '../runtime/project-runtime';
import type { SessionStore } from '../session/session-store';
import type {
  AccountSettingsBackend,
  ProjectLocalSettingsStore,
} from '../settings/account-backends';
import type { LanShare } from '../share/lan-share';

export interface CoreRpcDependencies {
  readonly env: EditorEnv;
  readonly version: string;
  readonly sessions: SessionStore;
  readonly projects: ProjectRegistry;
  readonly plugins: PluginSources;
  /** Runs a project plugin's server entry (local editors only). */
  readonly activateServerPlugin?: (plugin: LocatedPlugin) => Promise<void>;
  /** Stops a plugin's server entry (it was uninstalled, or is being replaced); `dir`: that copy only. */
  readonly deactivateServerPlugin?: (name: string, dir?: string) => Promise<void>;
  /** Runs exactly these project plugins' server entries, stopping the others (local editors). */
  readonly syncProjectServerPlugins?: (plugins: readonly LocatedPlugin[]) => Promise<void>;
  readonly accountSettings: AccountSettingsBackend;
  readonly cli: CliService;
  readonly api: ApiClient;
  readonly projectLocalSettings: ProjectLocalSettingsStore;
  readonly runtime: RuntimeManager;
  readonly git: GitService;
  /** The shared docs and presence of the open projects. */
  readonly collab: CollabService;
  /** The LAN share of a local editor: guests, and what stays with the host. */
  readonly share: LanShare;
  /** The templates offered by New project and a hosted project's setup page. */
  readonly templates: TemplateCatalog;
  /** Sets up hosted projects whose repository was never pushed. */
  readonly setup: ProjectSetup;
}
