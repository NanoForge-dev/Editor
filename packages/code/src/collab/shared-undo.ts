import * as Y from 'yjs';

import {
  type ItemRanges,
  type SharedChange,
  datesChanges,
  isDeletedBy,
  leftOf,
} from './left-of-change';

export type { SharedChange };

/** Origin of what the user types on a shared doc: Ctrl+Z undoes nothing else. */
export const TYPING = Symbol('typing');
/** Origin of the operations (`DocumentService`), undone from the history. */
export const OPERATION = Symbol('operation');

/**
 * Undo on a shared doc (ADR 0008): it reverts what is left of this tab's own changes, whatever
 * the others changed since. Typing and operations have each their manager, blind to the other's.
 */
export class SharedUndo {
  private readonly _typing: Y.UndoManager;
  /**
   * Its stacks are empty between calls: each step of the history holds its own change, since
   * steps of several histories (the file's, Scenes) are undone in any order.
   */
  private readonly _operations: Y.UndoManager;
  private readonly _held = new Set<SharedChange>();
  /** What this tab deleted while the history holds changes. */
  private _deleted: ItemRanges[] = [];

  constructor(
    private readonly _doc: Y.Doc,
    text: Y.Text,
  ) {
    this._typing = new Y.UndoManager(text, {
      trackedOrigins: new Set([TYPING]),
      captureTimeout: Infinity,
    });
    this._operations = new Y.UndoManager(text, {
      trackedOrigins: new Set([OPERATION]),
      captureTimeout: Infinity,
    });
    datesChanges(this._typing, _doc);
    datesChanges(this._operations, _doc);
    _doc.on('afterTransaction', ({ local, deleteSet }: Y.Transaction) => {
      if (!local || !deleteSet.clients.size || !this._held.size) return;
      if (this._deleted.push(deleteSet) > 500) this._deleted = [Y.mergeDeleteSets(this._deleted)];
    });
  }

  get canUndo(): boolean {
    return this._typing.canUndo();
  }

  get canRedo(): boolean {
    return this._typing.canRedo();
  }

  /** Undoes the last typing; false when there is none. */
  undo(): boolean {
    return this._step('undoStack', () => this._typing.undo());
  }

  redo(): boolean {
    return this._step('redoStack', () => this._typing.redo());
  }

  /** What is typed next is another undo step: until then, all of it is one. */
  breakTyping(): void {
    this._typing.stopCapturing();
  }

  /** What `run` changes with the `OPERATION` origin, as one change; undefined when nothing. */
  capture(run: () => void): SharedChange | undefined {
    this.breakTyping();
    this._operations.stopCapturing();
    try {
      run();
    } finally {
      this._operations.stopCapturing();
    }
    return this._hold(this._operations.undoStack.pop());
  }

  /**
   * This tab typed, or made another operation, over the text a change inserted: what is left of it
   * makes no sense on its own (`200` typed over to `250`, reverted to `100`, would give `1005`).
   */
  overwritten(change: SharedChange): boolean {
    this._deleted = [Y.mergeDeleteSets(this._deleted)];
    return isDeletedBy(this._doc, change, this._deleted[0]!);
  }

  /**
   * Reverts what is left of a change (`leftOf`). Gives what reverts that; undefined when nothing
   * was left, and the change can be reverted later: others may bring its text back.
   */
  revert(change: SharedChange): SharedChange | undefined {
    this.breakTyping();
    this._operations.undoStack = [leftOf(this._doc, change)];
    let reverted: SharedChange | undefined;
    try {
      this._operations.undo();
      reverted = this._operations.redoStack.pop();
    } finally {
      this._operations.undoStack = [];
      this._operations.redoStack = [];
    }
    if (!reverted) return undefined;
    /** The text it brought back is a copy. */
    this.drop(change);
    return this._hold(reverted);
  }

  /**
   * Frees the text a change deleted: it is never reverted. Yjs only does so in the transaction
   * that deletes, where the manager kept it.
   */
  drop(change: SharedChange): void {
    this._held.delete(change);
    if (!this._held.size) this._deleted = [];
    /** At once: after a transaction, Yjs merges the text with what other changes keep beside it. */
    this._doc.transact(() => {
      this._operations.undoStack = [change];
      this._operations.clear();
      Y.tryGc(change.deletions, this._doc.store, this._doc.gcFilter);
    });
  }

  private _hold(change: SharedChange | undefined): SharedChange | undefined {
    if (change) this._held.add(change);
    return change;
  }

  /** Runs the last typing of a stack of which something is left. */
  private _step(name: 'undoStack' | 'redoStack', run: () => SharedChange | null): boolean {
    const stack = this._typing[name];
    let done = false;
    try {
      while (!done && stack.length) {
        this._typing[name] = [leftOf(this._doc, stack.pop()!)];
        done = run() !== null;
      }
    } finally {
      this._typing[name] = stack;
    }
    return done;
  }
}
