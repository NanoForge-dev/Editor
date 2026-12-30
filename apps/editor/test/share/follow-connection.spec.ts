import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ObservableValue } from '@nanoforge-dev/editor-kernel';
import type { ConnectionState } from '@nanoforge-dev/editor-rpc';

import { followConnection } from '../../src/lib/share/follow-connection';

describe('followConnection', () => {
  const dismiss = vi.fn();
  const notify = vi.fn(() => ({ dismiss }));
  let state: ObservableValue<ConnectionState>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    state = new ObservableValue<ConnectionState>('open');
  });

  afterEach(() => vi.useRealTimers());

  it('says once that the host is gone, until the connection is back', () => {
    followConnection(state, { notify }, true);
    state.set('reconnecting');
    vi.advanceTimersByTime(2999);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      'error',
      'Disconnected from the shared editor',
      expect.anything(),
    );

    state.set('reconnecting');
    vi.advanceTimersByTime(60_000);
    expect(notify).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();

    state.set('open');
    expect(dismiss).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith('success', 'Connected again');
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('says nothing of a short drop, nor once disposed', () => {
    const follow = followConnection(state, { notify }, true);
    state.set('reconnecting');
    vi.advanceTimersByTime(1000);
    state.set('open');
    vi.advanceTimersByTime(60_000);
    state.set('reconnecting');
    follow.dispose();
    vi.advanceTimersByTime(60_000);
    expect(notify).not.toHaveBeenCalled();
  });

  it('tells the host and its other browsers too', () => {
    followConnection(state, { notify }, false);
    state.set('reconnecting');
    vi.advanceTimersByTime(3000);
    expect(notify).toHaveBeenCalledExactlyOnceWith('error', 'Disconnected from the editor server', {
      detail: expect.stringContaining('host link'),
    });
  });
});
