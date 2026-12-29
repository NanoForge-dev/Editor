import { afterEach, describe, expect, it, vi } from 'vitest';

import { notifyError } from '@nanoforge-dev/editor-sdk/ui';

import { CodeEditorService } from '../../src/service/code-editor-service';
import { SETTING } from '../../src/service/code-editor-settings.const';
import { fakeMonaco } from '../fixtures/fake-monaco';
import { fakeShared, fakeMonaco as sharedMonaco, textModel } from '../fixtures/fake-shared';

vi.mock('../../src/monaco/monaco', () => ({
  uriOf: (path: string) => path,
  pathOf: (uri: string) => uri,
}));
vi.mock('@nanoforge-dev/editor-sdk/ui', () => ({
  notifyError: vi.fn(),
  parseColor: () => [0, 0, 0, 1],
  toHex: () => '#000000',
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Gives a fake Monaco models that take edits at offsets. */
const takeEdits = (monaco: ReturnType<typeof fakeMonaco>) => {
  const { Range, editor } = sharedMonaco(textModel(''));
  Object.assign(monaco, { Range });
  Object.assign(monaco.editor, { ...editor, getModel: () => undefined, createModel: textModel });
};

const setup = (settings: Record<string, unknown> = {}, shared?: unknown, code?: unknown) => {
  const disk = new Map([
    ['src/a.ts', { text: 'a', hash: 'a0' }],
    ['src/b.ts', { text: 'b', hash: 'b0' }],
  ]);
  const monaco = fakeMonaco();
  let onChange: (changes: { path: string; type: string }[]) => void = () => undefined;
  const register = vi.fn(() => ({ dispose: () => undefined }));
  const edit = vi.fn(async () => undefined);
  const backend = {
    read: async (path: string) => disk.get(path)!,
    write: async (path: string, text: string) => {
      const hash = `${path}:${text}`;
      disk.set(path, { text, hash });
      return { hash };
    },
  };
  const service = new CodeEditorService({
    monaco: monaco as never,
    project: {
      id: `p${Math.random()}`,
      fs: {
        entries: [],
        entry: (path: string) => (disk.has(path) ? { path, kind: 'file' } : undefined),
        onDidChange: (listener: typeof onChange) => {
          onChange = listener;
          return { dispose: () => undefined };
        },
        readMany: async () => undefined,
        readText: async (path: string) => ({ text: disk.get(path)?.text }),
      },
      model: { get: () => ({ apps: [] }) },
    } as never,
    documents: {
      backend,
      register,
      edit,
      historyContext: vi.fn(),
      saveAll: async () => [],
      shared,
    } as never,
    code: code as never,
    diagnostics: undefined,
    settings: {
      get: (key: string) => settings[key],
      observe: () => ({ get: () => undefined, subscribe: () => () => undefined }),
    } as never,
    notifications: undefined,
    logger: { warn: vi.fn(), error: vi.fn() } as never,
    browserPrefix: '',
  });
  return {
    service,
    monaco,
    disk,
    register,
    edit,
    change: (path: string, type: string) => onChange([{ path, type }]),
  };
};

afterEach(() => vi.useRealTimers());

describe('CodeEditorService', () => {
  it('opens files as tabs of the focused group, once each', async () => {
    const { service, register } = setup();
    await service.open('src/a.ts');
    await service.open('src/b.ts');
    await service.open('src/a.ts');
    expect(service.layout.get()).toEqual({
      groups: [{ tabs: ['src/a.ts', 'src/b.ts'], active: 'src/a.ts' }],
      focused: 0,
    });
    expect(register).toHaveBeenCalledTimes(2);
    expect(service.activePath()).toBe('src/a.ts');
  });

  it('splits to the right, and drops a group once its last tab closes', async () => {
    const { service } = setup();
    await service.open('src/a.ts');
    service.splitRight();
    expect(service.layout.get().groups).toEqual([
      { tabs: ['src/a.ts'], active: 'src/a.ts' },
      { tabs: ['src/a.ts'], active: 'src/a.ts' },
    ]);
    await service.open('src/b.ts', { group: 1, line: 3 });
    expect(service.takeReveal(1, 'src/b.ts')).toEqual({
      group: 1,
      path: 'src/b.ts',
      line: 3,
      column: 1,
    });
    expect(service.takeReveal(1, 'src/b.ts')).toBeUndefined();
    service.close(1, 'src/a.ts');
    service.close(1, 'src/b.ts');
    expect(service.layout.get()).toEqual({
      groups: [{ tabs: ['src/a.ts'], active: 'src/a.ts' }],
      focused: 0,
    });
    expect(service.document('src/b.ts')).toBeUndefined();
    expect(service.document('src/a.ts')).toBeDefined();
  });

  it('asks before closing unsaved changes: cancel keeps, discard reverts, save writes', async () => {
    const { service, monaco, disk } = setup();
    await service.open('src/a.ts');
    monaco.models.get('src/a.ts')!.type('!');
    service.requestClose(0, 'src/a.ts');
    expect(service.closing.get()).toEqual({ group: 0, path: 'src/a.ts' });
    await service.finishClose('cancel');
    expect(service.activePath()).toBe('src/a.ts');

    service.requestClose(0, 'src/a.ts');
    await service.finishClose('save');
    expect(disk.get('src/a.ts')?.text).toBe('a!');
    expect(service.activePath()).toBeUndefined();

    await service.open('src/b.ts');
    monaco.models.get('src/b.ts')!.type('?');
    service.requestClose(0, 'src/b.ts');
    await service.finishClose('discard');
    expect(disk.get('src/b.ts')?.text).toBe('b');
    expect(service.layout.get().groups[0]?.tabs).toEqual([]);
  });

  it('closes a clean file deleted on disk, and keeps an unsaved one in conflict', async () => {
    const { service, monaco, change } = setup();
    await service.open('src/a.ts');
    await service.open('src/b.ts');
    monaco.models.get('src/b.ts')!.type('?');
    change('src/a.ts', 'deleted');
    change('src/b.ts', 'deleted');
    await flush();
    expect(service.layout.get().groups[0]?.tabs).toEqual(['src/b.ts']);
    expect(service.document('src/b.ts')?.conflict.get()).toEqual({
      diskText: null,
      diskHash: null,
    });
  });

  it('shows a file next to another text until the comparison or the tab closes', async () => {
    const { service } = setup();
    await service.compare('src/a.ts', { text: 'old', label: 'Last commit' });
    expect(service.comparisons.get().get('src/a.ts')?.label).toBe('Last commit');
    service.closeComparison('src/a.ts');
    expect(service.comparisons.get().size).toBe(0);
    await service.compare('src/a.ts', { text: 'old', label: 'Last commit' });
    service.close(0, 'src/a.ts');
    expect(service.comparisons.get().size).toBe(0);
  });

  it('saves after a delay when autosave is on, and on focus loss when asked', async () => {
    const { service, monaco, disk } = setup({
      [SETTING.autoSaveAfterDelay]: true,
      [SETTING.autoSaveDelayMs]: 1000,
      [SETTING.autoSaveOnFocusLoss]: true,
    });
    await service.open('src/a.ts');
    await service.open('src/b.ts');
    vi.useFakeTimers();
    monaco.models.get('src/a.ts')!.type('1');
    await vi.advanceTimersByTimeAsync(999);
    expect(disk.get('src/a.ts')?.text).toBe('a');
    await vi.advanceTimersByTimeAsync(1);
    expect(disk.get('src/a.ts')?.text).toBe('a1');
    vi.useRealTimers();
    monaco.models.get('src/b.ts')!.type('2');
    service.focusLost();
    await flush();
    await flush();
    expect(disk.get('src/b.ts')?.text).toBe('b2');
  });

  it.each([
    { typed: '', formats: 1, saved: 'a1' },
    { typed: '2', formats: 0, saved: 'a12' },
  ])(
    'formats on save only the text it read (typed meanwhile: "$typed")',
    async ({ typed, formats, saved }) => {
      const formatted = Promise.withResolvers<{ text: string; formatter: string }>();
      const { service, monaco, disk, edit } = setup({ [SETTING.formatOnSave]: true }, undefined, {
        watchDiagnostics: () => ({ dispose: () => undefined }),
        format: () => formatted.promise,
      });
      await service.open('src/a.ts');
      monaco.models.get('src/a.ts')!.type('1');
      const saving = service.save('src/a.ts');
      await flush();
      if (typed) monaco.models.get('src/a.ts')!.type(typed);
      formatted.resolve({ text: 'A1;', formatter: 'project' });
      await saving;
      expect(edit).toHaveBeenCalledTimes(formats);
      expect(disk.get('src/a.ts')?.text).toBe(saved);
    },
  );

  it('restores the tabs of files that still exist', async () => {
    const { service } = setup();
    await service.restore({
      groups: [
        { tabs: ['src/gone.ts', 'src/b.ts'], active: 'src/gone.ts' },
        { tabs: ['src/a.ts'], active: 'src/a.ts' },
        { tabs: ['src/c.ts'], active: undefined },
      ],
      focused: 4,
    });
    expect(service.layout.get()).toEqual({
      groups: [
        { tabs: ['src/b.ts'], active: 'src/b.ts' },
        { tabs: ['src/a.ts'], active: 'src/a.ts' },
      ],
      focused: 1,
    });
    expect(service.document('src/a.ts')).toBeDefined();
  });

  it("follows the theme's code colors, and remeasures only when the code font changes", () => {
    const { service, monaco } = setup();
    const theme = { id: 't', label: 'T', kind: 'dark', colors: {} } as never;
    service.applyTheme(theme);
    service.applyTheme({ ...(theme as object), tokens: { 'font-code': 'Mono' } } as never);
    service.applyTheme({ ...(theme as object), tokens: { 'font-code': 'Mono' } } as never);
    expect(monaco.editor.setTheme).toHaveBeenCalledTimes(3);
    expect(monaco.editor.remeasureFonts).toHaveBeenCalledTimes(1);
  });

  describe('on shared docs', () => {
    const sharedDocs = (ready: Promise<void>) => {
      const fake = fakeShared('a');
      const document = { ...fake.lease.document, ready };
      const lease = { document, dispose: vi.fn() };
      return { fake, lease, shared: { acquire: vi.fn(() => lease) } };
    };

    it('closes the tab of a shared file at once: its text stays with the shared doc', async () => {
      const { fake, shared } = sharedDocs(Promise.resolve());
      const { service } = setup({}, shared);
      await service.open('src/a.ts');
      expect(shared.acquire).toHaveBeenCalledWith('src/a.ts');
      fake.dirty.set(true);
      service.requestClose(0, 'src/a.ts');
      expect(service.closing.get()).toBeUndefined();
      expect(service.layout.get().groups[0]?.tabs).toEqual([]);
    });

    it('holds automatic saves while the server is away, without an error, and saves after', async () => {
      const { fake, shared } = sharedDocs(Promise.resolve());
      const { service, monaco } = setup(
        {
          [SETTING.autoSaveAfterDelay]: true,
          [SETTING.autoSaveDelayMs]: 1000,
          [SETTING.autoSaveOnFocusLoss]: true,
        },
        shared,
      );
      await service.open('src/a.ts');
      vi.mocked(notifyError).mockClear();
      vi.useFakeTimers();
      fake.connected.set(false);
      fake.dirty.set(true);
      monaco.models.get('src/a.ts')!.type('1');
      await vi.advanceTimersByTimeAsync(5000);
      service.focusLost();
      await vi.advanceTimersByTimeAsync(0);
      expect(notifyError).not.toHaveBeenCalled();

      /** Asked for: it says that it could not. */
      await service.save('src/a.ts');
      expect(notifyError).toHaveBeenCalledOnce();
      expect(fake.save).not.toHaveBeenCalled();

      fake.connected.set(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fake.save).toHaveBeenCalledOnce();
      vi.useRealTimers();
    });

    it('leaves the unsaved text of others alone when it opens a file with autosave on', async () => {
      const { fake, shared } = sharedDocs(Promise.resolve());
      const { service } = setup(
        { [SETTING.autoSaveAfterDelay]: true, [SETTING.autoSaveDelayMs]: 0 },
        shared,
      );
      fake.dirty.set(true);
      await service.open('src/a.ts');
      await flush();
      await flush();
      expect(fake.save).not.toHaveBeenCalled();
    });

    it.each([
      ['merges it in the same doc', 'g1', 'mine theirs a', undefined],
      ['asks when the doc is another one', 'g2', 'theirs a', 'mine a'],
    ])(
      'keeps text the server never got when its file is renamed: %s',
      async (_, to, text, kept) => {
        const old = fakeShared('a');
        const next = fakeShared('theirs a', { hash: 'h0', dirty: true }, to);
        const shared = { acquire: (path: string) => (path === 'src/a.ts' ? old : next).lease };
        const { service, monaco, disk } = setup({}, shared);
        takeEdits(monaco);
        await service.open('src/a.ts');
        old.connected.set(false);
        old.dirty.set(true);
        service.document('src/a.ts')!.applyEdits([{ start: 0, end: 0, text: 'mine ' }], undefined);
        disk.set('src/moved.ts', { text: 'a', hash: 'a0' });
        old.move('src/moved.ts');
        await flush();

        const document = service.document('src/moved.ts')!;
        expect(document.getText()).toBe(text);
        expect(document.conflict.get()?.diskText).toBe(kept);
      },
    );

    it('keeps asking about a kept text when its file is renamed', async () => {
      const old = fakeShared('a');
      const next = fakeShared('new');
      const shared = { acquire: (path: string) => (path === 'src/a.ts' ? old : next).lease };
      const { service, monaco, disk } = setup({}, shared);
      takeEdits(monaco);
      await service.open('src/a.ts');
      old.reset('new');
      expect(service.document('src/a.ts')?.conflict.get()?.diskText).toBe('a');
      disk.set('src/moved.ts', { text: 'a', hash: 'a0' });
      old.move('src/moved.ts');
      await flush();
      expect(service.document('src/moved.ts')?.conflict.get()).toMatchObject({
        diskText: 'a',
        shared: true,
      });
    });

    it('follows a file another session renamed, whatever the changes on disk say', async () => {
      const docs = new Map<string, ReturnType<typeof fakeShared>>();
      let join = () => {};
      const moved = new Promise<void>((resolve) => (join = resolve));
      const shared = {
        acquire: (path: string) => {
          const fake = fakeShared('a');
          docs.set(path, fake);
          const ready = path === 'src/a.ts' ? Promise.resolve() : moved;
          return {
            document: Object.assign(fake.lease.document, { ready }),
            dispose: vi.fn(),
          };
        },
      };
      const { service, monaco, disk, change } = setup({}, shared);
      takeEdits(monaco);
      await service.open('src/a.ts');
      docs.get('src/a.ts')!.dirty.set(true);

      disk.set('src/moved.ts', { text: 'a', hash: 'a0' });
      docs.get('src/a.ts')!.move('src/moved.ts');
      /** The watcher tells the creation and the deletion apart: neither closes the tab. */
      change('src/moved.ts', 'created');
      change('src/a.ts', 'deleted');
      service.document('src/a.ts')!.applyEdits([{ start: 1, end: 1, text: ' typed' }], undefined);
      join();
      await flush();

      expect(service.layout.get().groups[0]).toEqual({
        tabs: ['src/moved.ts'],
        active: 'src/moved.ts',
      });
      expect(service.document('src/a.ts')).toBeUndefined();
      expect(service.document('src/moved.ts')?.getText()).toBe('a typed');
      expect(service.document('src/moved.ts')?.conflict.get()).toBeUndefined();
    });

    it('opens a file the server does not share on its own', async () => {
      const refused = Promise.reject(new Error('not a text file'));
      refused.catch(() => undefined);
      const { lease, shared } = sharedDocs(refused);
      const { service, register } = setup({}, shared);
      await service.open('src/a.ts');
      expect(lease.dispose).toHaveBeenCalled();
      expect(service.document('src/a.ts')?.getText()).toBe('a');
      expect(register).toHaveBeenCalledOnce();
    });
  });
});
