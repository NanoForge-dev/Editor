import {
  type Container,
  type Disposable,
  DisposableStore,
  MutableDisposable,
  type Observable,
  ObservableValue,
} from '@nanoforge-dev/editor-kernel';
import {
  type Presence,
  type PresenceChange,
  type PresenceTab,
  PresenceToken,
  type PresenceUser,
  type ProjectService,
} from '@nanoforge-dev/editor-project';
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
 * The presence plugins hold, for the whole page: it follows the open project's service once that
 * has loaded, and keeps what this tab told meanwhile.
 */
class ProjectPresence implements Presence {
  private readonly _tabs = new ObservableValue<readonly PresenceTab[]>([]);
  private readonly _users = new ObservableValue<readonly PresenceUser[]>([]);
  private readonly _client = new ObservableValue(0);
  private readonly _following = new MutableDisposable();
  private _service: Presence | undefined;
  private _told: PresenceChange = {};

  get tabs(): Observable<readonly PresenceTab[]> {
    return this._tabs.readonly();
  }

  get users(): Observable<readonly PresenceUser[]> {
    return this._users.readonly();
  }

  get client(): Observable<number> {
    return this._client.readonly();
  }

  update(change: PresenceChange): void {
    this._told = { ...this._told, ...change };
    this._service?.update(change);
  }

  /** Follows a project's service; none between projects, which forgets what was told. */
  follow(service: Presence | undefined): void {
    this._service = service;
    if (!service) {
      this._following.clear();
      this._told = {};
      this._tabs.set([]);
      this._users.set([]);
      this._client.set(0);
      return;
    }
    service.update(this._told);
    const unsubscribers = [
      service.tabs.subscribe((tabs) => this._tabs.set(tabs)),
      service.users.subscribe((users) => this._users.set(users)),
      service.client.subscribe((client) => this._client.set(client)),
    ];
    this._following.value = { dispose: () => unsubscribers.forEach((stop) => stop()) };
  }

  dispose(): void {
    this._following.dispose();
  }
}

/**
 * Provides `PresenceToken`: who else is on the open project (ADR 0008). Not in a hosted editor,
 * whose server refuses `collab.awareness` for now.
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
  const store = new DisposableStore();
  const presence = store.add(new ProjectPresence());
  store.add(services.provide(PresenceToken, presence));
  const current = store.add(new MutableDisposable());
  /** Bumped by each project change: a load that ends after another change is dropped. */
  let generation = 0;
  const unsubscribe = projects.current.subscribe((project) => {
    presence.follow(undefined);
    current.clear();
    const mine = ++generation;
    if (!project) return;
    load().then(
      ({ PresenceService }) => {
        if (mine !== generation) return;
        const service = new PresenceService(rpc, project.id, { id: you.id, name: you.name });
        current.value = service;
        presence.follow(service);
      },
      /** No presence then; editing goes on. */
      () => undefined,
    );
  });
  store.add({
    dispose: () => {
      generation++;
      unsubscribe();
    },
  });
  return store;
};
