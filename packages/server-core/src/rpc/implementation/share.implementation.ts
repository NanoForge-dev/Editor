import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { ShareContract } from '@nanoforge-dev/editor-protocol';
import { RpcError, type RpcRouter } from '@nanoforge-dev/editor-rpc';

import type { RequestContext } from '../../session/auth';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the share contract: a local editor shared on the LAN (ADR 0008). */
export const implementShareRpc = (
  router: RpcRouter<RequestContext>,
  deps: CoreRpcDependencies,
): Disposable => {
  const { env, projects, share } = deps;
  const local = () => {
    if (env.mode !== 'OFFLINE')
      throw new RpcError('FORBIDDEN', 'Only a local editor is shared on the LAN');
  };
  return router.implement(ShareContract, {
    methods: {
      start: ({ project }, { session }) => {
        local();
        share.requireHost(session, 'Sharing');
        return share.start(session, projects.get(session, project).id);
      },
      stop: (_input, { session }) => {
        local();
        share.requireHost(session, 'Stopping the share');
        share.stop();
        return null;
      },
    },
  });
};
