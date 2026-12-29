import { expect, it } from 'vitest';
import * as Y from 'yjs';

import { OPERATION, SharedUndo } from '../../src/collab/shared-undo';

it('frees the text of operations that overwrote each other, dropped oldest first', () => {
  const doc = new Y.Doc();
  const text = doc.getText('text');
  const undo = new SharedUndo(doc, text);
  const size = () => Y.encodeStateAsUpdate(doc).length;
  const rewrite = (letter: string) =>
    undo.capture(() =>
      doc.transact(() => {
        text.delete(0, text.length);
        text.insert(0, letter.repeat(10_000));
      }, OPERATION),
    )!;
  const held = [...'abcdefghij'].map(rewrite);
  expect(size()).toBeGreaterThan(90_000);

  for (const change of held.slice(0, 5)) undo.drop(change);
  expect(size()).toBeLessThan(65_000);
  undo.revert(held[9]!);
  expect(text.toString()).toBe('i'.repeat(10_000));
  for (const change of held.slice(5, 9)) undo.drop(change);
  expect(size()).toBeLessThan(35_000);
});
