import { describe, expect, it } from 'vitest';

import { Container, ObservableValue } from '@nanoforge-dev/editor-kernel';
import {
  type PresenceChange,
  PresenceToken,
  type PresenceUser,
  type ProjectService,
} from '@nanoforge-dev/editor-project';
import type * as PresenceModule from '@nanoforge-dev/editor-project/presence-service';
import type { SessionInfo } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { followProjectPresence } from '../../src/lib/presence/follow-project-presence';

/** A project's service: what it was told, and whether it was disposed. */
class FakePresence {
  static created: FakePresence[] = [];
  readonly told: PresenceChange[] = [];
  readonly tabs = new ObservableValue([]);
  readonly users = new ObservableValue<readonly PresenceUser[]>([]);
  readonly client = new ObservableValue(7);
  disposed = false;
  constructor(
    _rpc: unknown,
    readonly project: string,
  ) {
    FakePresence.created.push(this);
  }
  update(change: PresenceChange) {
    this.told.push(change);
  }
  dispose() {
    this.disposed = true;
  }
}

const setup = (mode: 'OFFLINE' | 'ONLINE') => {
  FakePresence.created = [];
  const services = new Container('test');
  const current = new ObservableValue<{ id: string } | undefined>(undefined);
  const loads: ((module: typeof PresenceModule) => void)[] = [];
  followProjectPresence({
    services,
    projects: { current } as unknown as ProjectService,
    rpc: {} as RpcClient,
    session: { mode, user: { id: 'local', name: 'me' } } as SessionInfo,
    load: () => new Promise((resolve) => loads.push(resolve)),
  });
  const load = async () => {
    loads.shift()!({ PresenceService: FakePresence } as unknown as typeof PresenceModule);
    await Promise.resolve();
  };
  return { services, current, loads, load };
};

describe('followProjectPresence', () => {
  it('follows the open project once its service loaded, with what the tab told meanwhile', async () => {
    const { services, current, load } = setup('OFFLINE');
    const presence = services.get(PresenceToken);
    current.set({ id: 'pong' });
    presence.update({ file: 'main.ts' });
    await load();
    const [service] = FakePresence.created;
    expect(service!.project).toBe('pong');
    expect(service!.told).toEqual([{ file: 'main.ts' }]);
    expect(presence.client.get()).toBe(7);
    const ada = { user: { id: 'user-ada', name: 'ada' }, you: false, tabs: [] };
    service!.users.set([ada]);
    expect(presence.users.get()).toEqual([ada]);

    current.set(undefined);
    expect(service!.disposed).toBe(true);
    expect(presence.users.get()).toEqual([]);
  });

  it('drops a load that ends after the project changed', async () => {
    const { current, load } = setup('OFFLINE');
    current.set({ id: 'pong' });
    current.set({ id: 'other' });
    await load();
    expect(FakePresence.created).toEqual([]);
    await load();
    expect(FakePresence.created.map(({ project }) => project)).toEqual(['other']);
  });

  it('does nothing in a hosted editor, whose server has no presence yet', () => {
    const { services, current, loads } = setup('ONLINE');
    current.set({ id: 'pong' });
    expect(services.tryGet(PresenceToken)).toBeUndefined();
    expect(loads).toEqual([]);
  });
});
