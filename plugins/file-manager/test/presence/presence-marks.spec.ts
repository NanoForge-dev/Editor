import { describe, expect, it, vi } from 'vitest';

import type { PresenceTab } from '@nanoforge-dev/editor-sdk';

import { presenceMarks } from '../../src/presence/presence-marks';

vi.mock('@nanoforge-dev/editor-sdk/ui', () => ({ presenceColor: (index: number) => `#c${index}` }));

const tab = (client: number, name: string, file: string | null): PresenceTab => ({
  client,
  user: { id: `user-${name}`, name },
  color: client,
  file,
  selection: null,
  entity: null,
});

describe('presenceMarks', () => {
  it('marks a file with each other tab that has it open, this one left out', () => {
    const users = [
      {
        user: { id: 'user-me', name: 'me' },
        you: true,
        tabs: [tab(1, 'me', 'a.ts'), tab(2, 'me', 'a.ts')],
      },
      {
        user: { id: 'user-ada', name: 'ada' },
        you: false,
        tabs: [tab(3, 'ada', 'a.ts'), tab(4, 'ada', 'b.ts')],
      },
    ];
    const marks = new Map(JSON.parse(presenceMarks(users, 1)));
    expect(marks.get('a.ts')).toEqual([
      { text: 'Y', color: '#c2', label: 'open in another of your tabs' },
      { text: 'A', color: '#c3', label: 'open by ada' },
    ]);
    expect(marks.get('b.ts')).toHaveLength(1);
    expect(marks.has('c.ts')).toBe(false);
  });

  it('gives the same key when only a cursor moves', () => {
    const at = (line: number) => [
      {
        user: { id: 'user-ada', name: 'ada' },
        you: false,
        tabs: [
          {
            ...tab(3, 'ada', 'a.ts'),
            selection: { anchor: { line, column: 1 }, head: { line, column: 1 } },
          },
        ],
      },
    ];
    expect(presenceMarks(at(4), 1)).toBe(presenceMarks(at(9), 1));
  });
});
