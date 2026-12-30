import type { Disposable } from '@nanoforge-dev/editor-kernel';
import { GitContract } from '@nanoforge-dev/editor-protocol';
import { RpcError, type RpcRouter } from '@nanoforge-dev/editor-rpc';

import type { RequestContext } from '../../session/auth';
import type { CoreRpcDependencies } from '../core-rpc.type';

/** Implements the git contract. */
export const implementGitRpc = (
  router: RpcRouter<RequestContext>,
  deps: CoreRpcDependencies,
): Disposable => {
  const { env, projects } = deps;
  const repo = (session: RequestContext['session'], project: string) => {
    if (env.mode !== 'OFFLINE') throw new RpcError('FORBIDDEN', 'Git is for local editors');
    return projects.get(session, project).root;
  };
  const { git, share } = deps;
  /**
   * A change of the repository or a remote call: the host's only, since git runs with the host's
   * credentials. Guests of a shared editor may still read.
   */
  const nothing =
    <I extends { project: string }>(run: (root: string, input: I) => Promise<unknown>) =>
    async (input: I, { session }: RequestContext) => {
      share.requireHost(session, 'Git');
      await run(repo(session, input.project), input);
      return null;
    };
  return router.implement(GitContract, {
    methods: {
      status: ({ project }, { session }) => git.projectStatus(repo(session, project)),
      init: nothing((root) => git.init(root)),
      stage: nothing((root, { paths }) => git.stage(root, paths)),
      unstage: nothing((root, { paths }) => git.unstage(root, paths)),
      discard: nothing((root, { paths }) => git.discard(root, paths)),
      commit: nothing((root, { message, all, paths, amend }) =>
        git.commit(root, message, { all, amend, ...(paths && { paths }) }),
      ),
      fetch: nothing((root) => git.fetch(root)),
      pull: ({ project }, { session }) => {
        share.requireHost(session, 'Git');
        return git.mergePull(repo(session, project));
      },
      push: nothing((root) => git.push(root)),
      branches: ({ project }, { session }) => git.branches(repo(session, project)),
      switchBranch: nothing((root, { name }) => git.switchBranch(root, name)),
      createBranch: nothing((root, { name, from }) => git.createBranch(root, name, from)),
      deleteBranch: nothing((root, { name, force }) => git.deleteBranch(root, name, force)),
      log: ({ project, limit, skip, branch }, { session }) =>
        git.log(repo(session, project), limit, skip, branch),
      headMessage: ({ project }, { session }) => git.headMessage(repo(session, project)),
      outgoing: ({ project }, { session }) => git.outgoing(repo(session, project)),
      commitFiles: ({ project, hash }, { session }) =>
        git.commitFiles(repo(session, project), hash),
      show: ({ project, path, revision }, { session }) => {
        const root = repo(session, project);
        if (share.files(session, projects.get(session, project)).isKeptBack(path))
          throw new RpcError('FORBIDDEN', `${path} holds the settings of the host`);
        return git.show(root, path, revision);
      },
      stashes: ({ project }, { session }) => git.stashes(repo(session, project)),
      stash: nothing((root, { message }) => git.stash(root, message)),
      applyStash: nothing((root, { hash, pop }) => git.applyStash(root, hash, pop)),
      dropStash: nothing((root, { hash }) => git.dropStash(root, hash)),
    },
  });
};
