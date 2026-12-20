import { describe, expect, it, vi } from 'vitest';

import type { DocumentHost } from '../../src/document/editor-document.type';
import { SharedEditorDocument } from '../../src/document/shared-editor-document';
import { fakeEditor, fakeMonaco, fakeShared, textModel } from '../fixtures/fake-shared';

vi.mock('../../src/monaco/monaco', () => ({ uriOf: (path: string) => path }));

type Kept = { text: string; baseHash: string | null; time: number };

/** A file open on its shared doc, with what the browser kept of an earlier session. */
const open = async (
  options: { text?: string; kept?: Kept; join?: { hash: string; dirty: boolean } } = {},
) => {
  const text = options.text ?? 'one two three';
  const shared = fakeShared(text, options.join);
  const model = textModel(text);
  const monaco = fakeMonaco(model);
  const store = new Map<string, Kept>(options.kept ? [['src/main.ts', options.kept]] : []);
  const writes: { text: string; hash: string | null }[] = [];
  const host = {
    monaco,
    unsaved: {
      get: async (path: string) => store.get(path),
      set: async (path: string, value: Kept) => void store.set(path, value),
      delete: async (path: string) => void store.delete(path),
    },
    beforeSave: vi.fn(async () => undefined),
    backend: {
      read: async () => ({ text: 'disk text', hash: 'h-disk' }),
      write: async (_path: string, written: string, hash: string | null) => {
        writes.push({ text: written, hash });
        return { hash: 'h-new' };
      },
    },
  } as unknown as DocumentHost;
  const document = await SharedEditorDocument.open(host, 'src/main.ts', shared.lease);
  return { document, shared, model, monaco, store, writes, host };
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
    expect(store.size).toBe(0);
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

  it('keeps the text of a deleted file with unsaved changes, and saving writes it again', async () => {
    const { document, shared, writes } = await open();
    shared.dirty.set(true);
    shared.delete();
    expect(document.conflict.get()).toEqual({ diskText: null, diskHash: null });
    expect(document.shared).toBe(false);
    await expect(document.save()).rejects.toThrow('deleted on disk');
    document.keepMine();
    await document.save();
    expect(writes).toEqual([{ text: 'one two three', hash: null }]);
    expect(document.dirty.get()).toBe(false);
  });

  it('replaces the whole text by the smallest edit', async () => {
    const { document, shared } = await open();
    document.replaceAll('one 2 three');
    expect(shared.sent).toEqual([[{ start: 4, end: 7, text: '2' }]]);
  });
});
