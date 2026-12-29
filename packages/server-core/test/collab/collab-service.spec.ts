import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';

import {
  COLLAB_TEXT,
  CollabContract,
  FsContract,
  ProjectsContract,
} from '@nanoforge-dev/editor-protocol';
import { type RpcClient, RpcError } from '@nanoforge-dev/editor-rpc';

import { DocStore } from '../../src/collab/doc-store';
import { loadEnv } from '../../src/env/load-env';
import { createEditorServer } from '../../src/server/create-editor-server';
import type { EditorServer, EditorServerOptions } from '../../src/server/editor-server.type';
import { CollabTab, createLoopbackClient, disconnect, until } from '../../src/testing';

/** Retried: a server that stopped may still be writing its file hashes in `DATA_DIR`. */
const REMOVE = { recursive: true, force: true, maxRetries: 20, retryDelay: 20 };

let root: string;
let workspace: string;
let dataDir: string;
let editor: EditorServer;
const clients: RpcClient[] = [];

const start = (
  extra: Record<string, string> = {},
  options: Pick<EditorServerOptions, 'fetch' | 'sharedEditing'> = {},
) => {
  editor = createEditorServer({
    env: loadEnv({ NODE_ENV: 'test', FS_ROOT: workspace, DATA_DIR: dataDir, ...extra }, workspace),
    version: '0.0.0-test',
    ...options,
  });
};

const connect = (cookies: string | (() => string) = '') => {
  const client = createLoopbackClient(editor, cookies);
  clients.push(client);
  return client;
};

const stop = () => {
  for (const client of clients.splice(0)) client.dispose();
  editor.dispose();
};

const file = (path = 'main.ts') => join(workspace, 'pong', path);
const open = async (client: RpcClient, path = 'pong') =>
  (await client.api(ProjectsContract).open({ path })).id;

/** A session with the file open and the first handshake done. */
const tab = async (client: RpcClient, project: string, path = 'main.ts') => {
  const joined = new CollabTab(client, project, path);
  await joined.ready();
  return joined;
};

const watched = async (project: string) => {
  for (const id of editor.projects.openIds)
    if (id === project) await editor.projects.get({ mode: 'OFFLINE' } as never, id).watcher.ready;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nf-collab-'));
  workspace = join(root, 'projects');
  dataDir = join(root, 'data');
  mkdirSync(join(workspace, 'pong/src'), { recursive: true });
  mkdirSync(join(workspace, 'other'));
  for (const name of ['pong', 'other'])
    writeFileSync(join(workspace, name, 'package.json'), JSON.stringify({ name }));
  writeFileSync(file(), 'one\ntwo\nthree\n');
});

afterEach(() => {
  stop();
  rmSync(root, REMOVE);
});

