import { describe, expect, it, vi } from 'vitest';

import type { DocumentHost } from '../../src/document/editor-document.type';
import { SharedEditorDocument } from '../../src/document/shared-editor-document';
import type { UnsavedText } from '../../src/document/unsaved-store';
import { fakeEditor, fakeMonaco, fakeShared, textModel } from '../fixtures/fake-shared';

vi.mock('../../src/monaco/monaco', () => ({ uriOf: (path: string) => path }));

type Kept = UnsavedText;

/** A file open on its shared doc, with what the browser kept of an earlier session. */
const open = async (
  options: {
    text?: string;
    kept?: Kept;
    join?: { hash: string; dirty: boolean };
    generation?: string;
    /** The browser store, shared by its tabs. */
    store?: Map<string, Kept>;
    /** Runs while the browser store is read. */
    reading?: (shared: ReturnType<typeof fakeShared>) => void;
  } = {},
) => {
  const text = options.text ?? 'one two three';
  const shared = fakeShared(text, options.join, options.generation);
  const model = textModel(text);
  const monaco = fakeMonaco(model);
  const store =
    options.store ?? new Map<string, Kept>(options.kept ? [['src/main.ts', options.kept]] : []);
  const writes: { text: string; hash: string | null }[] = [];
  const files = {
    disk: { text: 'disk text', hash: 'h-disk' } as { text: string; hash: string } | null,
  };
  const host = {
    monaco,
    unsaved: {
      get: async (path: string) => {
        options.reading?.(shared);
        return store.get(path);
      },
      set: async (path: string, value: Kept) => void store.set(path, value),
      delete: async (path: string) => void store.delete(path),
      update: async (path: string, change: (kept?: Kept) => Kept | undefined) => {
        const next = change(store.get(path));
        if (next) store.set(path, next);
        else store.delete(path);
      },
    },
    beforeSave: vi.fn(async () => undefined),
    backend: {
      read: async () => {
        if (!files.disk) throw new Error('missing');
        return files.disk;
      },
      /** As the server: the write expects the file's hash, `null` for no file. */
      write: async (_path: string, written: string, hash: string | null) => {
        if ((files.disk?.hash ?? null) !== hash) throw new Error('CONFLICT');
        writes.push({ text: written, hash });
        files.disk = { text: written, hash: `h-${writes.length}` };
        return files.disk;
      },
    },
  } as unknown as DocumentHost;
  const document = await SharedEditorDocument.open(host, 'src/main.ts', shared.lease);
  return { document, shared, model, monaco, store, writes, host, files };
};

