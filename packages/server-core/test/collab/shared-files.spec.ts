import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CollabContract, type CollabFiles, ProjectsContract } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { SharedFiles } from '../../src/collab/shared-files';
import { loadEnv } from '../../src/env/load-env';
import { createEditorServer } from '../../src/server/create-editor-server';
import type { EditorServer } from '../../src/server/editor-server.type';
import type { Session } from '../../src/session/session-store';
import { CollabTab, createLoopbackClient, until } from '../../src/testing';

const REMOVE = { recursive: true, force: true, maxRetries: 20, retryDelay: 20 };

let root: string;
let workspace: string;
let editor: EditorServer;
const clients: RpcClient[] = [];

/** A local editor; hosted ones refuse `files` as the other streams (`collab-service.spec.ts`). */
const start = () => {
  editor = createEditorServer({
    env: loadEnv({ NODE_ENV: 'test', FS_ROOT: workspace, DATA_DIR: join(root, 'data') }, workspace),
    version: '0.0.0-test',
  });
};

const stop = () => {
  for (const client of clients.splice(0)) client.dispose();
  editor.dispose();
};

const session = async () => {
  const client = createLoopbackClient(editor);
  clients.push(client);
  const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
  return { client, project: id };
};

/** What a session sees of `collab.files`. */
const watch = (client: RpcClient, project: string) => {
  const seen: { last?: CollabFiles } = {};
  client.subscribe(CollabContract, 'files', { project }, (files) => (seen.last = files));
  return seen;
};

const is = (seen: { last?: CollabFiles }, expected: CollabFiles) =>
  until(() => JSON.stringify(seen.last) === JSON.stringify(expected));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nf-collab-files-'));
  workspace = join(root, 'projects');
  mkdirSync(join(workspace, 'pong'), { recursive: true });
  writeFileSync(join(workspace, 'pong/package.json'), '{ "name": "pong" }');
  writeFileSync(join(workspace, 'pong/main.ts'), 'one\n');
});

afterEach(() => {
  stop();
  rmSync(root, REMOVE);
});

describe('shared files', () => {
  it('lists the files a session has open, and those with unsaved shared text', async () => {
    start();
    const first = await session();
    const second = await session();
    const seen = watch(second.client, second.project);
    await is(seen, { open: [], unsaved: [] });

    const tab = new CollabTab(first.client, first.project, 'main.ts');
    await tab.ready();
    await is(seen, { open: ['main.ts'], unsaved: [] });
    tab.insert(0, 'zero\n');
    await is(seen, { open: ['main.ts'], unsaved: ['main.ts'] });
    tab.close();
    await is(seen, { open: [], unsaved: ['main.ts'] });

    const again = new CollabTab(first.client, first.project, 'main.ts');
    await again.ready();
    expect((await again.save()).type).toBe('saved');
    await is(seen, { open: ['main.ts'], unsaved: [] });
  });

  it('finds the unsaved text stored before a restart', async () => {
    start();
    const first = await session();
    const seen = watch(first.client, first.project);
    const tab = new CollabTab(first.client, first.project, 'main.ts');
    await tab.ready();
    tab.insert(0, 'zero\n');
    await is(seen, { open: ['main.ts'], unsaved: ['main.ts'] });
    stop();

    start();
    const again = await session();
    await is(watch(again.client, again.project), { open: [], unsaved: ['main.ts'] });
  });
});

describe('SharedFiles', () => {
  const member = () => {
    const seen: { files?: CollabFiles; error?: unknown } = {};
    const sink = {
      emit: (files: CollabFiles) => (seen.files = files),
      error: (error: unknown) => (seen.error = error),
    };
    return { seen, sink: sink as unknown as Parameters<SharedFiles['join']>[1] };
  };
  const later = () => new Promise((resolve) => setTimeout(resolve, 200));
  const none: CollabFiles = { open: [], unsaved: [] };

  it('sends the next list to a member that joined, even when it is the last one sent', async () => {
    let state = none;
    const files = new SharedFiles(() => state);
    const a = member();
    files.join({} as Session, a.sink);
    state = { open: ['x.ts'], unsaved: [] };
    files.changed();
    await later();
    state = none;
    files.changed();
    await later();

    state = { open: ['x.ts'], unsaved: [] };
    files.changed();
    const b = member();
    files.join({} as Session, b.sink);
    expect(b.seen.files).toEqual({ open: ['x.ts'], unsaved: [] });
    state = none;
    files.changed();
    await later();
    expect(b.seen.files).toEqual(none);
    files.dispose();
  });

  it('ends the members when the list cannot be read, instead of throwing from a timer', async () => {
    let fail = false;
    const files = new SharedFiles(() => {
      if (fail) throw new Error('EACCES');
      return none;
    });
    const a = member();
    files.join({} as Session, a.sink);
    fail = true;
    files.changed();
    await later();
    expect(a.seen.error).toBeInstanceOf(Error);
    files.dispose();
  });
});
