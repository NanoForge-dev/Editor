import type { CommandOrigin } from '@nanoforge-dev/editor-history';

/** An operation of this tab, undone by what is left of its own changes. */
export interface SharedOperation {
  /**
   * False once its doc is closed or replaced, and while this tab has its text overwritten: reverting
   * would leave the old text next to the new one.
   */
  readonly revertible: boolean;
  /** Undoes the operation, or makes it again when it was undone; told to the others by `label`. */
  revert(label: string | undefined, origin?: CommandOrigin): void;
  /** It left the history. */
  dispose(): void;
}
