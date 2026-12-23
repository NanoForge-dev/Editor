import { existsSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { type InstalledPackage, RegistryContract } from '@nanoforge-dev/editor-protocol';
import { RpcError, type RpcRouter } from '@nanoforge-dev/editor-rpc';
import {
  DirectoryRegistry,
  LOCK_FILE,
  type OutdatedPackage,
  PACKAGES_FILE,
  ProjectPackages,
  type Registry,
  RegistryClient,
  RegistryError,
  installItem,
  pickVersion,
} from '@nanoforge-dev/registry';

import { PROJECT_PLUGINS_DIR } from '../../plugin/plugin-sources';
import type { RequestContext } from '../../session/auth';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the registry contract. */
export const implementRegistryRpc = (
  router: RpcRouter<RequestContext>,
  deps: CoreRpcDependencies,
): Disposable => {
  const { env, projects } = deps;
  const noRegistry = (): never => {
    throw new RegistryError('UNAVAILABLE', 'The registry is not available yet');
  };
  const registry: Registry = env.registryDir
    ? new DirectoryRegistry(env.registryDir)
    : env.registryUrl
      ? new RegistryClient({ baseUrl: env.registryUrl })
      : { search: noRegistry, get: noRegistry, download: noRegistry };
  const editorEngine = { editor: deps.version };
  /** Runs registry code, turning its failures into RPC errors with the same message. */
  const withRegistry = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      const code = (
        {
          NOT_FOUND: 'NOT_FOUND',
          UNAVAILABLE: 'UNAVAILABLE',
          INVALID: 'BAD_REQUEST',
          INTEGRITY: 'PRECONDITION_FAILED',
          CONFLICT: 'CONFLICT',
          IN_USE: 'CONFLICT',
        } as const
      )[error.code];
      throw new RpcError(code, error.message);
    }
  };
  const localOnly = () => {
    if (env.mode !== 'OFFLINE') throw new RpcError('FORBIDDEN', 'Installing is for local editors');
  };
  /** Refuses a symbolic link (or junction) on the way from a project's root to `parts`. */
  const refuseLinks = async (root: string, parts: readonly string[]) => {
    for (let depth = 1; depth <= parts.length; depth++) {
      const path = join(root, ...parts.slice(0, depth));
      if ((await lstat(path).catch(() => undefined))?.isSymbolicLink())
        throw new RpcError('BAD_REQUEST', `${path} is a symbolic link: refusing to change it`);
    }
  };
  /** Where a plugin goes; for a project, only when it is trusted and the way holds no link. */
  const pluginFolder = async (
    session: RequestContext['session'],
    target: { name: string; scope: 'user' | 'project'; project?: string | undefined },
    what: string,
  ) => {
    localOnly();
    if (target.scope === 'user') {
      deps.share.requireHost(session, "Changing this computer's plugins");
      return join(deps.plugins.installedDir, ...target.name.split('/'));
    }
    if (!target.project) throw new RpcError('BAD_REQUEST', 'A project is needed for this scope');
    const open = projects.get(session, target.project);
    projects.assertTrusted(open, what);
    const parts = [...PROJECT_PLUGINS_DIR.split('/'), ...target.name.split('/')];
    await refuseLinks(open.root, parts);
    return join(open.root, ...parts);
  };
  /**
   * Refuses a link as `nf_modules`, an entry in it or an entry of a scope, as the registry lib
   * does since NanoForge-dev/Editor#248: every change of the packages can reach any of them.
   */
  const refuseModuleLinks = async (root: string) => {
    const list = (path: string) => readdir(path).catch((): string[] => []);
    await refuseLinks(root, ['nf_modules']);
    for (const scope of await list(join(root, 'nf_modules'))) {
      await refuseLinks(root, ['nf_modules', scope]);
      for (const entry of await list(join(root, 'nf_modules', scope)))
        await refuseLinks(root, ['nf_modules', scope, entry]);
    }
  };
  /** A project's packages; `what` (a change) needs a trusted project, with no link in its way. */
  const packagesOf = async (session: RequestContext['session'], project: string, what?: string) => {
    localOnly();
    const open = projects.get(session, project);
    if (what) {
      projects.assertTrusted(open, what);
      await refuseModuleLinks(open.root);
      /** Registry 3.0.1 reads these through a link and writes tsconfig.json through one. */
      for (const file of ['tsconfig.json', PACKAGES_FILE, LOCK_FILE])
        await refuseLinks(open.root, [file]);
    }
    return new ProjectPackages(open.root, registry);
  };
  /** The project's packages; without the registry, without what is newer. */
  const listPackages = async (packages: ProjectPackages): Promise<InstalledPackage[]> => {
    const listed: readonly OutdatedPackage[] = await packages
      .outdated()
      .catch(async (error: unknown) => {
        if (error instanceof RegistryError && error.code === 'UNAVAILABLE') return packages.list();
        throw error;
      });
    return listed.map((entry) => ({ ...entry, dependents: [...entry.dependents] }));
  };
  return router.implement(RegistryContract, {
    methods: {
      search: ({ type, q, page }) => withRegistry(() => registry.search({ type, q, page })),
      details: ({ name }) =>
        withRegistry(async () => {
          const item = await registry.get(name);
          const compatible =
            item.type === 'plugin' ? pickVersion(item, '*', editorEngine)?.version : item.version;
          return { ...item, ...(compatible && { compatible }) };
        }),
      installPlugin: (input, { session }) =>
        withRegistry(async () => {
          const target = await pluginFolder(session, input, 'Installing plugins in the project');
          const item = await registry.get(input.name);
          if (item.type !== 'plugin')
            throw new RegistryError('INVALID', `${input.name} is a package, not a plugin`);
          const version = input.version
            ? item.versions.find((entry) => entry.version === input.version)
            : pickVersion(item, '*', editorEngine);
          if (!version) {
            throw new RegistryError(
              'NOT_FOUND',
              input.version
                ? `${input.name}@${input.version} was not found`
                : `No version of ${input.name} runs on this editor (${deps.version})`,
            );
          }
          await installItem(registry, {
            name: input.name,
            version: version.version,
            type: 'plugin',
            target,
            sha256: version.sha256,
          });
          await deps.deactivateServerPlugin?.(input.name, target);
          const project = input.project ? projects.get(session, input.project) : undefined;
          const located = (await deps.plugins.list(project)).find(
            (plugin) => plugin.dir === target && plugin.manifest?.entry.server,
          );
          if (located && (!project || project.trusted)) await deps.activateServerPlugin?.(located);
          return { version: version.version };
        }),
      uninstallPlugin: async (input, { session }) => {
        const target = await pluginFolder(session, input, "Removing the project's plugins");
        if (!existsSync(join(target, 'nanoforge.manifest.json')))
          throw new RpcError('NOT_FOUND', `${input.name} is not installed there`);
        await rm(target, { recursive: true, force: true });
        await deps.deactivateServerPlugin?.(input.name, target);
        return null;
      },
      packages: ({ project }, { session }) =>
        withRegistry(async () => listPackages(await packagesOf(session, project))),
      installPackage: ({ project, name, range }, { session }) =>
        withRegistry(async () => {
          const packages = await packagesOf(session, project, 'Installing packages');
          await packages.install(name, range);
          return listPackages(packages);
        }),
      uninstallPackage: ({ project, name }, { session }) =>
        withRegistry(async () => {
          const packages = await packagesOf(session, project, 'Removing packages');
          await packages.uninstall(name);
          return listPackages(packages);
        }),
      updatePackage: ({ project, name, latest }, { session }) =>
        withRegistry(async () => {
          const packages = await packagesOf(session, project, 'Updating packages');
          await packages.update(name, latest);
          return listPackages(packages);
        }),
      restorePackages: ({ project }, { session }) =>
        withRegistry(async () => {
          const packages = await packagesOf(session, project, 'Restoring packages');
          await packages.restore();
          return listPackages(packages);
        }),
    },
  });
};
