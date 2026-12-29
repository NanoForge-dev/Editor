import type { CommandOrigin, HistoryCommand } from '../command/history-command.type';

export interface HistoryEntry {
  /** Unique in its stack, but not in stack order (restored and recorded steps): compare positions. */
  readonly id: number;
  readonly command: HistoryCommand;
  readonly origin: CommandOrigin;
  /** False for changes of other origins: skipped by undo. */
  readonly undoable: boolean;
  readonly time: number;
}

export interface StackOptions {
  /** Local user: the only origin undo/redo may target. */
  readonly localOrigin: () => CommandOrigin;
  /** Steps kept: this many local ones, and as many of other origins. */
  readonly limit: () => number;
  /** Memory budget of the stack in bytes (sum of `sizeBytes`). */
  readonly budgetBytes: () => number;
  readonly mergeWindowMs: () => number;
  readonly now?: () => number;
}

export interface StackState {
  readonly past: readonly HistoryEntry[];
  readonly future: readonly HistoryEntry[];
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly dirty: boolean;
}

export type InvalidationReason = 'external-change' | 'invalid-command' | 'manual';

/** An undo or a redo that threw: the step stays where it was. */
export interface StepFailure {
  readonly action: 'undo' | 'redo';
  readonly label: string;
  readonly error: unknown;
}

/** Collects commands of a transaction; `push` executes a command inside the transaction. */
export interface Transaction {
  push(command: HistoryCommand): Promise<void>;
  transaction<T>(label: string, fn: (tx: Transaction) => Promise<T>): Promise<T>;
}
