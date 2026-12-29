import { describe, expect, it } from 'vitest';

import { type TextEdit, applyTextEdits } from '@nanoforge-dev/editor-history';

import { rebaseEdits } from '../../src/document/rebase-edits';

const TEXT = 'one\ntwo\nthree\n';
const TWO: TextEdit = { start: 4, end: 7, text: 'TWO' };
const DROP_TWO: TextEdit = { start: 4, end: 8, text: '' };
const ADD_AFTER_ONE: TextEdit = { start: 4, end: 4, text: 'new\n' };

/** The text once the edits are applied on `now`, or undefined when they no longer apply. */
const rebased = (edits: readonly TextEdit[], before: string, now: string) => {
  const moved = rebaseEdits(edits, before, now);
  return moved && applyTextEdits(now, moved).text;
};

describe('rebaseEdits', () => {
  it.each([
    ['a line added above', [TWO], 'zero\none\ntwo\nthree\n', 'zero\none\nTWO\nthree\n'],
    ['a line added just above', [TWO], 'one\nx\ntwo\nthree\n', 'one\nx\nTWO\nthree\n'],
    ['a line added just below', [TWO], 'one\ntwo\nx\nthree\n', 'one\nTWO\nx\nthree\n'],
    ['the lines around rewritten', [TWO], '1\ntwo\n3', '1\nTWO\n3'],
    ['the line below removed', [DROP_TWO], 'one\ntwo\n', 'one\n'],
    ['the lines below removed, and the last line break', [DROP_TWO], 'one\ntwo', 'one'],
    ['text typed at the end', [TWO], `${TEXT}x`, 'one\nTWO\nthree\nx'],
  ])('moves edits: %s', (_, edits, now, expected) => {
    expect(rebased(edits, TEXT, now)).toBe(expected);
  });

  it.each([
    ['the line itself changed', [TWO], 'one\ntwo!\nthree\n'],
    ['text typed at the start of the line', [TWO], 'one\nxtwo\nthree\n'],
    ['the line removed', [TWO], 'one\nthree\n'],
    ['the line joined with the one above', [TWO], 'onetwo\nthree\n'],
    ['another line added at the same place', [ADD_AFTER_ONE], 'one\nother\ntwo\nthree\n'],
    ['the line above an insert rewritten', [ADD_AFTER_ONE], '1\ntwo\nthree\n'],
    [
      'text typed at the start of the line below an insert',
      [ADD_AFTER_ONE],
      'one\n// two\nthree\n',
    ],
    [
      'the insert already made, and the line below changed',
      [ADD_AFTER_ONE],
      'one\nnew\ntwo!\nthree\n',
    ],
    ['one edit of several', [{ start: 0, end: 3, text: 'ONE' }, TWO], 'one\ntwo!\nthree\n'],
  ])('refuses when %s', (_, edits, now) => {
    expect(rebased(edits, TEXT, now)).toBeUndefined();
  });

  it('reads the first line of a text that starts with a blank one', () => {
    const edit = { start: 0, end: 0, text: 'mine' };
    expect(rebased([edit], '\ntwo\n', 'theirs\ntwo\n')).toBeUndefined();
    expect(rebased([edit], '\ntwo\n', '\nx\ntwo\n')).toBe('mine\nx\ntwo\n');
  });

  it('refuses a change already made by other means, wherever the diff puts it', () => {
    const second = 'spawn({\n  b,\n});\n';
    const both = `spawn({\n  a,\n});\n${second}`;
    const first = both.length - second.length;
    /** The diff sees `  a,\n});\nspawn({\n` added after the first line, not a block before it. */
    expect(
      rebased([{ start: 0, end: 0, text: both.slice(0, first) }], second, both),
    ).toBeUndefined();
    expect(rebased([{ start: 0, end: first, text: '' }], both, second)).toBeUndefined();
    expect(rebased([{ start: 0, end: 2, text: '' }], 'x\nx\n', 'x\n')).toBeUndefined();
  });

  it('refuses to put back lines that are back already, and edited since', () => {
    const block = (name: string, hp: number) => `spawn({\n  name: '${name}',\n  hp: ${hp},\n});\n`;
    const edit = { start: 0, end: 0, text: block('a', 1) };
    const before = block('b', 2);
    expect(rebased([edit], before, block('a', 1) + block('b', 3))).toBeUndefined();
    expect(rebased([edit], before, block('a', 5) + before.replace("  name: 'b',\n", ''))).toBe(
      undefined,
    );
    expect(rebased([edit], before, `${before}// end\n`)).toBe(`${block('a', 1)}${before}// end\n`);
  });

  it.each([
    ['a line added after the end of another', { start: 7, end: 7, text: '\nnew' }],
    ['a line added before the text of another', { start: 4, end: 4, text: 'new\n' }],
    ['text added before a node, on lines of its own', { start: 6, end: 6, text: 'new,\n  ' }],
    ['a line replaced by two', { start: 4, end: 7, text: 'new\nlines' }],
    ['a line removed from the line break above it', { start: 3, end: 7, text: '' }],
  ])('refuses what is made already: %s', (_, edit) => {
    for (const before of [TEXT, `${TEXT}four\n`]) {
      const made = applyTextEdits(before, [edit]).text;
      expect(rebased([edit], before, made)).toBeUndefined();
      expect(rebased([edit], before, `// top\n${made}// end\n`)).toBeUndefined();
      expect(rebased([edit], before, `// top\n${before}`)).toBe(`// top\n${made}`);
    }
  });

  it('leaves the line above an added line out of the edit', () => {
    const before = 'pos(a, 1);\ndraw(a);\nend();\n';
    const add = { start: 10, end: 10, text: '\nvel(a, 1);' };
    const { text: added, inverse } = applyTextEdits(before, [add]);
    expect(rebased(inverse, added, added.replace('pos(a, 1)', 'pos(a, 5)'))).toBe(
      'pos(a, 5);\ndraw(a);\nend();\n',
    );
    /** Put back by the code editor's own undo, then edited. */
    expect(rebased([add], before, added.replace('vel(a, 1)', 'vel(a, 9)'))).toBeUndefined();
  });

  it.each([
    ['in the order of the text', (edits: TextEdit[]) => edits],
    ['in any order', (edits: TextEdit[]) => edits.toReversed()],
  ])('moves edits that share a line, given %s', (_, order) => {
    const edits = order([
      { start: 0, end: 3, text: 'ONE' },
      { start: 3, end: 3, text: '\nnew' },
      { start: 4, end: 7, text: 'TWO' },
    ]);
    expect(rebased(edits, TEXT, `zero\n${TEXT}`)).toBe('zero\nONE\nnew\nTWO\nthree\n');
  });

  it.each([
    [
      'two lines added, one before the indented text of the other place',
      '\n  two\nthree\n',
      [
        { start: 3, end: 3, text: '\nnew' },
        { start: 6, end: 6, text: 'mine\n  ' },
      ],
      'one\nnew\n  mine\n  two\nthree\n',
    ],
    [
      'a line added before a removed one',
      '\ntwo\nthree\n',
      [
        { start: 3, end: 3, text: '\nnew' },
        { start: 4, end: 8, text: '' },
      ],
      'one\nnew\nthree\n',
    ],
    [
      'a line added after a removed one, with one kept between',
      '\ntwo\nthree\n',
      [
        { start: 0, end: 4, text: '' },
        { start: 7, end: 7, text: '\nnew' },
      ],
      'two\nnew\nthree\n',
    ],
  ])('gives edits a place each: %s', (_, rest, edits, made) => {
    const before = `one${rest}`;
    for (const given of [edits, edits.toReversed()]) {
      const moved = rebaseEdits(given, before, `// top\n${before}`)!;
      expect(applyTextEdits(`// top\n${before}`, moved).text).toBe(`// top\n${made}`);
      expect(new Set(moved.map(({ start }) => start)).size).toBe(moved.length);
    }
  });

  it('refuses lines that are back already, and edited since, wherever they were added', () => {
    const last = { start: 3, end: 3, text: '\nnew' };
    expect(rebased([last], 'one', 'one\nnew!')).toBeUndefined();
    expect(rebased([last], 'one', 'zero\none')).toBe('zero\none\nnew');
    expect(rebased([{ start: 5, end: 5, text: '\n}' }], 'f() {', 'f() {\n}')).toBeUndefined();
    const two = [last, { start: 3, end: 3, text: '\nmore' }];
    expect(rebased(two, TEXT, 'one\nnew!\nmore!\ntwo\nthree\n')).toBeUndefined();
    expect(rebased(two, TEXT, `zero\n${TEXT}`)).toBe('zero\none\nnew\nmore\ntwo\nthree\n');
  });

  it.each([
    [
      'a line added above',
      TEXT,
      [
        { start: 3, end: 3, text: '\nnew' },
        { start: 4, end: 8, text: '' },
      ],
      'one\ntwo',
      'one\nnew',
    ],
    [
      'a line added above, the removed one being blank',
      'one\n\nlast',
      [
        { start: 3, end: 3, text: '\nnew' },
        { start: 4, end: 5, text: '' },
      ],
      'one\n',
      'one\nnew',
    ],
    [
      'other lines removed, those between them being gone',
      'one\ntwo\nthree\nfour\nfive\n',
      [
        { start: 4, end: 8, text: '' },
        { start: 14, end: 19, text: '' },
      ],
      'one\ntwo\nfour',
      'one',
    ],
    [
      'two lines changed in a row above',
      'one\ntwo\nthree\nfour\n',
      [
        { start: 0, end: 3, text: 'ONE' },
        { start: 4, end: 7, text: 'TWO' },
        { start: 8, end: 14, text: '' },
      ],
      'one\ntwo\nthree',
      'ONE\nTWO',
    ],
  ])('removes what became the last line, with %s', (_, before, edits, now, expected) => {
    expect(rebased(edits, before, now)).toBe(expected);
    expect(rebased(edits.toReversed(), before, now)).toBe(expected);
  });

  it('refuses to choose between repeated blocks', () => {
    const block = (value: number) => `e({\n  ${value},\n});\n`;
    const before = block(1).repeat(3);
    const start = before.indexOf('1', before.indexOf('1') + 1);
    const edit = { start, end: start + 1, text: '2' };
    expect(rebased([edit], before, block(1).repeat(2))).toBeUndefined();
    expect(rebased([edit], before, `// top\n${before}`)).toBe(
      `// top\n${block(1)}${block(2)}${block(1)}`,
    );
  });

  it('gives the same text whichever of two far apart changes comes first', () => {
    let seed = 11;
    const random = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max;
    for (let round = 0; round < 500; round++) {
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
      const at = random(5);
      const other = 7 + random(5);
      const set = (index: number, value: string) => (all: string[]) =>
        all.map((line, i) => (i === index ? value : line)).join('\n');
      const before = lines.join('\n');
      const start = lines.slice(0, at).join('\n').length + (at ? 1 : 0);
      const edit = { start, end: start + lines[at]!.length, text: 'mine' };
      const theirs = ['theirs', 'two\nlines', ''][random(3)]!;
      const now = set(other, theirs)(lines);
      expect(rebased([edit], before, now)).toBe(
        set(other, theirs)(set(at, 'mine')(lines).split('\n')),
      );
    }
  });
});
