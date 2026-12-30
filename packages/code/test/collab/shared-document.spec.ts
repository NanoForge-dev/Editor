import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { HistoryService } from '@nanoforge-dev/editor-history';
import { ObservableValue } from '@nanoforge-dev/editor-kernel';
import { FsContract, ProjectsContract } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';
import { type EditorServer, createEditorServer, loadEnv } from '@nanoforge-dev/editor-server-core';
import {
  CollabTab,
  createLoopbackClient,
  disconnect,
  until,
} from '@nanoforge-dev/editor-server-core/testing';

import { DocumentService, documentHistoryId } from '../../src';
import { SharedDocument, SharedDocuments, type SharedTextChange } from '../../src/collab';

const REMOVE = { recursive: true, force: true, maxRetries: 20, retryDelay: 20 };

let root: string;
let editor: EditorServer;
const owned: { dispose(): void }[] = [];

const file = (path = 'main.ts') => join(root, 'projects/pong', path);

const session = async () => {
  const client = createLoopbackClient(editor);
  owned.push(client);
  const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
  return { client, project: id };
};

/** A tab's shared docs, and `main.ts` joined. */
const joined = async (path = 'main.ts') => {
  const { client, project } = await session();
  const shared = new SharedDocuments(client, project);
  owned.push(shared);
  const lease = shared.acquire(path);
  await lease.document.ready;
  return { client, project, shared, document: lease.document };
};

