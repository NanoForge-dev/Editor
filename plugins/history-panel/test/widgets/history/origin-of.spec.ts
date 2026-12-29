import { describe, expect, it } from 'vitest';

import { originOf } from '../../../src/widgets/history/origin-of';

describe('originOf', () => {
  const local = { kind: 'user', id: 'ada' } as const;

  it('names who made a change, by its id when the name is not known', () => {
    expect(originOf(local, local)).toBeUndefined();
    expect(originOf({ kind: 'remote', id: 'bob', name: 'Bob' }, local)).toBe('by Bob');
    expect(originOf({ kind: 'remote', id: 'bob' }, local)).toBe('by bob');
    expect(originOf({ kind: 'remote', id: 'eve', name: 'You, in another tab' }, local)).toBe(
      'by You, in another tab',
    );
    expect(originOf({ kind: 'plugin', id: '@acme/hello' }, local)).toBe('@acme/hello');
  });

  it('tells the changes the user made in another tab from those of this one', () => {
    expect(originOf({ kind: 'remote', id: 'ada', name: 'Ada' }, local)).toBe('You, in another tab');
  });
});
