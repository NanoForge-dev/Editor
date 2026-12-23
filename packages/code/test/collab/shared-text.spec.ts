import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { applyTextEdits } from '@nanoforge-dev/editor-history';

import { editsOfDelta, offsetAfter, textSha1 } from '../../src/collab/shared-text';

/** The edits a change of a Yjs text is told as, checked against the text it made. */
const told = (before: string, change: (text: Y.Text) => void) => {
  const doc = new Y.Doc();
  const text = doc.getText('t');
  text.insert(0, before);
  let edits: ReturnType<typeof editsOfDelta> = [];
  text.observe((event) => (edits = editsOfDelta(event.delta)));
  doc.transact(() => change(text));
  expect(applyTextEdits(before, edits).text).toBe(text.toString());
  return edits;
};

describe('editsOfDelta', () => {
  it('turns a replace into one edit', () => {
    expect(
      told('one two', (text) => {
        text.delete(4, 3);
        text.insert(4, 'TWO');
      }),
    ).toEqual([{ start: 4, end: 7, text: 'TWO' }]);
  });

  it('keeps separate edits apart, in the coordinates of the text before', () => {
    expect(
      told('abcdef', (text) => {
        text.insert(6, '!');
        text.delete(2, 1);
        text.insert(0, '>');
      }),
    ).toEqual([
      { start: 0, end: 0, text: '>' },
      { start: 2, end: 3, text: '' },
      { start: 6, end: 6, text: '!' },
    ]);
  });
});

describe('offsetAfter', () => {
  const edits = [{ start: 4, end: 4, text: 'XX' }];

  it('moves an offset after an insert before it, not one at the insert', () => {
    expect(offsetAfter(2, edits)).toBe(2);
    expect(offsetAfter(4, edits)).toBe(4);
    expect(offsetAfter(6, edits)).toBe(8);
  });

  it('puts an offset inside a deleted range at its start', () => {
    expect(offsetAfter(5, [{ start: 3, end: 7, text: 'a' }])).toBe(3);
    expect(offsetAfter(9, [{ start: 3, end: 7, text: 'a' }])).toBe(6);
  });
});

describe('textSha1', () => {
  it('hashes the UTF-8 bytes, as sha1sum and the server do', async () => {
    expect(await textSha1('é\n')).toBe('6ee66ed9126aa6d0e594acd7c5a70bf6d0b06b78');
  });
});
