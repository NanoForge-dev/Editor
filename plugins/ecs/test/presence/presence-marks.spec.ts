import { describe, expect, it, vi } from 'vitest';

import { ObservableValue, type PresenceChange, type PresenceTab } from '@nanoforge-dev/editor-sdk';

import { entityMarks, tellSelectedEntity } from '../../src/presence/presence-marks';
import type { EcsService } from '../../src/service/ecs-service';

vi.mock('@nanoforge-dev/editor-sdk/ui', () => ({ presenceColor: (index: number) => `#c${index}` }));

const tab = (client: number, name: string, entity: PresenceTab['entity']): PresenceTab => ({
  client,
  user: { id: `user-${name}`, name },
  color: client,
  file: null,
  selection: null,
  entity,
});

describe('entity presence', () => {
  it('marks an entity with each other tab that edits it in the same file', () => {
    const player = { file: 'client/main.ts', name: 'player' };
    const users = [
      {
        user: { id: 'user-me', name: 'me' },
        you: true,
        tabs: [tab(1, 'me', player), tab(2, 'me', player)],
      },
      {
        user: { id: 'user-ada', name: 'ada' },
        you: false,
        tabs: [tab(3, 'ada', player), tab(4, 'ada', { file: 'client/scene.ts', name: 'player' })],
      },
    ];
    const marks = new Map(JSON.parse(entityMarks(users, 1, 'client/main.ts')));
    expect(marks.get('player')).toEqual([
      { text: 'Y', color: '#c2', label: 'edited in another of your tabs' },
      { text: 'A', color: '#c3', label: 'edited by ada' },
    ]);
    expect(marks.has('ball')).toBe(false);
    expect(entityMarks(users, 1, 'client/other.ts')).toBe('[]');
  });

  it('tells the selected entity and its file, and nothing once stopped', () => {
    const location = new ObservableValue<{ path: string } | undefined>({ path: 'client/main.ts' });
    const selection = new ObservableValue<string | undefined>(undefined);
    const told: PresenceChange[] = [];
    const stop = tellSelectedEntity(
      { location, selection } as unknown as EcsService,
      { update: (change: PresenceChange) => told.push(change) } as never,
    );
    selection.set('player');
    location.set({ path: 'client/scene.ts' });
    stop();
    expect(told).toEqual([
      { entity: null },
      { entity: null },
      { entity: { file: 'client/main.ts', name: 'player' } },
      { entity: { file: 'client/scene.ts', name: 'player' } },
      { entity: null },
    ]);
  });
});