const changes = (document: SharedDocument) => {
  const seen: SharedTextChange[] = [];
  document.onDidChange((change) => seen.push(change));
  return seen;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nf-shared-document-'));
  mkdirSync(join(root, 'projects/pong'), { recursive: true });
  writeFileSync(file('package.json'), '{ "name": "pong" }');
  writeFileSync(file(), 'one\ntwo\nthree\n');
  writeFileSync(file('image.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0xff]));
  const projects = join(root, 'projects');
  editor = createEditorServer({
    env: loadEnv({ NODE_ENV: 'test', FS_ROOT: projects, DATA_DIR: join(root, 'data') }, projects),
    version: '0.0.0-test',
  });
});

afterEach(() => {
  for (const each of owned.splice(0).reverse()) each.dispose();
  editor.dispose();
  rmSync(root, REMOVE);
});

describe('SharedDocument', () => {
  it('converges concurrent edits, and tells remote ones as edits of the text before them', async () => {
    const a = await joined();
    const b = await joined();
    expect(a.document.text).toBe('one\ntwo\nthree\n');
    expect(a.document.dirty.get()).toBe(false);
    const seen = changes(b.document);

    a.document.applyEdits([{ start: 0, end: 3, text: 'ONE' }]);
    b.document.applyEdits([{ start: 14, end: 14, text: 'four\n' }]);
    await until(() => a.document.text === b.document.text && a.document.text.includes('four'));
    expect(a.document.text).toBe('ONE\ntwo\nthree\nfour\n');
    const remote = seen.find((change) => change.remote)!;
    expect(remote.edits).toEqual([{ start: 0, end: 3, text: 'ONE' }]);
    expect(remote.author?.id).toBe('local');
    expect(seen.find((change) => !change.remote)?.author).toBeNull();
    expect(b.document.dirty.get()).toBe(true);
  });

  it('saves the merged text through the server, and clears dirty for everyone', async () => {
    const a = await joined();
    const b = await joined();
    a.document.applyEdits([{ start: 0, end: 0, text: 'zero\n' }]);
    b.document.applyEdits([{ start: 14, end: 14, text: 'four\n' }]);
    await until(() => a.document.text === b.document.text && a.document.text.length === 24);

    await b.document.save();
    expect(readFileSync(file(), 'utf8')).toBe('zero\none\ntwo\nthree\nfour\n');
    await until(() => !a.document.dirty.get() && !b.document.dirty.get());
  });

  it('is clean again for one who joined it dirty, once the text is back to the file', async () => {
    const a = await joined();
    a.document.applyEdits([{ start: 0, end: 0, text: 'zero\n' }]);
    const b = await joined();
    await until(() => b.document.text === a.document.text);
    expect(b.document.dirty.get()).toBe(true);
    b.document.applyEdits([{ start: 0, end: 5, text: '' }]);
    await until(() => !a.document.dirty.get() && !b.document.dirty.get());
  });

  it('reports a save that failed', async () => {
    const a = await joined();
    a.document.applyEdits([{ start: 0, end: 0, text: 'zero\n' }]);
    rmSync(file());
    await expect(a.document.save()).rejects.toThrow();
  });

  it('sends edits made while disconnected once the connection is back', async () => {
    const a = await joined();
    const b = await joined();
    disconnect(a.client);
    a.document.applyEdits([{ start: 0, end: 0, text: 'offline\n' }]);
    await until(() => b.document.text.startsWith('offline'), 10_000);
    expect(a.document.text).toBe(b.document.text);
  });

  it('is not connected while the socket is down, so the browser keeps what is typed', async () => {
    const { client, document } = await joined();
    expect(document.connected.get()).toBe(true);
    disconnect(client);
    expect(document.connected.get()).toBe(false);
    await until(() => document.connected.get(), 10_000);
  });

  it('merges a copy of the doc once, for everyone, over a rename too', async () => {
    const one = await joined();
    const two = await joined();
    const before = one.document.copy()!;
    disconnect(one.client);
    one.document.change([{ start: 0, end: 0, text: 'offline ' }]);
    const copy = one.document.copy()!;

    /** Another tab of the browser has the copy first: the text is there once when it is back. */
    expect(two.document.combine(copy)?.text).toBe(one.document.text);
    expect(two.document.text).not.toContain('offline');
    expect(two.document.merge(copy)).toBe(true);
    expect(two.document.merge(copy)).toBe(true);
    expect(two.document.combine(copy)?.text).toBe(two.document.text);
    await until(() => one.document.connected.get(), 10_000);
    await until(() => two.document.text.startsWith('offline '));
    expect(one.document.text).toBe(two.document.text);
    expect(one.document.text.split('offline ')).toHaveLength(2);
    expect(two.document.merge({ ...before, generation: 'other' })).toBe(false);

    const { project, client } = two;
    await client
      .api(FsContract)
      .rename({ project, from: 'main.ts', to: 'moved.ts', overwrite: false });
    const moved = new SharedDocument(client, project, 'moved.ts');
    owned.push(moved);
    await moved.ready;
    expect(moved.merge(copy)).toBe(true);
    expect(moved.text).toBe(one.document.text);
  });

  it('follows a rename and a delete made by another session', async () => {
    const a = await joined();
    const moved = new Promise<string>((resolve) =>
      a.document.onDidMove(({ path }) => resolve(path)),
    );
    const other = await session();
    await other.client.api(FsContract).rename({
      project: other.project,
      from: 'main.ts',
      to: 'moved.ts',
      overwrite: false,
    });
    expect(await moved).toBe('moved.ts');
    expect(a.document.closed).toBe(true);

    const b = a.shared.acquire('moved.ts').document;
    await b.ready;
    const deleted = new Promise((resolve) => b.onDidDelete(resolve));
    await other.client.api(FsContract).delete({ project: other.project, path: 'moved.ts' });
    await deleted;
    expect(b.closed).toBe(true);
  });

  it('refuses to join a file the server does not share', async () => {
    const { client, project } = await session();
    const shared = new SharedDocuments(client, project);
    owned.push(shared);
    await expect(shared.acquire('image.png').document.ready).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});

describe('DocumentService on shared docs', () => {
  it('edits a file another session has open through its shared doc', async () => {
    const other = await session();
    const tab = new CollabTab(other.client, other.project, 'main.ts');
    await tab.ready();
    tab.insert(0, 'typed\n');

    const { client, project } = await session();
    const shared = new SharedDocuments(client, project);
    owned.push(shared);
    await until(() => shared.exists('main.ts'));
    const documents = new DocumentService(
      { onDidChange: () => ({ dispose: () => undefined }), read: never, write: never },
      undefined,
      shared,
    );
    expect(await documents.getText('main.ts')).toBe('typed\none\ntwo\nthree\n');
    await documents.edit('main.ts', [{ start: 6, end: 9, text: 'ONE' }], { label: 'Rename' });

    await until(() => tab.text.includes('ONE'));
    expect(tab.text).toBe('typed\nONE\ntwo\nthree\n');
    expect(readFileSync(file(), 'utf8')).toBe('typed\nONE\ntwo\nthree\n');
  });

  it('undoes an edit after someone else typed elsewhere in the file', async () => {
    const a = await joined();
    const b = await joined();
    const history = new HistoryService();
    const documents = new DocumentService(
      { onDidChange: () => ({ dispose: () => undefined }), read: never, write: never },
      history,
      a.shared,
    );
    await documents.edit('main.ts', [{ start: 4, end: 7, text: 'TWO' }], { label: 'Rename' });
    await until(() => b.document.text.includes('TWO'));
    b.document.applyEdits([{ start: 0, end: 0, text: 'zero\n' }]);
    await until(() => a.document.text.startsWith('zero'));

    expect(await history.undo(documentHistoryId('main.ts'))).toBe(true);
    expect(a.document.text).toBe('zero\none\ntwo\nthree\n');
    await until(() => b.document.text === a.document.text);
  });

  it('undoes an edit during whose save someone else typed', async () => {
    const a = await joined();
    const b = await joined();
    const history = new HistoryService();
    const documents = new DocumentService(
      { onDidChange: () => ({ dispose: () => undefined }), read: never, write: never },
      history,
      a.shared,
    );
    const save = a.document.save.bind(a.document);
    vi.spyOn(a.document, 'save').mockImplementationOnce(async () => {
      await save();
      b.document.applyEdits([{ start: 0, end: 0, text: 'zero\n' }]);
      await until(() => a.document.text.startsWith('zero'));
    });
    await documents.edit('main.ts', [{ start: 4, end: 7, text: 'TWO' }], { label: 'Rename' });
    expect(a.document.text).toBe('zero\none\nTWO\nthree\n');

    expect(await history.undo(documentHistoryId('main.ts'))).toBe(true);
    expect(a.document.text).toBe('zero\none\ntwo\nthree\n');
  });

  it('refuses an edit while the server is away, instead of making it once it is back', async () => {
    const other = await joined();
    const { client, project } = await session();
    const shared = new SharedDocuments(client, project);
    owned.push(shared);
    await until(() => shared.exists('main.ts'));
    const history = new HistoryService();
    const documents = new DocumentService(
      { onDidChange: () => ({ dispose: () => undefined }), read: never, write: never },
      history,
      shared,
    );
    const edit = (text: string) =>
      documents.edit('main.ts', [{ start: 0, end: 3, text }], { label: 'Rename' });
    disconnect(client);
    await expect(edit('LOST')).rejects.toMatchObject({ code: 'UNAVAILABLE' });

    await until(() => client.state.get() === 'open', 10_000);
    await edit('ONE');
    await until(() => other.document.text.startsWith('ONE'));

    /** An undo refused for the same reason is told, and keeps its step. */
    const failed = vi.fn();
    history.onDidFail(failed);
    disconnect(client);
    await expect(history.undo(documentHistoryId('main.ts'))).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    expect(failed).toHaveBeenCalledOnce();
    await until(() => client.state.get() === 'open', 10_000);
    expect(await history.undo(documentHistoryId('main.ts'))).toBe(true);
    await until(() => other.document.text === 'one\ntwo\nthree\n');
  });

  it('writes through the backend when no shared doc exists', async () => {
    const { client, project } = await session();
    const shared = new SharedDocuments(client, project);
    owned.push(shared);
    let written = '';
    const documents = new DocumentService(
      {
        onDidChange: () => ({ dispose: () => undefined }),
        read: async () => ({ text: 'one\n', hash: 'h' }),
        write: async (_uri, text) => {
          written = text;
          return { hash: 'h2' };
        },
      },
      undefined,
      shared,
    );
    await documents.applyEdits('main.ts', [{ start: 0, end: 3, text: 'ONE' }]);
    expect(written).toBe('ONE\n');
  });
});

/** A doc on a scripted server: the test plays its events and reads what the doc sent. */
const scripted = (text: string) => {
  const server = new Y.Doc();
  server.getText('text').insert(0, text);
  const sent: { type: string; update?: Uint8Array }[] = [];
  let play: (event: unknown) => void = () => undefined;
  const rpc = {
    state: new ObservableValue('open'),
    subscribe: (_contract: unknown, _stream: unknown, _params: unknown, onEvent: typeof play) => {
      play = onEvent;
      return { send: (message: (typeof sent)[number]) => sent.push(message), dispose: () => {} };
    },
  } as unknown as RpcClient;
  const document = new SharedDocument(rpc, 'p', 'a.ts');
  owned.push(document);
  const welcome = (generation = 'g1') =>
    play({
      type: 'welcome',
      generation,
      hash: 'h',
      dirty: false,
      vector: Y.encodeStateVector(server),
    });
  const sync = () => play({ type: 'sync', update: Y.encodeStateAsUpdate(server) });
  /** The server applies what the doc sent, as the relay would. */
  const receive = () => {
    for (const message of sent.splice(0))
      if (message.type === 'update') Y.applyUpdate(server, message.update!);
    return server.getText('text').toString();
  };
  return { document, welcome, sync, receive };
};

describe('SharedDocument on a scripted server', () => {
  it('fails the saves asked for a text another doc replaces', async () => {
    const { document, welcome, sync } = scripted('hello');
    welcome();
    sync();
    const saving = document.save();
    welcome('g2');
    await expect(saving).rejects.toThrow(/was not saved/);
  });

  it('keeps the old text, and what is typed in it, until the new doc is there', () => {
    const { document, welcome, sync, receive } = scripted('hello world');
    welcome();
    sync();
    receive();
    const asides: string[] = [];
    document.onDidReset(({ aside }) => asides.push(aside));
    vi.useFakeTimers();
    try {
      welcome('g2');
      /** The offsets are those of the text the user still sees. */
      document.change([{ start: 11, end: 11, text: '!' }]);
      document.change([{ start: 0, end: 5, text: 'HELLO' }]);
      expect(document.text).toBe('HELLO world!');
      expect(document.copy()?.generation).toBe('g1');
      vi.advanceTimersByTime(250);
      welcome('g2');
      document.change([{ start: 0, end: 0, text: '> ' }]);
      expect(document.copy()?.generation).toBe('g1');
    } finally {
      vi.useRealTimers();
    }
    expect(asides).toEqual([]);
    sync();
    expect(asides).toEqual(['> HELLO world!']);
    expect(document.text).toBe('hello world');
    expect(document.copy()?.generation).toBe('g2');
    /** None of it went to the new doc, which takes the edits made from now on. */
    expect(receive()).toBe('hello world');
    document.change([{ start: 0, end: 0, text: 'new ' }]);
    expect(receive()).toBe('new hello world');
  });

  it('fails a save asked while the new doc joins: it was for the old text', async () => {
    const { document, welcome, sync } = scripted('hello');
    welcome();
    sync();
    vi.useFakeTimers();
    let saving: Promise<void>;
    try {
      welcome('g2');
      saving = document.save();
      vi.advanceTimersByTime(250);
    } finally {
      vi.useRealTimers();
    }
    welcome('g2');
    sync();
    await expect(saving).rejects.toThrow(/was not saved/);
  });

  it('sends an edit typed between the welcome and the sync, so the next one builds on it', () => {
    const { document, welcome, sync, receive } = scripted('hello');
    welcome();
    document.change([{ start: 0, end: 0, text: 'X' }]);
    sync();
    document.change([{ start: 0, end: 0, text: 'Y' }]);
    /** Where X lands next to the server's text depends on the Yjs client ids. */
    expect(document.text).toMatch(/^Y(Xhello|helloX)$/);
    expect(receive()).toBe(document.text);
  });

  it('gives edits from outside an editor the line ending of the text', () => {
    const { document, welcome, sync } = scripted('a\r\nb\r\n');
    welcome();
    sync();
    document.applyEdits([{ start: 0, end: 0, text: 'x\ny\n' }]);
    expect(document.text).toBe('x\r\ny\r\na\r\nb\r\n');
  });
});

describe('operations and undo of a shared doc', () => {
  const edit = (document: SharedDocument, find: string, text: string) => {
    const start = document.text.indexOf(find);
    document.applyEdits([{ start, end: start + find.length, text }]);
  };
  const operation = (document: SharedDocument, label: string, find: string, text: string) =>
    document.operate(label, () => edit(document, find, text)).operation!;
  const same = (...documents: SharedDocument[]) =>
    until(() => new Set(documents.map((each) => each.text)).size === 1);

  it('tells the operations of others with their label, never their typing', async () => {
    const a = await joined();
    const b = await joined();
    const seen: unknown[] = [];
    b.shared.onDidReceiveOperation((each) => seen.push(each));
    edit(a.document, 'one', 'ONE');
    const done = operation(a.document, 'x'.repeat(500), 'two', 'TWO');
    done.revert('Undo: x');
    await until(() => seen.length === 2);
    const author = expect.objectContaining({ id: 'local' });
    expect(seen).toEqual([
      {
        path: 'main.ts',
        label: 'x'.repeat(200),
        author,
        before: 'ONE\ntwo\nthree\n',
        after: 'ONE\nTWO\nthree\n',
      },
      {
        path: 'main.ts',
        label: 'Undo: x',
        author,
        before: 'ONE\nTWO\nthree\n',
        after: 'ONE\ntwo\nthree\n',
      },
    ]);
  });

  it('undoes only the typing of this tab, never an operation nor the edits of others', async () => {
    const a = await joined();
    const b = await joined();
    edit(a.document, 'one', '1');
    operation(a.document, 'Set two', 'two', '2');
    edit(b.document, 'three', '3');
    await same(a.document, b.document);
    expect(a.document.text).toBe('1\n2\n3\n');

    expect(a.document.undo()).toBe(true);
    expect(a.document.text).toBe('one\n2\n3\n');
    expect(a.document.canUndo).toBe(false);
    expect(a.document.undo()).toBe(false);
    expect(a.document.redo()).toBe(true);
    await same(a.document, b.document);
    expect(b.document.text).toBe('1\n2\n3\n');
  });

  it('undoes typing by the steps the code editor tells', async () => {
    const { document } = await joined();
    const type = (at: number, text: string) => document.change([{ start: at, end: at, text }]);
    type(0, 'a');
    type(1, 'b');
    document.breakTyping();
    type(2, 'c');
    document.undo();
    expect(document.text).toBe('abone\ntwo\nthree\n');
    document.undo();
    expect(document.text).toBe('one\ntwo\nthree\n');
  });

  it('does not revert an operation this tab has overwritten, until that is undone', async () => {
    const { document } = await joined();
    const done = operation(document, 'Set', 'two', '200');
    edit(document, '200', '300');
    expect(done.revertible).toBe(false);
    document.undo();
    expect(document.text).toBe('one\n200\nthree\n');
    expect(done.revertible).toBe(true);

    const over = operation(document, 'Set again', '200', '400');
    expect(done.revertible).toBe(false);
    over.revert('Undo');
    expect(done.revertible).toBe(true);
    done.revert('Undo');
    expect(document.text).toBe('one\ntwo\nthree\n');
  });

  it('leaves alone what others put in place of the whole operation', async () => {
    const a = await joined();
    const b = await joined();
    const done = operation(a.document, 'Set', 'two', '200');
    await same(a.document, b.document);
    edit(b.document, '200', '300');
    await same(a.document, b.document);
    expect(done.revertible).toBe(true);
    done.revert('Undo');
    done.revert('Redo');
    expect(a.document.text).toBe('one\n300\nthree\n');
  });

  it('undoes operations in any order, and makes them again', async () => {
    const a = await joined();
    const b = await joined();
    const first = operation(a.document, 'first', 'one', '1');
    const second = operation(a.document, 'second', 'two', '2');
    first.revert('Undo');
    expect(a.document.text).toBe('one\n2\nthree\n');
    second.revert('Undo');
    expect(a.document.text).toBe('one\ntwo\nthree\n');
    first.revert('Redo');
    second.revert('Redo');
    first.revert('Undo');
    expect(a.document.text).toBe('one\n2\nthree\n');
    await same(a.document, b.document);
    expect(b.document.text).toBe('one\n2\nthree\n');
  });

  it('reverts what is left of an operation others typed in, and nothing of theirs', async () => {
    const a = await joined();
    const b = await joined();
    const done = operation(a.document, 'Set', 'two', 'alpha beta');
    await same(a.document, b.document);
    edit(b.document, 'beta', 'THEIRS');
    await same(a.document, b.document);
    done.revert('Undo');
    expect(a.document.text).toBe('one\ntwoTHEIRS\nthree\n');
    await same(a.document, b.document);
  });

  it('forgets the text of an operation dropped, or undone and made again', async () => {
    const { document } = await joined();
    const size = () => document.copy()!.update.length;
    const long = 'x'.repeat(50_000);
    const empty = size();
    operation(document, 'add', 'two', long).dispose();
    operation(document, 'remove', long, 'two').dispose();
    expect(size()).toBeLessThan(empty + 1000);
    const added = operation(document, 'add', 'two', long);
    for (let i = 0; i < 6; i++) added.revert('Again');
    expect(document.text).toContain(long);
    expect(size()).toBeLessThan(empty + 51_000);
    added.revert('Undo');
    expect(document.text).toBe('one\ntwo\nthree\n');
  });

  it('has nothing to revert once dropped or closed', async () => {
    const { document, shared } = await joined();
    const dropped = operation(document, 'dropped', 'one', '1');
    const closed = operation(document, 'closed', 'two', '2');
    dropped.dispose();
    dropped.revert('Undo');
    expect(document.text).toBe('1\n2\nthree\n');
    expect(closed.revertible).toBe(true);
    shared.dispose();
    expect(closed.revertible).toBe(false);
    expect(() => closed.revert('Undo')).not.toThrow();
    expect(document.canUndo).toBe(false);
  });
});

describe('document history on a shared doc', () => {
  /** A tab with its documents and their history. */
  const tab = async () => {
    const { shared, document } = await joined();
    const history = new HistoryService();
    const documents = new DocumentService(
      { read: never, write: never, onDidChange: () => ({ dispose: () => undefined }) },
      history,
      shared,
    );
    owned.push(documents);
    const past = () => history.get(documentHistoryId('main.ts'))?.stack.state.past ?? [];
    const stack = () => history.get(documentHistoryId('main.ts'))!.stack;
    return { document, documents, past, stack };
  };
  const set = (documents: DocumentService, start: number, text: string) =>
    documents.edit('main.ts', [{ start, end: start + 3, text }], { label: `Set ${text}` });

  it('lists the operations of others with their author, which nobody else can undo', async () => {
    const a = await tab();
    const b = await tab();
    await set(a.documents, 0, 'ONE');
    await until(() => b.past().length === 1);
    const [entry] = b.past();
    expect(entry!.command.label).toBe('Set ONE');
    expect(entry!.origin).toMatchObject({ kind: 'remote', id: 'local' });
    expect(entry!.origin.name).toBeTruthy();
    expect(entry!.command.preview?.after).toContain('ONE');
    expect(entry!.undoable).toBe(false);
    expect(b.stack().state.canUndo).toBe(false);
    expect(await b.stack().undo()).toBe(false);
    /** Or the local steps around it would not be kept over a reload. */
    expect(entry!.command.serialize?.()).toBeDefined();

    await a.stack().undo();
    await until(() => b.past().length === 2);
    expect(b.past()[1]!.command.label).toBe('Undo: Set ONE');
    expect(b.document.text).toBe('one\ntwo\nthree\n');
  });

  it('refuses to undo a step typed over, rather than write both texts', async () => {
    const { documents, document, stack } = await tab();
    await set(documents, 4, '200');
    document.change([{ start: 4, end: 7, text: '300' }]);
    expect(await stack().undo()).toBe(false);
    expect(document.text).toBe('one\n300\nthree\n');
  });

  it('takes an operation back when it could not be saved: no step would undo it', async () => {
    const { documents, document, past } = await tab();
    vi.spyOn(document, 'save').mockRejectedValueOnce(new Error('Disk full'));
    await expect(set(documents, 0, 'ONE')).rejects.toThrow('Disk full');
    expect(document.text).toBe('one\ntwo\nthree\n');
    expect(past()).toEqual([]);
  });

  it('undoes and redoes a step after a remote change of the same line, and keeps the history', async () => {
    const a = await tab();
    const b = await tab();
    await set(a.documents, 0, 'ONE');
    await set(a.documents, 4, 'TWO');
    await until(() => b.document.text === a.document.text);
    b.document.applyEdits([{ start: 7, end: 7, text: ' theirs' }]);
    await until(() => a.document.text.includes('theirs'));

    expect(await a.stack().undo()).toBe(true);
    expect(a.document.text).toBe('ONE\ntwo theirs\nthree\n');
    expect(await a.stack().undo()).toBe(true);
    expect(await a.stack().redo()).toBe(true);
    expect(await a.stack().redo()).toBe(true);
    expect(a.document.text).toBe('ONE\nTWO theirs\nthree\n');
    expect(a.past()).toHaveLength(2);
    expect(readFileSync(file(), 'utf8')).toBe(a.document.text);
  });
});

const never = (): never => {
  throw new Error('The backend must not be used');
};
