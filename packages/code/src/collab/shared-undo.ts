import * as Y from 'yjs';

/** Origin of what the user types on a shared doc: Ctrl+Z undoes nothing else. */
export const TYPING = Symbol('typing');
/** Origin of the operations (`DocumentService`), undone from the history. */
export const OPERATION = Symbol('operation');

/** The Yjs items a change inserted and deleted. */
export type SharedChange = Y.UndoManager['undoStack'][number];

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

  constructor(private readonly _text: Y.Text) {
    this._typing = new Y.UndoManager(_text, { trackedOrigins: new Set([TYPING]) });
    this._operations = new Y.UndoManager(_text, {
      trackedOrigins: new Set([OPERATION]),
      captureTimeout: Infinity,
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
    return this._typing.undo() !== null;
  }

  redo(): boolean {
    return this._typing.redo() !== null;
  }

  /** What is typed next is an undo step of its own. */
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
    return this._operations.undoStack.pop();
  }

  /** Reverts what is left of a change. Gives what reverts that, undefined when nothing was left. */
  revert(change: SharedChange): SharedChange | undefined {
    this.breakTyping();
    this._operations.undoStack = [change];
    let reverted: SharedChange | undefined;
    try {
      this._operations.undo();
      reverted = this._operations.redoStack.pop();
    } finally {
      this._operations.undoStack = [];
      this._operations.redoStack = [];
    }
    /** The text it brought back is a copy. */
    this.drop(change);
    return reverted;
  }

  /**
   * Frees the text a change deleted: it is never reverted. Yjs only does so in the transaction
   * that deletes, where the manager kept it.
   */
  drop(change: SharedChange): void {
    this._operations.undoStack = [change];
    this._operations.clear();
    const { doc } = this._text;
    if (doc) Y.tryGc(change.deletions, doc.store, doc.gcFilter);
  }
}
