import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { CodeContract } from '@nanoforge-dev/editor-protocol';
import type { RpcRouter } from '@nanoforge-dev/editor-rpc';

import { Formatter } from '../../project/formatter';
import { collectTypeFiles } from '../../project/type-files';
import type { RequestContext } from '../../session/auth';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the code contract. */
export const implementCodeRpc = (
  router: RpcRouter<RequestContext>,
  deps: CoreRpcDependencies,
): Disposable => {
  const { env, projects } = deps;
  /** The project's own Prettier runs its code: only in a trusted folder. */
  const projectFormatter = new Formatter('project');
  const staticFormatter = new Formatter('static');
  return router.implement(CodeContract, {
    methods: {
      typeFiles: async ({ project, from, module }, { session }) => {
        const open = projects.get(session, project);
        const fromDir = await open.fs.jail.resolve(from.split('/').slice(0, -1).join('/'));
        return collectTypeFiles(open.root, fromDir, module, {
          /** A link out of the project leads a guest nowhere: only the host reads its own files. */
          contained: env.mode === 'ONLINE' || deps.share.isGuest(session),
        });
      },
      format: async ({ project, path, text }, { session }) => {
        const open = projects.get(session, project);
        const formatter = open.trusted ? projectFormatter : staticFormatter;
        return formatter.format(open.root, await open.fs.jail.resolve(path), text);
      },
    },
  });
};
