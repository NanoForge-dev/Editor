import { describe, expect, it, vi } from 'vitest';

import { type TextHunk, textHunks } from '../../src/collab/text-hunks';

const apply = (text: string, hunks: TextHunk[]) =>
  [...hunks]
    .reverse()
    .reduce(
      (current, { index, remove, insert }) =>
        current.slice(0, index) + insert + current.slice(index + remove),
      text,
    );

describe('textHunks', () => {
  it('gives one small hunk per changed place', () => {
    expect(textHunks('one\ntwo\nthree\nfour\n', 'ONE\ntwo\nthree\nfourth\n')).toEqual([
      { index: 0, remove: 3, insert: 'ONE' },
      { index: 18, remove: 0, insert: 'th' },
    ]);
    expect(textHunks('same', 'same')).toEqual([]);
  });

  it('never cuts a surrogate pair', () => {
    /** 😀 and 😁 share their first half; 😀 and 🨀 their second. */
    for (const [before, after] of [
      ['a😀b', 'a😁b'],
      ['a😀b', 'a🨀b'],
    ] as const) {
      const hunks = textHunks(before, after);
      expect(apply(before, hunks)).toBe(after);
      for (const { insert } of hunks) expect(insert.isWellFormed()).toBe(true);
    }
  });

  it('turns any text into any other', () => {
    let seed = 7;
    const random = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max;
    const text = () =>
      Array.from({ length: random(12) }, () => ['a', 'b', 'ab', '', '😀'][random(5)]).join('\n') +
      (random(2) ? '\n' : '');
    for (let i = 0; i < 2000; i++) {
      const before = text();
      const after = text();
      expect(apply(before, textHunks(before, after))).toBe(after);
    }
  });

  it('makes one table at most, and none for lines only added or removed', () => {
    const tables: number[] = [];
    class Counted extends Uint32Array {
      constructor(length: number) {
        super(length);
        tables.push(length);
      }
    }
    vi.stubGlobal('Uint32Array', Counted);
    const blank = '\n'.repeat(1_000_000);
    textHunks(blank, '\n');
    textHunks('\n', blank);
    expect(tables).toEqual([]);
    textHunks('a\nb\nc\n', 'x\nb\ny\n');
    expect(tables).toEqual([16]);
    vi.unstubAllGlobals();
  });

  it('replaces the whole changed part when there is too much to compare', () => {
    const lines = (prefix: string) =>
      Array.from({ length: 2100 }, (_, i) => `${prefix}${i}\n`).join('');
    const before = `first\n${lines('a')}last\n`;
    const after = `first\n${lines('b')}last\n`;
    const hunks = textHunks(before, after);
    expect(hunks).toHaveLength(1);
    expect(apply(before, hunks)).toBe(after);
  });
});
