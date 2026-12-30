import type { Disposable, Observable } from '@nanoforge-dev/editor-kernel';
import type { ConnectionState } from '@nanoforge-dev/editor-rpc';
import type { NotificationService } from '@nanoforge-dev/editor-ui';

/** A drop shorter than this says nothing: the client reconnects by itself. */
const GRACE_MS = 3000;

const GUEST = {
  title: 'Disconnected from the shared editor',
  detail:
    'The host may have stopped sharing, or the network dropped. Until the connection is back, your changes are not saved or shared. If this message stays, ask the host for a new link.',
};
const LOCAL = {
  title: 'Disconnected from the editor server',
  detail:
    'It stopped, or another browser shared this editor on the LAN. Until the connection is back, what you type is kept in this browser, not saved. If this message stays, start the editor again, or open the host link it printed when it started.',
};

/**
 * Tells the user of a local editor that its server is gone, until it answers again. The page
 * can't tell why: a guest of a shared editor (ADR 0008) hears of a stopped share, the others of a
 * stopped server, and of a share that cut them off (every session but the host's).
 */
export const followConnection = (
  state: Observable<ConnectionState>,
  notifications: Pick<NotificationService, 'notify'>,
  guest: boolean,
): Disposable => {
  const { title, detail } = guest ? GUEST : LOCAL;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: { dismiss(): void } | undefined;

  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    shown?.dismiss();
    shown = undefined;
  };
  const unsubscribe = state.subscribe((value) => {
    if (value !== 'reconnecting') {
      if (value === 'open' && shown) notifications.notify('success', 'Connected again');
      return clear();
    }
    timer ??= setTimeout(() => {
      shown = notifications.notify('error', title, { detail });
    }, GRACE_MS);
  });
  return {
    dispose: () => {
      unsubscribe();
      clear();
    },
  };
};
