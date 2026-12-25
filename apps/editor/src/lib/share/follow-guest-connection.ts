import type { Disposable, Observable } from '@nanoforge-dev/editor-kernel';
import type { ConnectionState } from '@nanoforge-dev/editor-rpc';
import type { NotificationService } from '@nanoforge-dev/editor-ui';

/** A drop shorter than this says nothing: the client reconnects by itself. */
const GRACE_MS = 3000;

/**
 * Tells a guest of a shared editor (ADR 0008) that the host's editor is gone, until it answers
 * again. The page can't tell a stopped share from a network drop: it says both.
 */
export const followGuestConnection = (
  state: Observable<ConnectionState>,
  notifications: Pick<NotificationService, 'notify'>,
): Disposable => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: { dismiss(): void } | undefined;

  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    shown?.dismiss();
    shown = undefined;
  };
  const unsubscribe = state.subscribe((value) => {
    if (value !== 'reconnecting') return clear();
    timer ??= setTimeout(() => {
      shown = notifications.notify('error', 'Disconnected from the shared editor', {
        detail:
          'The host may have stopped sharing, or the network dropped. Until the connection is back, your changes are not saved or shared. If this message stays, ask the host for a new link.',
      });
    }, GRACE_MS);
  });
  return {
    dispose: () => {
      unsubscribe();
      clear();
    },
  };
};