describe('SharedEditorDocument', () => {
  it('sends local typing to the shared doc as edits, and remote edits to the model', async () => {
    const { document, shared, model } = await open();
    model.type(3, '!');
    expect(shared.sent).toEqual([[{ start: 3, end: 3, text: '!' }]]);
    expect(shared.text).toBe('one! two three');

    shared.remote([{ start: 0, end: 3, text: 'ONE' }]);
    expect(model.getValue()).toBe('ONE! two three');
    expect(document.getText()).toBe(shared.text);
    /** A remote edit is not sent back. */
    expect(shared.sent).toHaveLength(1);
  });

  it('keeps the local cursor where it is, also for a remote insert at the cursor', async () => {
    const { shared, model, monaco } = await open();
    const editor = fakeEditor(model, 4);
    monaco.editors.push(editor);

    shared.remote([{ start: 4, end: 4, text: 'big ' }]);
    expect(model.getValue()).toBe('one big two three');
    expect(editor.cursor).toBe(4);

    shared.remote([{ start: 0, end: 0, text: '> ' }]);
    expect(editor.cursor).toBe(6);
  });

  it('tells remote changes with a remote origin, so they schedule no autosave', async () => {
    const { document, shared } = await open();
    const origins: unknown[] = [];
    document.onDidChange(({ origin }) => origins.push(origin));
    shared.remote([{ start: 0, end: 0, text: 'x' }]);
    expect(origins).toEqual([{ kind: 'remote', id: 'collab' }]);
  });

  it('undoes through the doc, never with the undo of Monaco, which has the edits of others', async () => {
    const { shared, model } = await open();
    shared.remote([{ start: 0, end: 3, text: 'ONE' }]);
    expect(model.canUndo()).toBe(false);
    shared.typing.canUndo = true;
    expect(model.canUndo()).toBe(true);
    model.pushStackElement();
    expect(shared.typing.break).toHaveBeenCalled();
    model.undo();
    model.redo();
    expect(shared.typing.undo).toHaveBeenCalledOnce();
    expect(shared.typing.redo).toHaveBeenCalledOnce();
    expect(model.getValue()).toBe('ONE two three');
  });

  it('shows an undo made in the doc, with its origin and the cursor there, without sending it', async () => {
    const { document, shared, model, monaco } = await open();
    const editor = fakeEditor(model, 13);
    monaco.editors.push(editor);
    const origins: unknown[] = [];
    document.onDidChange(({ origin }) => origins.push(origin));
    const origin = { kind: 'user', id: 'me' } as const;
    shared.undone(
      [
        { start: 0, end: 3, text: '1' },
        { start: 4, end: 7, text: 'deux' },
      ],
      origin,
    );
    expect(model.getValue()).toBe('1 deux three');
    expect(shared.sent).toEqual([]);
    expect(origins).toEqual([origin]);
    expect(editor.cursor).toBe(6);
  });

  it('gives the undo of Monaco back once the file is deleted, down to the text of then', async () => {
    const { shared, model } = await open();
    model.type(0, 'a');
    shared.delete();
    expect(model.canUndo()).toBe(false);
    model.type(0, 'b');
    expect(model.canUndo()).toBe(true);
    model.undo();
    expect(model.getValue()).toBe('aone two three');
    model.undo();
    expect(model.getValue()).toBe('aone two three');
    expect(shared.typing.undo).not.toHaveBeenCalled();
  });

  it('follows the dirty state of the shared doc, as everyone sees it', async () => {
    const { document, shared } = await open();
    expect(document.dirty.get()).toBe(false);
    shared.dirty.set(true);
    expect(document.dirty.get()).toBe(true);
  });

  it('saves through the server, after the actions on save', async () => {
    const { document, shared, host } = await open();
    await document.save();
    expect(host.beforeSave).toHaveBeenCalledWith(document);
    expect(shared.save).toHaveBeenCalledOnce();
  });

  it('applies the text kept of an earlier session as one edit when it is safe', async () => {
    const { shared, store } = await open({
      kept: { text: 'one 2 three', baseHash: 'h0', time: 0 },
    });
    expect(shared.sent).toEqual([[{ start: 4, end: 7, text: '2' }]]);
    expect(shared.text).toBe('one 2 three');
    /** Until the server has it (below). */
    expect(store.size).toBe(1);
  });

  it('gives a conflict for a kept text based on another file, never a silent overwrite', async () => {
    const { document, shared, store } = await open({
      kept: { text: 'one 2 three', baseHash: 'h-old', time: 0 },
    });
    expect(shared.sent).toEqual([]);
    expect(document.conflict.get()).toEqual({
      diskText: 'one 2 three',
      diskHash: null,
      shared: true,
    });
    expect(store.has('src/main.ts')).toBe(true);
    await expect(document.save()).rejects.toThrow('choose one first');

    document.keepMine();
    expect(shared.text).toBe('one 2 three');
    expect(document.conflict.get()).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('gives a conflict when someone typed while the kept text was read', async () => {
    const { document, shared } = await open({
      kept: { text: 'one 2 three', baseHash: 'h0', time: 0 },
      reading: (doc) => {
        doc.remote([{ start: 0, end: 0, text: 'theirs ' }]);
        doc.dirty.set(true);
      },
    });
    expect(shared.sent).toEqual([]);
    expect(shared.text).toBe('theirs one two three');
    expect(document.conflict.get()?.shared).toBe(true);
  });

  it('gives a conflict when the shared doc has unsaved changes, and can keep the shared text', async () => {
    const { document, shared, store } = await open({
      kept: { text: 'mine', baseHash: 'h0', time: 0 },
      join: { hash: 'h0', dirty: true },
    });
    expect(document.conflict.get()?.shared).toBe(true);
    document.loadDisk();
    expect(shared.text).toBe('one two three');
    expect(document.conflict.get()).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('sets the text of another generation aside as a conflict, and keeps it over a reload', async () => {
    const { document, shared, model, store } = await open();
    model.type(0, 'my ');
    shared.reset('one two three');
    expect(model.getValue()).toBe('one two three');
    expect(document.conflict.get()).toEqual({
      diskText: 'my one two three',
      diskHash: null,
      shared: true,
    });
    await Promise.resolve();
    expect(store.get('src/main.ts')?.text).toBe('my one two three');
  });

  it('keeps the browser copy only while the doc is not connected', async () => {
    vi.useFakeTimers();
    try {
      const { shared, model, store } = await open();
      model.type(0, 'a');
      await vi.runAllTimersAsync();
      expect(store.size).toBe(0);

      shared.connected.set(false);
      model.type(0, 'b');
      await vi.runAllTimersAsync();
      expect(store.get('src/main.ts')).toMatchObject({ text: 'baone two three', baseHash: 'h0' });

      shared.connected.set(true);
      await vi.runAllTimersAsync();
      expect(store.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what was typed just before the connection dropped: it may not have arrived', async () => {
    const { shared, model, store } = await open();
    shared.dirty.set(true);
    shared.connected.set(false);
    expect(store.size).toBe(0);
    shared.connected.set(true);

    model.type(0, 'a');
    shared.connected.set(false);
    expect(store.get('src/main.ts')).toMatchObject({ text: 'aone two three' });
  });

  it('drops the kept text only once the connection has stayed up: the server may refuse it', async () => {
    vi.useFakeTimers();
    try {
      const { shared, model, store } = await open();
      shared.dirty.set(true);
      shared.connected.set(false);
      model.type(0, 'a');
      await vi.advanceTimersByTimeAsync(1000);
      shared.connected.set(true);
      await vi.advanceTimersByTimeAsync(1000);
      shared.connected.set(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(store.get('src/main.ts')).toMatchObject({ text: 'aone two three' });
      shared.connected.set(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(store.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the copy when the pause in the typing ends just after the connection is back', async () => {
    vi.useFakeTimers();
    try {
      const { document, shared, model, store } = await open();
      shared.dirty.set(true);
      shared.connected.set(false);
      model.type(0, 'a');
      await vi.advanceTimersByTimeAsync(1000);
      model.type(0, 'b');
      shared.connected.set(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.size).toBe(1);
      document.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what every tab of the browser typed in one copy, neither lost nor repeated', async () => {
    vi.useFakeTimers();
    try {
      const first = await open();
      const second = await open({ store: first.store });
      for (const { shared } of [first, second]) {
        shared.dirty.set(true);
        shared.connected.set(false);
      }
      first.model.type(0, 'first ');
      await vi.advanceTimersByTimeAsync(1000);
      second.model.type(0, 'second ');
      /** Closed before its pause: what it typed is kept with the rest. */
      second.document.dispose();
      await vi.advanceTimersByTimeAsync(0);

      const third = await open({ store: first.store });
      for (const word of ['first ', 'second '])
        expect(third.document.getText().split(word)).toHaveLength(2);
      expect(third.document.conflict.get()).toBeUndefined();

      /** Back first, another tab does not drop what it did not send. */
      first.shared.connected.set(true);
      await vi.advanceTimersByTimeAsync(2999);
      expect(first.store.size).toBe(1);
      /** The third one sent it all. */
      await vi.advanceTimersByTimeAsync(1);
      expect(first.store.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks before a kept text goes into a file saved since, unless the doc has it already', async () => {
    const first = await open();
    first.shared.dirty.set(true);
    first.shared.connected.set(false);
    first.model.type(0, 'old ');
    first.document.dispose();
    await Promise.resolve();

    const saved = { store: first.store, join: { hash: 'h1', dirty: false } };
    const later = await open(saved);
    expect(later.document.getText()).toBe('one two three');
    expect(later.document.conflict.get()?.diskText).toBe('old one two three');

    const has = await open({ ...saved, reading: (shared) => shared.merge(first.shared.copy()) });
    expect(has.document.getText()).toBe('old one two three');
    expect(has.document.conflict.get()).toBeUndefined();
  });

  it('asks before the text another tab kept of an older file goes into this one, over a close too', async () => {
    vi.useFakeTimers();
    try {
      for (const closed of [false, true]) {
        const first = await open();
        first.shared.connected.set(false);
        first.model.type(0, 'old ');
        first.document.dispose();
        await vi.advanceTimersByTimeAsync(0);

        const join = { hash: 'h1', dirty: false };
        const store = new Map<string, Kept>();
        const tab = await open({ store, join });
        store.set('src/main.ts', first.store.get('src/main.ts')!);
        tab.shared.connected.set(false);
        tab.model.type(0, 'new ');
        if (closed) tab.document.dispose();
        await vi.advanceTimersByTimeAsync(1000);
        expect(tab.shared.text).toBe('new one two three');
        if (!closed) expect(tab.document.conflict.get()?.diskText).toBe('old one two three');

        /** Both are there after a reload: this tab's own text, and the question. */
        const reloaded = await open({ store, join });
        expect(reloaded.document.getText()).toBe('new one two three');
        expect(reloaded.document.conflict.get()?.diskText).toBe('old one two three');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the texts other tabs ask about in the store, and ends a question it has answered', async () => {
    vi.useFakeTimers();
    try {
      const kept = { text: 'waiting', baseHash: 'h-old', time: 0, id: 'closed' };
      const a = await open({ kept });
      const b = await open({ store: a.store });
      await vi.advanceTimersByTimeAsync(3000);
      a.document.loadDisk();
      a.store.set('src/main.ts', { text: 'another', baseHash: null, time: 0 });
      a.shared.connected.set(false);
      a.model.type(0, 'a');
      await vi.advanceTimersByTimeAsync(1000);
      /** Only its own typing: neither what it answered nor what another tab asks. */
      expect(a.document.conflict.get()).toBeUndefined();
      expect(a.store.get('src/main.ts')).toMatchObject({
        text: 'aone two three',
        asides: [{ text: 'another' }],
      });

      /** Closed without an answer: the one given in the other tab holds. */
      b.document.dispose();
      const reloaded = await open({ store: a.store });
      expect(reloaded.document.getText()).toBe('aone two three');
      expect(reloaded.document.conflict.get()?.diskText).toBe('another');
      reloaded.document.loadDisk();
      expect(reloaded.document.conflict.get()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves what another tab typed offline alone while it asks about a text of its own', async () => {
    vi.useFakeTimers();
    try {
      const a = await open();
      const b = await open({ store: a.store });
      b.shared.connected.set(false);
      b.model.type(0, 'b ');
      await vi.advanceTimersByTimeAsync(1000);
      a.model.type(0, 'a ');
      a.shared.reset('one two three');
      a.document.loadDisk();
      await vi.advanceTimersByTimeAsync(3000);
      expect(a.document.conflict.get()).toBeUndefined();
      expect(a.store.get('src/main.ts')).toMatchObject({ text: 'b one two three' });
      expect(a.store.get('src/main.ts')?.asides).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops asking about a text once the doc has it, in every tab', async () => {
    vi.useFakeTimers();
    try {
      const b = await open();
      b.shared.dirty.set(true);
      b.shared.connected.set(false);
      b.model.type(0, 'b ');
      await vi.advanceTimersByTimeAsync(1000);
      const a = await open({ store: b.store, join: { hash: 'h0', dirty: true } });
      expect(a.document.conflict.get()?.diskText).toBe('b one two three');
      await vi.advanceTimersByTimeAsync(3000);

      /** B is back, and types on: A gets it all. */
      b.shared.connected.set(true);
      b.model.type(0, 'more ');
      a.shared.merge(b.shared.copy());
      await vi.advanceTimersByTimeAsync(3000);
      expect(a.document.getText()).toBe('more b one two three');
      expect(a.document.conflict.get()).toBeUndefined();
      b.shared.connected.set(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(b.document.conflict.get()).toBeUndefined();
      expect(b.store.get('src/main.ts')?.asides).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what was typed offline when its tab is reopened offline and a question answered', async () => {
    const kept = await open();
    kept.shared.connected.set(false);
    kept.model.type(0, 'typed ');
    kept.document.dispose();
    await Promise.resolve();
    const typed = kept.store.get('src/main.ts')!;
    kept.store.set('src/main.ts', { ...typed, asides: [{ text: 'waiting' }] });
    const again = await open({
      store: kept.store,
      /** The lease lingers after a close: same doc, still offline. */
      reading: (shared) => {
        shared.merge(kept.shared.copy());
        shared.connected.set(false);
      },
    });
    again.document.loadDisk();
    await Promise.resolve();
    expect(kept.store.get('src/main.ts')).toMatchObject({ text: 'typed one two three' });
    expect(kept.store.get('src/main.ts')?.asides).toBeUndefined();
  });

  it('keeps what a reopened doc holds unsent, whatever the store says of it', async () => {
    const waiting = { text: 'waiting', baseHash: null, time: 0 };
    for (const connected of [false, true]) {
      const first = await open();
      first.shared.connected.set(false);
      first.shared.dirty.set(true);
      first.model.type(0, 'typed ');
      const copy = first.shared.copy();
      first.document.dispose();
      /** Offline: another tab made a question of what was typed. Connected: it is as typed. */
      if (connected) await Promise.resolve();
      const typed = { text: 'typed one two three', copy } as unknown as Kept;
      first.store.set('src/main.ts', {
        ...(connected ? { ...typed, baseHash: 'h0', time: 0, id: 'first' } : waiting),
        asides: connected ? [{ text: 'waiting' }] : [typed],
      });
      const again = await open({
        store: first.store,
        reading: (shared) => {
          shared.merge(copy);
          shared.dirty.set(true);
          shared.connected.set(connected);
        },
      });
      again.shared.connected.set(false);
      again.document.loadDisk();
      await Promise.resolve();
      expect(first.store.get('src/main.ts')).toMatchObject({ text: 'typed one two three' });
      expect(first.store.get('src/main.ts')?.asides).toBeUndefined();
    }
  });

  it('keeps the text of another tab when the doc closes before the store answers', async () => {
    const other = await open();
    other.shared.connected.set(false);
    other.model.type(0, 'other ');
    other.document.dispose();
    await Promise.resolve();
    const { model, shared, store } = await open();
    shared.connected.set(false);
    shared.dirty.set(true);
    store.set('src/main.ts', other.store.get('src/main.ts')!);
    vi.spyOn(shared.lease.document, 'merge').mockReturnValue(false);
    vi.useFakeTimers();
    try {
      model.type(0, 'mine ');
      await vi.advanceTimersByTimeAsync(1000);
    } finally {
      vi.useRealTimers();
    }
    for (const word of ['other ', 'mine ']) expect(store.get('src/main.ts')?.text).toContain(word);
  });

  it('leaves the entry of a tab that does not share the file alone', async () => {
    vi.useFakeTimers();
    try {
      const { store } = await open();
      const entry = { text: 'unshared', baseHash: 'h0', time: 0 };
      store.set('src/main.ts', entry);
      await vi.advanceTimersByTimeAsync(3000);
      expect(store.get('src/main.ts')).toEqual(entry);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still asks after a revert', async () => {
    const { document } = await open({ kept: { text: 'waiting', baseHash: 'h-old', time: 0 } });
    await document.revert();
    expect(document.getText()).toBe('disk text');
    expect(document.conflict.get()?.diskText).toBe('waiting');
  });

  it('keeps what is typed offline while a kept text waits for an answer', async () => {
    vi.useFakeTimers();
    try {
      const { document, shared, model, store } = await open({
        kept: { text: 'waiting', baseHash: 'h-old', time: 0 },
      });
      shared.connected.set(false);
      model.type(0, 'typed ');
      await vi.advanceTimersByTimeAsync(1000);

      const reloaded = await open({ store });
      expect(reloaded.document.getText()).toBe('typed one two three');
      expect(reloaded.document.conflict.get()?.diskText).toBe('waiting');

      /** The server has what was typed: only the question is left to keep. */
      shared.connected.set(true);
      await vi.advanceTimersByTimeAsync(3000);
      document.loadDisk();
      reloaded.document.loadDisk();
      await vi.advanceTimersByTimeAsync(3000);
      expect(store.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the text chosen while the server is away', async () => {
    const { document, shared, store } = await open({
      kept: { text: 'mine', baseHash: 'h-old', time: 0 },
    });
    shared.connected.set(false);
    document.keepMine();
    await Promise.resolve();
    expect(store.get('src/main.ts')).toMatchObject({ text: 'mine', baseHash: 'h0' });
    expect(store.get('src/main.ts')?.asides).toBeUndefined();
  });

  it('asks for each text set aside in turn, and keeps them all until then', async () => {
    const { document, shared, model, store } = await open({
      kept: { text: 'first', baseHash: 'h-old', time: 0 },
    });
    model.type(0, 'second ');
    shared.reset('theirs');
    await Promise.resolve();
    const reloaded = await open({ store, text: 'theirs' });
    for (const each of [document, reloaded.document]) {
      expect(each.conflict.get()?.diskText).toBe('first');
      each.loadDisk();
      expect(each.conflict.get()?.diskText).toBe('second one two three');
      await expect(each.save()).rejects.toThrow('choose one first');
      each.keepMine();
      expect(each.getText()).toBe('second one two three');
      expect(each.conflict.get()).toBeUndefined();
    }
  });

  it('asks for the waiting text and for what was typed since, after a rename to another doc', async () => {
    const old = await open({ kept: { text: 'waiting', baseHash: null, time: 0 } });
    old.shared.dirty.set(true);
    old.model.type(0, 'typed ');
    const next = await open({ generation: 'g2' });
    next.document.takeOver(old.document);
    expect(next.document.conflict.get()?.diskText).toBe('waiting');
    next.document.loadDisk();
    expect(next.document.conflict.get()?.diskText).toBe('typed one two three');
    await Promise.resolve();
    /** Nothing stays under the old path. */
    expect(old.store.size).toBe(0);
    expect(next.store.get('src/main.ts')?.text).toBe('typed one two three');
  });

  it('stops the save when a text is set aside during the actions on save', async () => {
    const { document, shared, model, host } = await open();
    model.type(0, 'a');
    vi.mocked(host.beforeSave).mockImplementationOnce(async () => shared.reset('theirs'));
    await expect(document.save()).rejects.toThrow('choose one first');
    expect(shared.save).not.toHaveBeenCalled();
  });

  it('drops the kept text of a deleted file once it is saved again', async () => {
    const { document, shared, model, store, files } = await open();
    shared.dirty.set(true);
    shared.connected.set(false);
    model.type(0, 'a');
    document.dispose();
    const again = await open({ store });
    expect(store.size).toBe(1);
    again.shared.dirty.set(true);
    files.disk = null;
    again.files.disk = null;
    again.shared.delete();
    again.document.keepMine();
    await again.document.save();
    await Promise.resolve();
    expect(store.size).toBe(0);
  });

  it('does not drop a text set aside while a save was under way', async () => {
    const { document, shared, store } = await open();
    let saved = () => {};
    shared.save.mockImplementationOnce(() => new Promise<void>((resolve) => (saved = resolve)));
    const saving = document.save();
    await vi.waitFor(() => expect(shared.save).toHaveBeenCalled());
    shared.reset('another text');
    saved();
    await saving;
    await Promise.resolve();
    expect(store.get('src/main.ts')?.text).toBe('one two three');
  });

  it('leaves the text of a deleted file alone when the file is shared again', async () => {
    const { document, shared, model } = await open();
    shared.dirty.set(true);
    shared.connected.set(false);
    await document.onDiskChange(true);
    model.type(0, 'since ');
    shared.reset('restored');
    shared.remote([{ start: 0, end: 0, text: 'theirs ' }]);
    expect(document.getText()).toBe('since one two three');
    expect(document.conflict.get()).toEqual({ diskText: null, diskHash: null });
  });

  it('refuses to save while not connected, instead of waiting without a word', async () => {
    const { document, shared, host } = await open();
    shared.connected.set(false);
    await expect(document.save()).rejects.toThrow(/cannot be reached/);
    expect(host.beforeSave).not.toHaveBeenCalled();
    expect(shared.save).not.toHaveBeenCalled();
  });

  it('keeps the text of a deleted file with unsaved changes, and saving writes it again', async () => {
    const { document, shared, model, writes, files } = await open();
    shared.dirty.set(true);
    files.disk = null;
    shared.delete();
    expect(document.conflict.get()).toEqual({ diskText: null, diskHash: null });
    expect(document.shared).toBe(false);
    await expect(document.save()).rejects.toThrow('changed on disk');
    document.keepMine();
    await document.save();
    expect(writes).toEqual([{ text: 'one two three', hash: null }]);
    expect(document.dirty.get()).toBe(false);

    model.type(0, 'a');
    await document.save();
    expect(writes[1]).toEqual({ text: 'aone two three', hash: 'h-1' });

    /** Someone else wrote it since: the save fails, never overwriting their change unseen. */
    files.disk = { text: 'theirs', hash: 'h-theirs' };
    model.type(0, 'b');
    await expect(document.save()).rejects.toThrow('CONFLICT');
    expect(files.disk.text).toBe('theirs');
    expect(document.conflict.get()).toEqual({ diskText: 'theirs', diskHash: 'h-theirs' });
    document.keepMine();
    await document.save();
    expect(files.disk.text).toBe('baone two three');
  });

  it('asks before replacing a deleted file that is back on disk', async () => {
    const { document, shared, model, writes, files } = await open();
    shared.delete();
    files.disk = { text: 'restored', hash: 'h-back' };
    model.type(0, 'a');
    await expect(document.save()).rejects.toThrow('back on disk');
    expect(document.conflict.get()).toEqual({ diskText: 'restored', diskHash: 'h-back' });
    expect(writes).toEqual([]);

    document.keepMine();
    await document.save();
    expect(writes).toEqual([{ text: 'aone two three', hash: 'h-back' }]);
  });

  it('reverts a detached tab to the file back on disk, and saves over it', async () => {
    const { document, shared, model, files } = await open();
    shared.delete();
    files.disk = { text: 'restored', hash: 'h-back' };
    await document.revert();
    expect(model.getValue()).toBe('restored');
    expect(document.dirty.get()).toBe(false);
    model.type(0, 'a');
    await document.save();
    expect(files.disk.text).toBe('arestored');
  });

  it('takes the text back on disk when asked', async () => {
    const { document, shared, model, files } = await open();
    shared.delete();
    files.disk = { text: 'restored', hash: 'h-back' };
    model.type(0, 'a');
    await expect(document.save()).rejects.toThrow('back on disk');
    document.loadDisk();
    expect(model.getValue()).toBe('restored');
    expect(document.dirty.get()).toBe(false);
  });

  it('replaces the whole text by the changed lines, leaving the others to whoever types there', async () => {
    const { document, shared } = await open({ text: 'one\ntwo\nthree\n' });
    document.replaceAll('ONE\ntwo\nTHREE\n');
    expect(shared.sent.flat().sort((a, b) => a.start - b.start)).toEqual([
      { start: 0, end: 3, text: 'ONE' },
      { start: 8, end: 13, text: 'THREE' },
    ]);
    expect(shared.text).toBe('ONE\ntwo\nTHREE\n');
  });

  it('turns mixed line endings into LF by deleting CRs only, which two tabs can do at once', async () => {
    const { shared, model } = await open({ text: 'a\r\nb\nc\r\n' });
    expect(shared.sent).toEqual([
      [
        { start: 1, end: 2, text: '' },
        { start: 6, end: 7, text: '' },
      ],
    ]);
    expect(shared.text).toBe('a\nb\nc\n');
    expect(model.getValue()).toBe('a\nb\nc\n');
  });
});
