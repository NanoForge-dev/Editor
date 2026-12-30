import { vi } from 'vitest';

import {
  type CommandOrigin,
  Emitter,
  ObservableValue,
  type SharedLease,
  type SharedTextChange,
  type TextEdit,
} from '@nanoforge-dev/editor-sdk';

/** A position of the fake model: one line, columns from 1. */
interface Position {
  readonly lineNumber: number;
  readonly column: number;
}

const at = (offset: number): Position => ({ lineNumber: 1, column: offset + 1 });
const offsetOf = (position: Position) => position.column - 1;

const range = (start: Position, end: Position) => ({
  start: offsetOf(start),
  end: offsetOf(end),
  getStartPosition: () => start,
  getEndPosition: () => end,
});

/** Applies edits of a text, given in its coordinates, like Monaco's edit operations. */
const apply = (text: string, edits: readonly TextEdit[]) => {
  let result = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start))
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
};

type ChangeListener = (event: {
  changes: { rangeOffset: number; rangeLength: number; text: string }[];
}) => void;

/** A Monaco text model that edits by offsets (positions are columns of one line). */
export const textModel = (initial: string) => {
  let text = initial;
  let eol = initial.includes('\r\n') ? '\r\n' : '\n';
  let version = 1;
  /** Monaco's own undo stack: whatever changed the model. */
  const undone: { text: string; version: number }[] = [];
  const listeners = new Set<ChangeListener>();
  const edit = (edits: readonly TextEdit[]) => {
    const before = text;
    undone.push({ text, version });
    text = apply(before, edits);
    version = undone.length + 1;
    const changes = [...edits]
      .sort((a, b) => b.start - a.start)
      .map((change) => ({
        rangeOffset: change.start,
        rangeLength: change.end - change.start,
        text: change.text,
      }));
    for (const listener of listeners) listener({ changes });
    return before;
  };
  return {
    getValue: () => text,
    getEOL: () => eol,
    /** As Monaco: every line break takes the new line ending (0 is LF, 1 CRLF). */
    setEOL: (sequence: number) => {
      eol = sequence === 1 ? '\r\n' : '\n';
      text = text.replace(/\r\n|\r|\n/g, eol);
      for (const listener of listeners) listener({ changes: [] });
    },
    getValueLength: () => text.length,
    getAlternativeVersionId: () => version,
    canUndo: () => undone.length > 0,
    canRedo: () => false,
    undo: () => {
      const last = undone.pop();
      if (last) ({ text, version } = last);
    },
    redo: () => undefined,
    getPositionAt: at,
    getOffsetAt: offsetOf,
    onDidChangeContent: (listener: ChangeListener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    pushStackElement: () => undefined,
    pushEditOperations: (
      _selections: unknown,
      operations: { range: { start: number; end: number }; text: string }[],
      inverse: (operations: unknown[]) => null,
    ) => {
      const edits = operations.map(({ range: { start, end }, text }) => ({ start, end, text }));
      const before = edit(edits);
      let delta = 0;
      inverse(
        [...edits]
          .sort((a, b) => a.start - b.start)
          .map((change) => {
            const start = change.start + delta;
            delta += change.text.length - (change.end - change.start);
            return {
              range: range(at(start), at(start + change.text.length)),
              text: before.slice(change.start, change.end),
            };
          }),
      );
      return null;
    },
    setValue: (value: string) => edit([{ start: 0, end: text.length, text: value }]),
    dispose: vi.fn(),
    /** A user typing at an offset. */
    type: (offset: number, more: string) => edit([{ start: offset, end: offset, text: more }]),
  };
};
export type TextModel = ReturnType<typeof textModel>;

/** An editor showing a model, with one cursor. */
export const fakeEditor = (model: TextModel, cursor: number) => {
  let selection = { anchor: cursor, active: cursor };
  return {
    getModel: () => model,
    hasTextFocus: () => true,
    setPosition: (position: Position) => {
      selection = { anchor: offsetOf(position), active: offsetOf(position) };
    },
    revealPositionInCenterIfOutsideViewport: () => undefined,
    getSelections: () => [
      { getSelectionStart: () => at(selection.anchor), getPosition: () => at(selection.active) },
    ],
    setSelections: (selections: { from: Position; to: Position }[]) => {
      const [first] = selections;
      if (first) selection = { anchor: offsetOf(first.from), active: offsetOf(first.to) };
    },
    get cursor() {
      return selection.active;
    },
  };
};

/** Monaco, for a document bound to a shared doc: one model, the editors showing it. */
export const fakeMonaco = (model: TextModel) => {
  const editors: ReturnType<typeof fakeEditor>[] = [];
  return {
    editors,
    Range: { fromPositions: range },
    Selection: class {
      readonly from: Position;
      readonly to: Position;
      constructor(line: number, column: number, toLine: number, toColumn: number) {
        this.from = { lineNumber: line, column };
        this.to = { lineNumber: toLine, column: toColumn };
      }
    },
    editor: {
      getModel: () => undefined,
      createModel: () => model,
      getEditors: () => editors,
      EndOfLineSequence: { LF: 0, CRLF: 1 },
    },
  };
};

/** A shared doc of a test: its text, what this side sent, and remote edits to play. */
export const fakeShared = (
  initial: string,
  join = { hash: 'h0', dirty: false },
  generation = 'g1',
) => {
  let text = initial;
  /** What a copy of the doc holds: the edits made here, each merged once. */
  const own = new Map<string, readonly TextEdit[]>();
  const onDidChange = new Emitter<SharedTextChange>();
  const onDidReset = new Emitter<{ aside: string }>();
  const onDidMerge = new Emitter<void>();
  const onDidDelete = new Emitter<{ author: null }>();
  const onDidMove = new Emitter<{ path: string; author: null }>();
  const dirty = new ObservableValue(join.dirty);
  const connected = new ObservableValue(true);
  const sent: TextEdit[][] = [];
  const typing = { canUndo: false, break: vi.fn(), undo: vi.fn(() => true), redo: vi.fn(() => true) };
  const document = {
    ready: Promise.resolve(),
    join,
    hash: join.hash,
    get text() {
      return text;
    },
    get length() {
      return text.length;
    },
    dirty: dirty.readonly(),
    connected: connected.readonly(),
    onDidChange: onDidChange.event,
    onDidReset: onDidReset.event,
    onDidMerge: onDidMerge.event,
    onDidDelete: onDidDelete.event,
    onDidMove: onDidMove.event,
    change: (edits: readonly TextEdit[]) => {
      sent.push([...edits]);
      own.set(`${Math.random()}`, edits);
      text = apply(text, edits);
      onDidChange.fire({ edits, remote: false, undone: false, author: null, origin: undefined });
    },
    operate: <T>(_label: string | undefined, run: () => T) => ({
      result: run(),
      operation: { revertible: true, revert: vi.fn(), dispose: vi.fn() },
    }),
    get canUndo() {
      return typing.canUndo;
    },
    canRedo: false,
    breakTyping: typing.break,
    undo: typing.undo,
    redo: typing.redo,
    save: vi.fn(async () => dirty.set(false)),
    copy: () => ({ generation, update: new Map(own) }),
    combine: (copy: { generation: string; update: typeof own }) => {
      if (copy.generation !== generation) return undefined;
      let both = text;
      for (const [id, edits] of copy.update) if (!own.has(id)) both = apply(both, edits);
      return { text: both, copy: { generation, update: new Map([...own, ...copy.update]) } };
    },
    merge: (copy: { generation: string; update: typeof own }) => {
      if (copy.generation !== generation) return false;
      for (const [id, edits] of copy.update) {
        if (own.has(id)) continue;
        own.set(id, edits);
        text = apply(text, edits);
        onDidChange.fire({ edits, remote: true, undone: false, author: null, origin: undefined });
      }
      return true;
    },
  };
  const lease = { document, dispose: vi.fn() } as unknown as SharedLease;
  return {
    lease,
    sent,
    dirty,
    connected,
    typing,
    save: document.save,
    copy: document.copy,
    merge: document.merge,
    get text() {
      return text;
    },
    /** Another session's edit. */
    remote(edits: TextEdit[]) {
      text = apply(text, edits);
      onDidChange.fire({
        edits,
        remote: true,
        undone: false,
        author: { id: 'bob', name: 'Bob' },
        origin: undefined,
      });
    },
    /** An undo of this tab, made in the doc. */
    undone(edits: TextEdit[], origin?: CommandOrigin) {
      text = apply(text, edits);
      onDidChange.fire({ edits, remote: false, undone: true, author: null, origin });
    },
    /** Another generation: the text is the new doc's, the old one set aside. */
    reset(next: string) {
      const aside = text;
      text = next;
      onDidReset.fire({ aside });
    },
    delete: () => onDidDelete.fire({ author: null }),
    move: (path: string) => onDidMove.fire({ path, author: null }),
  };
};
