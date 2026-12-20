import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FsContract, ProjectsContract } from '@nanoforge-dev/editor-protocol';
import { type EditorServer, createEditorServer, loadEnv } from '@nanoforge-dev/editor-server-core';
import {
  CollabTab,
  createLoopbackClient,
  disconnect,
  until,
} from '@nanoforge-dev/editor-server-core/testing';

import {
  DocumentService,
  type SharedDocument,
  SharedDocuments,
  type SharedTextChange,
} from '../../src';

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

const never = (): never => {
  throw new Error('The backend must not be used');
};