describe('shared docs of a local editor', () => {
  beforeEach(() => start());

  /** Two sessions with `main.ts` open. */
  const two = async () => {
    const [first, second] = [connect(), connect()];
    const project = await open(first);
    await open(second);
    await watched(project);
    const a = await tab(first, project);
    const b = await tab(second, project);
    return { project, first, second, a, b };
  };

  it('relays the updates of each session to the others, with their author', async () => {
    const { a, b } = await two();
    expect(a.text).toBe('one\ntwo\nthree\n');
    a.insert(0, 'zero\n');
    await until(() => b.text.startsWith('zero'));
    b.replace('three', 'THREE');
    await until(() => a.text.includes('THREE'));
    expect(a.text).toBe(b.text);
    const [update] = b.of('update');
    expect(Object.keys(update!.author!).sort()).toEqual(['id', 'name']);
    expect(update!.author!.id).toBe('local');
    expect(readFileSync(file(), 'utf8')).toBe('one\ntwo\nthree\n');
  });

  it('passes the label of an operation on, with the author it stamps itself', async () => {
    const { a, b } = await two();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(a.doc));
    doc.getText(COLLAB_TEXT).insert(0, 'zero\n');
    const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(a.doc));
    const operation = { label: 'Format', author: { id: 'mallory', name: 'Mallory' } };
    a.send({ type: 'update', update, operation });
    await until(() => b.text.startsWith('zero'));
    expect(b.of('update')[0]).toMatchObject({
      author: { id: 'local' },
      operation: { label: 'Format' },
    });
    expect(Object.keys(b.of('update')[0]!.operation!)).toEqual(['label']);
    a.insert(0, 'typed\n');
    await until(() => b.text.includes('typed'));
    expect(b.of('update')[1]).not.toHaveProperty('operation');
  });

  it('names who has a file open, at a path or under it, never the one who asks', async () => {
    const { project, first, second, b } = await two();
    const ask = (client: RpcClient, ...paths: string[]) =>
      client.api(CollabContract).openElsewhere({ project, paths });
    const [open] = await ask(first, 'main.ts');
    expect(open).toMatchObject({ path: 'main.ts', users: [{ id: 'local' }] });
    expect(await ask(first, 'main.tsx', 'src')).toEqual([]);
    b.close();
    await expect.poll(() => ask(first, 'main.ts')).toEqual([]);
    expect(await ask(second, 'main.ts')).toHaveLength(1);

    writeFileSync(file('src/a.ts'), 'a');
    const inner = await tab(second, project, 'src/a.ts');
    expect(await ask(first, 'src')).toMatchObject([{ path: 'src/a.ts' }]);
    inner.close();
  });

  it('merges edits made while disconnected', async () => {
    const { first, a, b } = await two();
    disconnect(first);
    a.insert(0, 'offline\n');
    b.replace('three', 'THREE');
    await until(() => a.of('sync').length === 2);
    await until(() => b.text.includes('offline'));
    expect(a.text).toBe('offline\none\ntwo\nTHREE\n');
    expect(b.text).toBe(a.text);
  });

  it('writes the merged text once, and does not take it for a disk change', async () => {
    const { project, a, b } = await two();
    const { fs, watcher } = editor.projects.get({ mode: 'OFFLINE' } as never, project);
    const write = vi.spyOn(fs, 'write');
    const seen: string[] = [];
    watcher.onDidChange((changes) => seen.push(...changes.map(({ path }) => path)));
    a.insert(0, 'a\n');
    b.insert(b.text.length, 'b\n');
    await until(() => a.text === b.text && a.text.includes('b\n'));
    const [one, other] = await Promise.all([a.save(), b.save()]);
    expect(readFileSync(file(), 'utf8')).toBe('a\none\ntwo\nthree\nb\n');
    expect(write).toHaveBeenCalledTimes(1);
    expect(one).toMatchObject({ type: 'saved', author: { id: 'local' } });
    expect(other).toMatchObject({ type: 'saved', hash: (one as { hash: string }).hash });
    await until(() => seen.includes('main.ts'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([...a.of('merged'), ...b.of('merged')]).toEqual([]);
    expect(a.of('update').every(({ author }) => author)).toBe(true);
    expect(a.of('saved').every(({ author }) => author)).toBe(true);
  });

  it('merges a disk change into unsaved edits, and tells the sessions', async () => {
    const { a, b } = await two();
    a.replace('one', 'one, unsaved');
    await until(() => b.text.includes('unsaved'));
    writeFileSync(file(), 'one\ntwo\nthree, on disk\n');
    await until(() => a.of('merged').length && b.of('merged').length);
    expect(a.text).toBe('one, unsaved\ntwo\nthree, on disk\n');
    expect(b.text).toBe(a.text);
    expect(a.of('update').at(-1)!.author).toBeNull();
    await a.save();
    expect(readFileSync(file(), 'utf8')).toBe('one, unsaved\ntwo\nthree, on disk\n');
  });

  it('merges a disk change the watcher has not told yet before it saves', async () => {
    const { a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    writeFileSync(file(), 'one\ntwo\nthree\nfour\n');
    expect((await a.save()).type).toBe('saved');
    expect(readFileSync(file(), 'utf8')).toBe('unsaved\none\ntwo\nthree\nfour\n');
  });

  it('saves even when the tab closes right after asking', async () => {
    const { a, b } = await two();
    b.close();
    a.insert(0, 'last words\n');
    a.send({ type: 'save', request: 1 });
    a.close();
    await until(() => readFileSync(file(), 'utf8').startsWith('last words'));
  });

  it('keeps unsaved text over a restart, and over the last tab closing', async () => {
    const { a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    const { generation } = a;
    stop();
    start();
    const client = connect();
    const again = await tab(client, await open(client));
    expect(again.text).toBe('unsaved\none\ntwo\nthree\n');
    expect(again.generation).toBe(generation);
    expect(again.of('welcome')[0]!.dirty).toBe(true);
    expect(readFileSync(file(), 'utf8')).toBe('one\ntwo\nthree\n');
  });

  it('gives a new generation when DATA_DIR was wiped, and refuses the old doc', async () => {
    const { a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    const { generation, doc } = a;
    stop();
    rmSync(dataDir, REMOVE);
    start();
    const client = connect();
    const again = await tab(client, await open(client));
    expect(again.generation).not.toBe(generation);
    expect(again.text).toBe('one\ntwo\nthree\n');
    again.raw({
      type: 'update',
      generation: generation!,
      update: Y.encodeStateAsUpdate(doc),
    });
    await until(() => again.error);
    expect(again.error).toMatchObject({ code: 'CONFLICT' });
    expect((await tab(client, await open(client))).text).toBe('one\ntwo\nthree\n');
  });

  it('starts a new generation over a stored doc it cannot read, and keeps that file', async () => {
    const { a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    const { generation } = a;
    stop();
    const [project] = readdirSync(join(dataDir, 'collab'));
    const docs = join(dataDir, 'collab', project!, 'docs');
    writeFileSync(join(docs, 'f-main.ts'), 'broken');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    start();
    const client = connect();
    const again = await tab(client, await open(client));
    expect(again.generation).not.toBe(generation);
    expect(again.text).toBe('one\ntwo\nthree\n');
    expect(readFileSync(join(docs, 'b-main.ts'), 'utf8')).toBe('broken');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it.each([
    ['does not decode', [1, 2, 3]],
    ['Yjs takes in part', [2, 1, 7, 0, 0x84, 8, 0, 1, 120, 1, 8, 0, 0x84, 7, 0, 1, 121, 0]],
  ])('removes a session that sends what %s, and only it', async (_name, bytes) => {
    const { a, b, second } = await two();
    a.send({ type: 'update', update: new Uint8Array(bytes) });
    await until(() => a.error);
    expect(a.error).toMatchObject({ code: 'BAD_REQUEST' });
    b.insert(0, 'still here\n');
    const other = await tab(second, await open(second));
    expect(other.text).toContain('still here');
    expect(b.error).toBeUndefined();
  });

  it.each([
    ['an edit', 'append'],
    ['a disk change', 'write'],
  ] as const)('never leaves a session behind when %s cannot be stored', async (_name, method) => {
    const { project, first, second, a, b } = await two();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fail = vi.spyOn(DocStore.prototype, method).mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    if (method === 'append') a.insert(0, 'edit\n');
    else writeFileSync(file(), 'one\ntwo\nthree\nedit\n');
    await until(() => a.error && b.error);
    fail.mockRestore();
    error.mockRestore();
    expect(b.error).toMatchObject({ code: 'UNAVAILABLE' });
    /** Their docs join again, as a client does. */
    const again = new CollabTab(first, project, 'main.ts', a.doc);
    const other = new CollabTab(second, project, 'main.ts', b.doc);
    await until(() => again.text.includes('edit') && again.text === other.text);
    expect(again.generation).toBe(a.generation);
  });

  it('relays nothing of an update it refuses', async () => {
    const { first, project, a, b } = await two();
    const fits = Y.encodeStateAsUpdate(a.doc);
    const gap = new Y.Doc();
    gap.getText('text').insert(0, 'x');
    const before = Y.encodeStateVector(gap);
    gap.getText('text').insert(1, 'y');
    const mine = new Y.Doc();
    Y.applyUpdate(mine, fits);
    mine.getText('text').insert(0, 'HIDDEN\n');
    a.send({
      type: 'update',
      update: Y.mergeUpdates([Y.encodeStateAsUpdate(mine), Y.encodeStateAsUpdate(gap, before)]),
    });
    await until(() => a.error);
    expect(a.error).toMatchObject({ code: 'BAD_REQUEST' });
    expect(b.error).toBeUndefined();
    expect((await tab(first, project)).text).toBe('one\ntwo\nthree\n');
  });

  it('keeps the unsaved text of docs that cannot follow a rename, a delete or a restore', async () => {
    const { project, first, a } = await two();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fail = () =>
      vi.spyOn(DocStore.prototype, 'move').mockImplementationOnce(() => {
        throw new Error('EIO');
      });
    const fs = first.api(FsContract);
    const kept = async () =>
      (await first.api(CollabContract).unsavedTexts({ project })).map(({ path }) => path).sort();
    a.insert(0, 'unsaved\n');
    fail();
    await fs.rename({ project, from: 'main.ts', to: 'src/a.ts' });
    expect(await kept()).toEqual(['src/a.ts']);

    const moved = await tab(first, project, 'src/a.ts');
    moved.insert(0, 'again\n');
    const { trashPath } = await fs.delete({ project, path: 'src/a.ts' });
    fail();
    await fs.restore({ project, trashPath, path: 'b.ts' });
    expect(await kept()).toEqual(['b.ts', 'src/a.ts']);

    const last = await tab(first, project, 'b.ts');
    last.insert(0, 'last\n');
    fail();
    await fs.delete({ project, path: 'b.ts' });
    expect(await kept()).toEqual(['b.ts', 'b.ts', 'src/a.ts']);

    /** The text a rename replaces can't be kept: it stays with its doc. */
    writeFileSync(file('c.ts'), 'c\n');
    writeFileSync(file('d.ts'), 'd\n');
    const replaced = await tab(first, project, 'c.ts');
    replaced.insert(0, 'precious\n');
    vi.spyOn(DocStore.prototype, 'keepUnsaved').mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    await fs.rename({ project, from: 'd.ts', to: 'c.ts', overwrite: true });
    expect((await tab(first, project, 'c.ts')).text).toContain('precious');
    vi.restoreAllMocks();
    error.mockRestore();
  });

  it('lists the kept texts when a file took the place of a folder', async () => {
    const client = connect();
    const project = await open(client);
    await watched(project);
    writeFileSync(file('src/a.ts'), 'a\n');
    const a = await tab(client, project, 'src/a.ts');
    a.insert(0, 'unsaved\n');
    a.close();
    rmSync(file('src'), { recursive: true });
    writeFileSync(file('src'), 'a file now');
    const kept = () => client.api(CollabContract).unsavedTexts({ project });
    expect(await kept()).toMatchObject([{ path: 'src/a.ts' }]);

    /** And the other way round. */
    const main = await tab(client, project);
    main.insert(0, 'unsaved\n');
    main.close();
    rmSync(file());
    mkdirSync(file());
    expect((await kept()).map(({ path }) => path).sort()).toEqual(['main.ts', 'src/a.ts']);
  });

  it('keeps unsaved text after a save that failed, when the same formatting is pulled', async () => {
    const { project, first, a, b } = await two();
    const formatted = 'ONE;\nTWO;\nTHREE;\n';
    a.replace('one\ntwo\nthree\n', `${formatted}typed\n`);
    const { fs } = editor.projects.get({ mode: 'OFFLINE' } as never, project);
    const write = vi.spyOn(fs, 'write').mockRejectedValue(new RpcError('FORBIDDEN', 'Read only'));
    expect(await a.save()).toMatchObject({ type: 'save-failed', code: 'FORBIDDEN' });
    write.mockRestore();
    a.close();
    b.close();
    await first.api(CollabContract).unsavedTexts({ project });
    writeFileSync(file(), formatted);
    expect((await tab(first, project)).text).toContain('typed');
  });

  it('stores a save it could not store before the last tab leaves', async () => {
    const { project, first, a, b } = await two();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const write = vi.spyOn(DocStore.prototype, 'write').mockImplementation(() => {
      throw new Error('ENOSPC');
    });
    a.insert(0, 'saved\n');
    expect((await a.save()).type).toBe('saved');
    write.mockRestore();
    a.close();
    b.close();
    await first.api(CollabContract).unsavedTexts({ project });
    writeFileSync(file(), 'saved\none\ntwo\nthree\npulled\n');
    const again = await tab(first, project);
    expect(again.text).toBe('saved\none\ntwo\nthree\npulled\n');
    error.mockRestore();
  });

  it('refuses messages too large or too fast', async () => {
    const { a, b } = await two();
    a.insert(0, 'x'.repeat(4 * 1024 * 1024));
    await until(() => a.error);
    expect(a.error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    for (let i = 0; i < 2000 && !b.error; i++) b.insert(0, 'y');
    await until(() => b.error);
    expect(b.error).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('shares text files the project may write, nothing else', async () => {
    const client = connect();
    const project = await open(client);
    writeFileSync(file('logo.png'), new Uint8Array([0x89, 0x50, 0xff, 0xfe]));
    writeFileSync(file('big.ts'), 'x'.repeat(9 * 1024 * 1024));
    mkdirSync(file('nf_modules'));
    writeFileSync(file('nf_modules/a.ts'), '');
    for (const [path, code] of [
      ['logo.png', 'BAD_REQUEST'],
      ['src', 'BAD_REQUEST'],
      ['big.ts', 'PAYLOAD_TOO_LARGE'],
      ['nf_modules/a.ts', 'FORBIDDEN'],
      ['.git/config', 'FORBIDDEN'],
      ['missing.ts', 'NOT_FOUND'],
    ])
      expect((await tab(client, project, path!)).error, path).toMatchObject({ code });
  });

  it('keeps the bytes of the file: a byte order mark and CRLF', async () => {
    writeFileSync(file(), '\uFEFFone\r\ntwo\r\n');
    const client = connect();
    const a = await tab(client, await open(client));
    a.insert(a.text.length, 'three\r\n');
    await a.save();
    expect(readFileSync(file(), 'utf8')).toBe('\uFEFFone\r\ntwo\r\nthree\r\n');
  });

  it('moves a doc with its file, unsaved text and generation included', async () => {
    const { project, first, second, a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    const fs = first.api(FsContract);
    await fs.rename({ project, from: 'main.ts', to: 'src/game.ts' });
    await fs.rename({ project, from: 'src', to: 'lib' });
    await until(() => a.ended && b.ended);
    expect(b.of('moved')).toEqual([
      { type: 'moved', path: 'src/game.ts', author: expect.objectContaining({ id: 'local' }) },
    ]);
    const moved = await tab(second, project, 'lib/game.ts');
    expect(moved.text).toBe('unsaved\none\ntwo\nthree\n');
    expect(moved.generation).toBe(a.generation);
    await moved.save();
    expect(readFileSync(file('lib/game.ts'), 'utf8')).toContain('unsaved');
    expect(existsSync(file())).toBe(false);
  });

  it('closes the doc a rename replaces, keeping its unsaved text', async () => {
    const { project, first, a } = await two();
    a.insert(0, 'unsaved\n');
    writeFileSync(file('other.ts'), 'other\n');
    const other = await tab(first, project, 'other.ts');
    expect(a.error).toBeUndefined();
    await first
      .api(FsContract)
      .rename({ project, from: 'other.ts', to: 'main.ts', overwrite: true });
    await until(() => a.ended && other.ended);
    expect(a.of('deleted')).toHaveLength(1);
    expect(other.of('moved')).toHaveLength(1);
    expect((await tab(first, project)).text).toBe('other\n');
    expect(await first.api(CollabContract).unsavedTexts({ project })).toMatchObject([
      { path: 'main.ts' },
    ]);
  });

  it('closes a deleted doc for everyone; undoing the delete brings its unsaved text back', async () => {
    const { project, first, second, a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    const fs = first.api(FsContract);
    const { trashPath } = await fs.delete({ project, path: 'main.ts' });
    await until(() => a.ended && b.ended);
    expect(b.of('deleted')).toMatchObject([{ author: { id: 'local' } }]);
    expect((await tab(second, project)).error).toMatchObject({ code: 'NOT_FOUND' });
    await fs.restore({ project, trashPath, path: 'main.ts' });
    expect(readFileSync(file(), 'utf8')).toBe('one\ntwo\nthree\n');
    const back = await tab(second, project);
    expect(back.text).toBe('unsaved\none\ntwo\nthree\n');
    expect(back.generation).toBe(a.generation);
  });

  it('keeps the unsaved text of a file deleted on disk, to bring back', async () => {
    const { project, first, a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    rmSync(file());
    await until(() => a.ended && b.ended);
    expect(b.of('deleted')).toEqual([{ type: 'deleted', author: null }]);
    const collab = first.api(CollabContract);
    const [kept] = await collab.unsavedTexts({ project });
    expect(kept).toMatchObject({ path: 'main.ts' });
    await collab.recoverText({ project, id: kept!.id });
    expect(readFileSync(file(), 'utf8')).toBe('unsaved\none\ntwo\nthree\n');
    expect(await collab.unsavedTexts({ project })).toEqual([]);
    await expect(collab.recoverText({ project, id: kept!.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('keeps the unsaved text of a file deleted on disk while nobody had it open', async () => {
    const { project, first, a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    a.close();
    b.close();
    rmSync(file());
    expect(await first.api(CollabContract).unsavedTexts({ project })).toMatchObject([
      { path: 'main.ts' },
    ]);
  });

  it('does not close a doc whose file is being replaced on disk', async () => {
    const { a, b } = await two();
    renameSync(file(), file('main.ts.bak'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    writeFileSync(file(), 'one\ntwo\nthree\nfour\n');
    await until(() => a.of('merged').length);
    expect(a.ended || b.ended).toBe(false);
    expect(a.text).toBe('one\ntwo\nthree\nfour\n');
  });

  it('survives the folder being trusted: the project closes, the docs come back', async () => {
    const { project, first, a, b } = await two();
    a.insert(0, 'unsaved\n');
    await until(() => b.text.includes('unsaved'));
    await first.api(ProjectsContract).trust({ id: project });
    await until(() => a.error && b.error);
    expect(a.error).toMatchObject({ code: 'UNAVAILABLE' });
    await open(first);
    expect((await tab(first, project)).text).toContain('unsaved');
  });

  it('leaves files alone that nobody shares', async () => {
    const client = connect();
    const project = await open(client);
    const fs = client.api(FsContract);
    await fs.rename({ project, from: 'main.ts', to: 'a.ts' });
    const { trashPath } = await fs.delete({ project, path: 'a.ts' });
    await fs.restore({ project, trashPath, path: 'b.ts' });
    expect(statSync(file('b.ts')).isFile()).toBe(true);
    await expect(fs.delete({ project, path: 'a.ts' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await client.api(CollabContract).unsavedTexts({ project })).toEqual([]);
  });
});

/** Presence of one tab: its own Yjs awareness, joined to the project's channel. */
const presence = (client: RpcClient, project: string, clientId?: number) => {
  const doc = new Y.Doc();
  if (clientId !== undefined) doc.clientID = clientId;
  const awareness = new Awareness(doc);
  const state: { error?: RpcError; ended?: boolean } = {};
  const subscription = client.subscribe(
    CollabContract,
    'awareness',
    { project },
    ({ update }) => applyAwarenessUpdate(awareness, update, 'server'),
    { onError: (error) => (state.error = error), onEnd: () => (state.ended = true) },
  );
  return {
    awareness,
    state,
    show: (fields: object) => {
      awareness.setLocalState(fields);
      subscription.send({ update: encodeAwarenessUpdate(awareness, [doc.clientID]) });
    },
    send: (update: Uint8Array) => subscription.send({ update }),
    sees: (other: number) =>
      awareness.getStates().get(other) as Record<string, unknown> | undefined,
    close: () => {
      subscription.dispose();
      awareness.destroy();
    },
  };
};

describe('presence', () => {
  beforeEach(() => start());

  it('relays each entry with the user the server knows, until its tab leaves', async () => {
    const [first, second, third] = [connect(), connect(), connect()];
    const project = await open(first);
    const a = presence(first, project);
    const b = presence(second, project);
    /** A round trip: both subscriptions are there. */
    await open(second);
    a.show({ file: 'main.ts', user: { id: 'boss', name: 'Not me' } });
    const entry = await until(() => b.sees(a.awareness.clientID));
    expect(entry).toMatchObject({ file: 'main.ts', user: { id: 'local' } });
    const late = presence(third, project);
    await until(() => late.sees(a.awareness.clientID));
    a.close();
    await until(() => !b.sees(a.awareness.clientID) && !late.sees(a.awareness.clientID));
    expect([...b.awareness.getStates().keys()]).toEqual([b.awareness.clientID]);
    b.close();
    late.close();
  });

  it('greets a tab that is alone, so it knows when its entry gets through', async () => {
    const [first, second] = [connect(), connect()];
    const project = await open(first);
    await open(second);
    const events: Uint8Array[] = [];
    const awareness = new Awareness(new Y.Doc());
    const subscription = first.subscribe(CollabContract, 'awareness', { project }, ({ update }) => {
      events.push(update);
      awareness.setLocalState({ file: 'main.ts' });
      subscription.send({ update: encodeAwarenessUpdate(awareness, [awareness.clientID]) });
    });
    await until(() => events.length);
    const b = presence(second, project);
    expect(await until(() => b.sees(awareness.clientID))).toMatchObject({ file: 'main.ts' });
    subscription.dispose();
    awareness.destroy();
    b.close();
  });

  it('refuses an entry that is not the tab’s own, and what does not decode', async () => {
    const [first, second] = [connect(), connect()];
    const project = await open(first);
    const a = presence(first, project);
    const thief = presence(second, project, a.awareness.clientID);
    const broken = presence(second, project);
    await open(second);
    a.show({ file: 'main.ts' });
    thief.show({ file: 'stolen.ts' });
    broken.send(new Uint8Array([5, 1]));
    await until(() => thief.state.error && broken.state.error);
    expect(thief.state.error).toMatchObject({ code: 'FORBIDDEN' });
    expect(broken.state.error).toMatchObject({ code: 'BAD_REQUEST' });
    expect(a.state.error).toBeUndefined();
    /** The same session on a new connection takes its entry over. */
    const again = presence(first, project, a.awareness.clientID);
    await open(first);
    again.show({ file: 'b.ts' });
    await until(() => a.state.ended);
    expect(again.state.error).toBeUndefined();
    for (const each of [a, thief, broken, again]) each.close();
  });
});

describe('presence entries', () => {
  beforeEach(() => start());

  /** An awareness update: its entries as `[client, clock, state]`. */
  const entries = (...list: [number, number, unknown][]) => {
    const bytes: number[] = [];
    const uint = (value: number) => {
      for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) + 128);
      bytes.push(value);
    };
    uint(list.length);
    for (const [client, clock, state] of list) {
      const json = new TextEncoder().encode(JSON.stringify(state));
      uint(client);
      uint(clock);
      uint(json.length);
      bytes.push(...json);
    }
    return new Uint8Array(bytes);
  };

  it.each([
    ['one client many times', [entries([7, 1, {}], [7, 2, {}], [7, 3, {}])], 'BAD_REQUEST'],
    ['a state that is no object', [entries([7, 1, 'text'])], 'BAD_REQUEST'],
    ['clients without a state', [entries([7, 1, null]), entries([8, 1, null])], 'FORBIDDEN'],
  ])('refuses %s', async (_name, updates, code) => {
    const [first, second] = [connect(), connect()];
    const project = await open(first);
    const a = presence(first, project);
    const b = presence(second, project);
    await open(second);
    for (const update of updates) a.send(update);
    await until(() => a.state.error);
    expect(a.state.error).toMatchObject({ code });
    expect(b.sees(7)).toBeUndefined();
    a.close();
    b.close();
  });
});

describe('shared docs of a hosted editor', () => {
  /** Who each access token is, and the projects the API lets them open. */
  const USERS: Record<string, { id: string; projects: string[] }> = {
    ada: { id: 'user-ada', projects: ['project-1'] },
    bob: { id: 'user-bob', projects: ['project-1', 'project-2'] },
    eve: { id: 'user-eve', projects: ['project-2'] },
  };

  /** A user whose tokens no longer work. */
  let refused = '';

  const api = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const name = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    const user = USERS[name];
    const json = (status: number, body: object) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (!user || name === refused) return json(401, {});
    if (pathname === '/users/me')
      return json(200, { id: user.id, username: name, email: `${name}@nanoforge.test` });
    const id = pathname.split('/').at(-1)!;
    if (!user.projects.includes(id)) return json(404, {});
    return json(200, {
      id,
      code: 'pong',
      name: 'Pong',
      description: '',
      gatewayProjectRegistryUrl: `https://git.test/${id}.git`,
      gatewayProjectRegistryMetadata: { dir: null },
      token: 'git-token',
    });
  }) as typeof globalThis.fetch;

  const cookies = (name: string) => `accessToken=${name}; refreshToken=${name}`;
  const openHosted = async (client: RpcClient, gatewayId = 'project-1') =>
    (await client.api(ProjectsContract).open({ gatewayId })).id;

  const startHosted = (sharedEditing?: boolean) =>
    start(
      {
        PUBLIC_MODE: 'ONLINE',
        API_KEY: 'key',
        API_URL: 'https://api.test',
        SESSION_SECRET: 'x'.repeat(32),
        GIT_PATH: join(root, 'git'),
      },
      { fetch: api, ...(sharedEditing && { sharedEditing }) },
    );

  beforeEach(() => {
    refused = '';
    /** A git that "clones" a project with one file. */
    const git = join(root, 'git');
    writeFileSync(
      git,
      '#!/bin/sh\nfor last; do :; done\nmkdir -p "$last/.git"\necho "{}" > "$last/package.json"\nprintf "one\\n" > "$last/main.ts"\n',
    );
    chmodSync(git, 0o755);
    startHosted(true);
  });

  it('shares nothing unless asked to, and still moves and deletes files', async () => {
    stop();
    startHosted();
    const [ada, eve] = [connect(cookies('ada')), connect(cookies('eve'))];
    const project = await openHosted(ada);
    await openHosted(eve, 'project-2');
    const joined = await tab(ada, project);
    expect(joined.error).toMatchObject({ code: 'FORBIDDEN' });
    const seen = presence(ada, project);
    await until(() => seen.state.error);
    expect(seen.state.error).toMatchObject({ code: 'FORBIDDEN' });
    seen.close();
    let filesError: RpcError | undefined;
    ada.subscribe(CollabContract, 'files', { project }, () => undefined, {
      onError: (error) => (filesError = error),
    });
    expect(await until(() => filesError)).toMatchObject({ code: 'FORBIDDEN' });
    /** Without the grant, the answer does not say that the project is there. */
    expect((await tab(eve, project)).error).toMatchObject({ code: 'NOT_FOUND' });

    const files = ada.api(FsContract);
    await files.rename({ project, from: 'main.ts', to: 'moved.ts', overwrite: false });
    const { trashPath } = await files.delete({ project, path: 'moved.ts' });
    await files.restore({ project, trashPath, path: 'main.ts' });
    expect(await ada.api(CollabContract).unsavedTexts({ project })).toEqual([]);
    expect(existsSync(join(dataDir, 'collab', project, 'docs'))).toBe(false);
  });

  it('stamps each author, and refuses a session without the grant', async () => {
    const [ada, bob, eve] = [
      connect(cookies('ada')),
      connect(cookies('bob')),
      connect(cookies('eve')),
    ];
    const project = await openHosted(ada);
    expect(await openHosted(bob)).toBe(project);
    const other = await openHosted(eve, 'project-2');
    const a = await tab(ada, project);
    const b = await tab(bob, project);
    const elsewhere = await tab(eve, other);
    const refused = await tab(eve, project);
    expect(refused.error).toMatchObject({ code: 'NOT_FOUND' });
    const peeking = presence(eve, project);
    await until(() => peeking.state.error);
    peeking.close();
    await expect(eve.api(CollabContract).unsavedTexts({ project })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    a.insert(0, 'from ada\n');
    await until(() => b.text.includes('from ada'));
    expect(b.of('update').map(({ author }) => author)).toEqual([{ id: 'user-ada', name: 'ada' }]);
    b.insert(0, 'from bob\n');
    await until(() => a.text.includes('from bob'));
    expect(a.of('update').map(({ author }) => author)).toEqual([{ id: 'user-bob', name: 'bob' }]);
    expect(elsewhere.of('update')).toEqual([]);
    expect(elsewhere.text).toBe('one\n');
  });

  it('sends nothing more to a session whose token was refused', async () => {
    const [ada, bob] = [connect(cookies('ada')), connect(cookies('bob'))];
    const project = await openHosted(ada);
    await openHosted(bob);
    const a = await tab(ada, project);
    const b = await tab(bob, project);
    const [hers, his] = [presence(ada, project), presence(bob, project)];
    await openHosted(ada);
    /** The API refuses her tokens, and to refresh them. */
    refused = 'ada';
    await expect(openHosted(ada)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    b.insert(0, 'secret\n');
    his.show({ file: 'secret.ts' });
    await until(() => a.error && hers.state.error);
    expect(a.error).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(a.text).toBe('one\n');
    expect(hers.sees(his.awareness.clientID)).toBeUndefined();
    hers.close();
    his.close();
  });

  it.each([
    ['signs out', ''],
    ['becomes another user', cookies('eve')],
  ])('makes a session that %s leave every channel', async (_name, next) => {
    let current = cookies('ada');
    const ada = connect(() => current);
    const bob = connect(cookies('bob'));
    const project = await openHosted(ada);
    await openHosted(bob);
    const a = await tab(ada, project);
    const b = await tab(bob, project);
    const seen = presence(ada, project);
    await openHosted(ada);
    current = next;
    await ada
      .api(ProjectsContract)
      .recent(null)
      .catch(() => undefined);
    await until(() => a.error && seen.state.error);
    expect(a.error).toMatchObject({ code: 'FORBIDDEN' });
    b.insert(0, 'secret\n');
    await b.save();
    expect(a.text).toBe('one\n');
    seen.close();
  });
});
