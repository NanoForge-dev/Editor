import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { CollabContract } from '@nanoforge-dev/editor-protocol';
import type { RpcRouter } from '@nanoforge-dev/editor-rpc';

import type { RequestContext } from '../../session/auth';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the collaboration contract. */
export const implementCollabRpc = (
  router: RpcRouter<RequestContext>,
  { collab }: CoreRpcDependencies,
): Disposable =>
  router.implement(CollabContract, {
    methods: {
      unsavedTexts: ({ project }, { session }) => collab.of(session, project).unsavedTexts(session),
      recoverText: ({ project, id }, { session }) =>
        collab.of(session, project).recoverText(session, id),
      openElsewhere: ({ project, paths }, { session }) =>
        collab.of(session, project).openElsewhere(session, paths),
    },
    streams: {
      document: (params, { session }, sink) => collab.joinDocument(session, params, sink),
      awareness: ({ project }, { session }, sink) => collab.joinPresence(session, project, sink),
      files: ({ project }, { session }, sink) => collab.watchFiles(session, project, sink),
    },
  });
