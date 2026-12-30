import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { FsContract } from '@nanoforge-dev/editor-protocol';
import { RpcError, type RpcRouter } from '@nanoforge-dev/editor-rpc';

import { revealInFileManager } from '../../fs/reveal';
import type { RequestContext } from '../../session/auth';
import type { Session } from '../../session/session-store';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the file system contract. */
export const implementFsRpc = (
  router: RpcRouter<RequestContext>,
  deps: CoreRpcDependencies,
): Disposable => {
  const { env, projects, collab, share } = deps;
  const filesOf = (session: Session, project: string) =>
    share.files(session, projects.get(session, project));
  return router.implement(FsContract, {
    methods: {
      stat: ({ project, path }, { session }) => filesOf(session, project).stat(path),
      list: ({ project, path, recursive }, { session }) =>
        filesOf(session, project).list(path, recursive),
      read: ({ project, path }, { session }) => filesOf(session, project).read(path),
      readMany: ({ project, files }, { session }) => filesOf(session, project).readMany(files),
      write: ({ project, path, content, expectedHash, createParents }, { session }) =>
        filesOf(session, project).write(path, content, {
          ...(expectedHash !== undefined && { expectedHash }),
          createParents,
        }),
      mkdir: ({ project, path }, { session }) => filesOf(session, project).mkdir(path),
      rename: ({ project, from, to, overwrite }, { session }) =>
        collab.of(session, project).rename(session, from, to, overwrite),
      copy: ({ project, from, to, overwrite }, { session }) =>
        filesOf(session, project).copy(from, to, overwrite),
      delete: ({ project, path }, { session }) => collab.of(session, project).delete(session, path),
      restore: ({ project, trashPath, path }, { session }) =>
        collab.of(session, project).restore(session, trashPath, path),
      reveal: async ({ project, path }, { session }) => {
        if (env.mode !== 'OFFLINE') {
          throw new RpcError('FORBIDDEN', 'Revealing files needs a local editor');
        }
        share.requireHost(session, 'Revealing files');
        await revealInFileManager(await filesOf(session, project).jail.resolve(path));
        return null;
      },
    },
    streams: {
      changes: ({ project }, { session }, sink) => {
        const files = filesOf(session, project);
        return projects.get(session, project).watcher.onDidChange((all) => {
          const changes = all.filter(({ path }) => !files.isKeptBack(path));
          if (changes.length) sink.emit({ changes });
        });
      },
    },
  });
};
