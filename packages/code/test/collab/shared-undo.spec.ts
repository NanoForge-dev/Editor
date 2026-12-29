import { expect, it } from 'vitest';
import * as Y from 'yjs';

import { OPERATION, SharedUndo, TYPING } from '../../src/collab/shared-undo';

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

/** Two tabs on the same text, and what each does to it. */
const tabs = (start: string) => {
  const make = (doc: Y.Doc) => {
    const text = doc.getText('text');
    const undo = new SharedUndo(doc, text);
    const replace = (from: string, to: string, origin: symbol) => {
      const at = text.toString().indexOf(from);
      doc.transact(() => {
        text.delete(at, from.length);
        text.insert(at, to);
      }, origin);
    };
    return {
      doc,
      undo,
      text: () => text.toString(),
      type: (from: string, to: string) => {
        undo.breakTyping();
        replace(from, to, TYPING);
      },
      operate: (...edits: [string, string][]) =>
        undo.capture(() =>
          doc.transact(
            () => edits.forEach(([from, to]) => replace(from, to, OPERATION)),
            OPERATION,
          ),
        )!,
    };
  };
  const own = make(new Y.Doc());
  own.doc.getText('text').insert(0, start);
  const other = make(new Y.Doc());
  const sync = () => {
    Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(own.doc));
    Y.applyUpdate(own.doc, Y.encodeStateAsUpdate(other.doc));
  };
  sync();
  return { own, other, sync };
};

it('reverts all the pieces of a text brought back by an undo', () => {
  const { own, other, sync } = tabs('a();');
  const change = own.operate(['a();', 'add(one, two);']);
  own.type('add(one, two);', 'x');
  own.undo.undo();
  sync();
  other.type(' two', ' three, two');
  sync();
  expect(own.undo.overwritten(change)).toBe(false);
  own.undo.revert(change);
  expect(own.text()).toBe('a(); three, two');
});

it('knows a text brought back by an undo is typed over again', () => {
  const { own } = tabs('x: 100');
  const change = own.operate(['100', '200']);
  own.type('200', '300');
  expect(own.undo.overwritten(change)).toBe(true);
  own.undo.undo();
  expect(own.undo.overwritten(change)).toBe(false);
  own.type('00', '50');
  expect(own.undo.overwritten(change)).toBe(true);
});

it('undoes a typing whose text came back in pieces', () => {
  const { own, other, sync } = tabs('-');
  own.type('-', 'one two');
  own.type('one two', '+');
  own.undo.undo();
  sync();
  other.type(' ', ' and ');
  sync();
  own.undo.undo();
  expect(own.text()).not.toMatch(/one|two/);
});

it('brings back what an operation removed when others deleted what it left', () => {
  const { own, other, sync } = tabs('head\nbody\ntail\n');
  const change = own.operate(['body', 'gone']);
  sync();
  other.type('gone', '');
  sync();
  own.undo.revert(change);
  expect(own.text()).toBe('head\nbody\ntail\n');
});

it('leaves only the places others replaced as they are', () => {
  const { own, other, sync } = tabs('old(); keep(); old();');
  const change = own.operate(['old', 'new'], ['old', 'new']);
  sync();
  other.type('new', 'their');
  sync();
  own.undo.revert(change);
  expect(own.text()).toBe('their(); keep(); old();');
});

it('keeps a change it could not revert, for when nothing stands in its place', () => {
  const { own, other, sync } = tabs('x: 100');
  const change = own.operate(['100', '200']);
  sync();
  other.type('200', '300');
  sync();
  expect(own.undo.revert(change)).toBeUndefined();
  expect(own.text()).toBe('x: 300');
  other.type('300', '');
  sync();
  expect(own.undo.revert(change)).toBeDefined();
  expect(own.text()).toBe('x: 100');
});

it('does not bring back, by the undo of typing, what an operation replaced', () => {
  const { own } = tabs('a: 1, x: 200');
  own.type('1', '2');
  own.type('200', '300');
  const change = own.operate(['300', '400']);
  own.undo.undo();
  expect(own.text()).toBe('a: 1, x: 400');
  own.undo.redo();
  own.undo.revert(change);
  expect(own.text()).toBe('a: 2, x: 300');
});
