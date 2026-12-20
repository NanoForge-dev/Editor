import {
  type Container,
  type Disposable,
  DisposableStore,
  MutableDisposable,
} from '@nanoforge-dev/editor-kernel';
import { PresenceToken, type ProjectService } from '@nanoforge-dev/editor-project';
import type * as PresenceModule from '@nanoforge-dev/editor-project/presence-service';
import type { SessionInfo } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

export interface FollowProjectPresenceOptions {
  readonly services: Container;
  readonly projects: ProjectService;
  readonly rpc: RpcClient;
  readonly session: SessionInfo;
  /** Loads the service; Yjs comes with it, after the page's first chunk. */
  readonly load?: () => Promise<typeof PresenceModule>;
}

/**
 * Provides `PresenceToken` while a project is open: who else is on it (ADR 0008). Not in a hosted
 * editor, whose server refuses `collab.awareness` for now. Readers observe the token: it comes a
 * little after the project, once the service has loaded.
 */
export const followProjectPresence = ({
  services,
  projects,
  rpc,
  session,
  load = () => import('@nanoforge-dev/editor-project/presence-service'),
}: FollowProjectPresenceOptions): Disposable => {
  const you = session.user;
  if (session.mode !== 'OFFLINE' || !you) return { dispose: () => undefined };
  const current = new MutableDisposable<DisposableStore>();
  /** Bumped by each project change: a load that ends after another change is dropped. */
  let generation = 0;
  const unsubscribe = projects.current.subscribe((project) => {
    current.clear();
    const mine = ++generation;
    if (!project) return;
    load().then(
      ({ PresenceService }) => {
        if (mine !== generation) return;
        const scope = new DisposableStore();
        const presence = scope.add(
          new PresenceService(rpc, project.id, { id: you.id, name: you.name }),
        );
        scope.add(services.provide(PresenceToken, presence));
        current.value = scope;
      },
      /** No presence then; editing goes on. */
      () => undefined,
    );
  });
  return {
    dispose: () => {
      generation++;
      unsubscribe();
      current.dispose();
    },
  };
};
