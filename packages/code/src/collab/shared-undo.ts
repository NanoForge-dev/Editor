import * as Y from 'yjs';

/** Origin of what the user types on a shared doc: Ctrl+Z undoes nothing else. */
export const TYPING = Symbol('typing');
/** Origin of the operations (`DocumentService`), undone from the history. */
export const OPERATION = Symbol('operation');

/** The Yjs items a change inserted and deleted. */
export type SharedChange = Y.UndoManager['undoStack'][number];
type DeleteSet = SharedChange['insertions'];

/** What is in both sets. */
const overlap = (a: DeleteSet, b: DeleteSet): DeleteSet => {
  const both = Y.createDeleteSet();
  for (const [client, ranges] of a.clients) {
    const found = ranges.flatMap((range) =>
      (b.clients.get(client) ?? []).flatMap((other) => {
        const clock = Math.max(range.clock, other.clock);
        const len = Math.min(range.clock + range.len, other.clock + other.len) - clock;
        return len > 0 ? [{ clock, len }] : [];
      }),
    );
    if (found.length) both.clients.set(client, found);
  }
  return both;
};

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
  /** The changes the history holds, with what this tab deleted since of the text they inserted. */
  private readonly _held = new Map<SharedChange, DeleteSet[]>();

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
    _doc.on('afterTransaction', ({ local, deleteSet }: Y.Transaction) => {
      if (!local || !deleteSet.clients.size) return;
      for (const [change, deleted] of this._held) {
        const own = overlap(change.insertions, deleteSet);
        if (own.clients.size) deleted.push(own);
      }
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
   * This tab typed, or made another operation, over the text a change inserted: bringing the old
   * text back would put both in the file (`100` changed to `200`, then `300`, gives `100300`).
   */
  overwritten(change: SharedChange): boolean {
    return (this._held.get(change) ?? []).some((deleted) => this._some(deleted, (left) => !left));
  }

  /**
   * Reverts what is left of a change. Gives what reverts that, undefined when nothing was left:
   * others replaced the text it inserted, and theirs stays alone.
   */
  revert(change: SharedChange): SharedChange | undefined {
    if (change.insertions.clients.size && !this._some(change.insertions, (left) => left)) {
      this.drop(change);
      return undefined;
    }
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
    return this._hold(reverted);
  }

  /**
   * Frees the text a change deleted: it is never reverted. Yjs only does so in the transaction
   * that deletes, where the manager kept it.
   */
  drop(change: SharedChange): void {
    this._held.delete(change);
    /** At once: after a transaction, Yjs merges the text with what other changes keep beside it. */
    this._doc.transact(() => {
      this._operations.undoStack = [change];
      this._operations.clear();
      Y.tryGc(change.deletions, this._doc.store, this._doc.gcFilter);
    });
  }

  private _hold(change: SharedChange | undefined): SharedChange | undefined {
    if (change) this._held.set(change, []);
    return change;
  }

  /** Whether an item of a set, or the copy an undo made of it, passes: is it still in the text? */
  private _some(items: DeleteSet, test: (left: boolean) => boolean): boolean {
    let found = false;
    this._doc.transact((transaction) =>
      Y.iterateDeletedStructs(transaction, items, (struct) => {
        let item: Y.Item | Y.GC = struct;
        while (item instanceof Y.Item && item.redone)
          item = Y.getItem(this._doc.store, item.redone);
        found ||= test(!item.deleted);
      }),
    );
    return found;
  }
}
