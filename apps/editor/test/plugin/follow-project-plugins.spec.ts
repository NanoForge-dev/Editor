import { describe, expect, it, vi } from 'vitest';

import { ObservableValue } from '@nanoforge-dev/editor-kernel';
import { PluginsContract } from '@nanoforge-dev/editor-protocol';

import { followProjectPlugins } from '../../src/lib/plugin/follow-project-plugins';

const setup = (trusted: boolean) => {
  const current = new ObservableValue<{ id: string; trusted: boolean } | undefined>(undefined);
  const notify = vi.fn();
  const plugins = {
    api: {
      list: async () => [],
      runProjectServers: async () => {},
      suggestions: async () => [
        { name: '@acme/physics-ui', suggestedBy: [{ package: '@acme/physics' }] },
      ],
    },
  };
  const disposable = followProjectPlugins({
    rpc: {
      api: (contract: unknown) => (contract === PluginsContract ? plugins.api : {}),
    } as never,
    projects: { current } as never,
    plugins: {
      update: async () => {},
      getPlugin: () => undefined,
      plugins: { get: () => [] },
    } as never,
    notifications: { notify } as never,
    logger: { warn: vi.fn(), error: vi.fn() } as never,
    settings: { get: () => [] } as never,
    online: false,
  });
  current.set({ id: 'pong', trusted });
  return { current, notify, disposable };
};

const suggestion = (notify: ReturnType<typeof vi.fn>) =>
  notify.mock.calls.find(([, title]) => String(title).startsWith('Packages in this project'));

describe('followProjectPlugins', () => {
  it('offers to install suggested plugins in a trusted folder', async () => {
    const { notify, disposable } = setup(true);
    await expect.poll(() => suggestion(notify)).toBeDefined();
    expect(suggestion(notify)![2].actions.map((action: { title: string }) => action.title)).toEqual(
      ['Install for this project', 'Install for me'],
    );
    disposable.dispose();
  });

  it('only names them in a folder that is not trusted, and offers them once it is', async () => {
    const { current, notify, disposable } = setup(false);
    await expect.poll(() => suggestion(notify)).toBeDefined();
    expect(suggestion(notify)![2].actions).toBeUndefined();
    expect(suggestion(notify)![2].detail).toContain('Trust this folder');

    notify.mockClear();
    current.set(undefined);
    current.set({ id: 'pong', trusted: true });
    await expect.poll(() => suggestion(notify)?.[2].actions?.length).toBe(2);
    disposable.dispose();
  });

  it('drops the errors of a project closed and opened again under the same id', async () => {
    const current = new ObservableValue<{ id: string; trusted: boolean } | undefined>(undefined);
    const error = vi.fn();
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    const runProjectServers = vi
      .fn()
      .mockImplementationOnce(async () => {
        await first;
        throw new Error('Project pong is not open');
      })
      .mockResolvedValue(undefined);
    const disposable = followProjectPlugins({
      rpc: {
        api: () => ({ list: async () => [], runProjectServers, suggestions: async () => [] }),
      } as never,
      projects: { current } as never,
      plugins: {
        update: async () => {},
        getPlugin: () => undefined,
        plugins: { get: () => [] },
      } as never,
      notifications: { notify: vi.fn() } as never,
      logger: { warn: vi.fn(), error } as never,
      settings: { get: () => [] } as never,
      online: false,
    });
    current.set({ id: 'pong', trusted: false });
    await expect.poll(() => runProjectServers.mock.calls.length).toBe(1);
    current.set(undefined);
    current.set({ id: 'pong', trusted: true });
    release();

    /**
     * The stale run, then the reopened project's (the closed window's is stale before it lists).
     */
    await expect.poll(() => runProjectServers.mock.calls.length).toBe(2);
    expect(runProjectServers.mock.calls[1]![0].project).toBe('pong');
    expect(error).not.toHaveBeenCalled();
    disposable.dispose();
  });
});
