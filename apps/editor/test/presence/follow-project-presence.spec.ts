import { describe, expect, it } from 'vitest';

import { Container, ObservableValue } from '@nanoforge-dev/editor-kernel';
import { PresenceToken, type ProjectService } from '@nanoforge-dev/editor-project';
import type * as PresenceModule from '@nanoforge-dev/editor-project/presence-service';
import type { SessionInfo } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { followProjectPresence } from '../../src/lib/presence/follow-project-presence';

/** A service that records the project it follows and whether it was disposed. */
class FakePresence {
  disposed = false;
  constructor(
    _rpc: unknown,
    readonly project: string,
  ) {}
  dispose() {
    this.disposed = true;
  }
}

const setup = (mode: 'OFFLINE' | 'ONLINE') => {
  const services = new Container('test');
  const current = new ObservableValue<{ id: string } | undefined>(undefined);
  const loads: ((module: typeof PresenceModule) => void)[] = [];
  const follower = followProjectPresence({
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
  return { services, current, loads, load, follower };
};

describe('followProjectPresence', () => {
  it('provides presence for the open project once loaded, and drops it when it closes', async () => {
    const { services, current, load } = setup('OFFLINE');
    current.set({ id: 'pong' });
    expect(services.tryGet(PresenceToken)).toBeUndefined();
    await load();
    const presence = services.tryGet(PresenceToken) as unknown as FakePresence;
    expect(presence.project).toBe('pong');
    current.set(undefined);
    expect(services.tryGet(PresenceToken)).toBeUndefined();
    expect(presence.disposed).toBe(true);
  });

  it('drops a load that ends after the project changed', async () => {
    const { services, current, load } = setup('OFFLINE');
    current.set({ id: 'pong' });
    current.set({ id: 'other' });
    await load();
    expect(services.tryGet(PresenceToken)).toBeUndefined();
    await load();
    expect((services.tryGet(PresenceToken) as unknown as FakePresence).project).toBe('other');
  });

  it('does nothing in a hosted editor, whose server has no presence yet', () => {
    const { current, loads } = setup('ONLINE');
    current.set({ id: 'pong' });
    expect(loads).toEqual([]);
  });
});
