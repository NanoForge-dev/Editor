import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ObservableValue } from '@nanoforge-dev/editor-kernel';
import type { PresenceTab, PresenceUser } from '@nanoforge-dev/editor-project';

import { announcePresence, describeTab } from '../../src/lib/presence/announce-presence';

const tab = (client: number, name: string, extra: Partial<PresenceTab> = {}): PresenceTab => ({
  client,
  user: { id: `user-${name}`, name },
  color: 0,
  file: null,
  selection: null,
  entity: null,
  ...extra,
});

const user = (name: string, tabs: PresenceTab[], you = false): PresenceUser => ({
  user: { id: `user-${name}`, name },
  you,
  tabs,
});

describe('announcePresence', () => {
  let said: string[];
  let users: ObservableValue<readonly PresenceUser[]>;
  const me = user('me', [tab(1, 'me')], true);

  beforeEach(() => {
    vi.useFakeTimers();
    said = [];
    users = new ObservableValue<readonly PresenceUser[]>([me]);
  });

  afterEach(() => vi.useRealTimers());

  it('tells who is there, then who joins and leaves, once things settle', () => {
    const announcer = announcePresence(users, (text) => said.push(text));
    users.set([me, user('ada', [tab(2, 'ada')])]);
    vi.advanceTimersByTime(3000);
    expect(said).toEqual(['ada is on this project.']);

    users.set([
      me,
      user('ada', [tab(2, 'ada')]),
      user('bob', [tab(3, 'bob')]),
      user('cy', [tab(4, 'cy')]),
    ]);
    vi.advanceTimersByTime(2999);
    expect(said).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(said.at(-1)).toBe('bob and cy joined the project.');

    users.set([me, user('cy', [tab(4, 'cy')])]);
    vi.advanceTimersByTime(3000);
    expect(said.at(-1)).toBe('ada and bob left the project.');
    announcer.dispose();
  });

  it('says nothing when a user drops right after a move and comes back', () => {
    const ada = (line: number) =>
      user('ada', [
        tab(2, 'ada', {
          file: 'a.ts',
          selection: { anchor: { line, column: 1 }, head: { line, column: 1 } },
        }),
      ]);
    const announcer = announcePresence(users, (text) => said.push(text));
    users.set([me, ada(1)]);
    vi.advanceTimersByTime(3000);
    users.set([me, ada(2)]);
    vi.advanceTimersByTime(2900);
    users.set([me]);
    vi.advanceTimersByTime(200);
    users.set([me, ada(3)]);
    vi.advanceTimersByTime(3000);
    expect(said).toEqual(['ada is on this project.']);
    announcer.dispose();
  });

  it('says nothing of moves, of another tab of a user, nor of a reload', () => {
    announcePresence(users, (text) => said.push(text));
    const ada = user('ada', [tab(2, 'ada')]);
    users.set([me, ada]);
    vi.advanceTimersByTime(3000);
    said.length = 0;

    users.set([me, user('ada', [tab(2, 'ada', { file: 'main.ts' })])]);
    users.set([me, user('ada', [tab(2, 'ada'), tab(5, 'ada')])]);
    users.set([me, user('me', [tab(6, 'me')], true), ada]);
    vi.advanceTimersByTime(3000);
    /** A reload: gone, then back with a new tab before it settled. */
    users.set([me]);
    users.set([me, user('ada', [tab(7, 'ada')])]);
    vi.advanceTimersByTime(3000);
    expect(said).toEqual([]);
  });
});

describe('describeTab', () => {
  it('names the file, the line of the cursor and the entity', () => {
    expect(describeTab(tab(1, 'ada'))).toBe('no file open');
    expect(
      describeTab(
        tab(1, 'ada', {
          file: 'src/main.ts',
          selection: { anchor: { line: 3, column: 1 }, head: { line: 4, column: 2 } },
          entity: { file: 'client/main.ts', name: 'player' },
        }),
      ),
    ).toBe('src/main.ts, line 4, entity player in client/main.ts');
  });
});
