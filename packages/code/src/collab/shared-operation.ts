import type { CommandOrigin } from '@nanoforge-dev/editor-history';

import type { SharedOperation } from './shared-operation.type';
import type { SharedChange } from './shared-undo';

/**
 * Where the operations of a doc are reverted, emptied once the doc is closed or replaced: the
 * steps of a history outlive it, and must not keep its whole text in memory.
 */
export interface OperationHost {
  doc?:
    | {
        overwritten(change: SharedChange): boolean;
        revert(
          change: SharedChange,
          label: string | undefined,
          origin?: CommandOrigin,
        ): SharedChange | undefined;
        drop(change: SharedChange): void;
      }
    | undefined;
}

export const sharedOperation = (host: OperationHost, made: SharedChange): SharedOperation => {
  let change: SharedChange | undefined = made;
  /** The last revert changed nothing: the next one, that undoes it, has nothing to do either. */
  let skipped = false;
  return {
    get revertible() {
      return host.doc !== undefined && (skipped || !change || !host.doc.overwritten(change));
    },
    revert: (label, origin) => {
      if (!change || !host.doc) return;
      if (skipped) return void (skipped = false);
      const reverted = host.doc.revert(change, label, origin);
      if (reverted) change = reverted;
      else skipped = true;
    },
    dispose: () => {
      if (change) host.doc?.drop(change);
      change = undefined;
    },
  };
};
