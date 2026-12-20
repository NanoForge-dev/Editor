import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
import { RpcClient } from '@nanoforge-dev/editor-rpc';

import { CollabTab, until } from '../../../packages/server-core/test/fixtures/collab-client';
import { expect, test } from './test';

/**
 * The relay of shared docs on the built server, under Bun: its WebSocket, Yjs in its bundle, its
 * file watcher and its writes. What the relay does in detail is in the unit tests of `server-core`
 * (`test/collab`), which run on Node.
 */
const PORT = 4792;
const URL = `http://127.0.0.1:${PORT}`;

let folder: string;
let server: ChildProcess | undefined;
const clients: RpcClient[] = [];

const healthy = () =>
  fetch(`${URL}/healthz`).then(
    (response) => response.ok,
    () => false,
  );

const start = async () => {
  if (await healthy())
    throw new Error(`Port ${PORT} is already in use: stop what listens there, then run again.`);
  server = spawn('bun', ['./dist/index.js'], {
    cwd: join(import.meta.dirname, '..'),
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      PUBLIC_MODE: 'OFFLINE',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      FS_ROOT: join(folder, 'projects'),
      DATA_DIR: join(folder, 'data'),
      EDITOR_TOKEN: '',
    },
  });
  await expect.poll(healthy, { timeout: 30_000 }).toBe(true);
};

/** Kills the server, as a crash does: it gets no time to write anything. */
const kill = async () => {
  for (const client of clients.splice(0)) client.dispose();
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((resolve) => server!.once('exit', resolve));
  server.kill('SIGKILL');
  await exited;
};

/** Another session with `main.ts` open. */
const openTab = async () => {
  const client = new RpcClient({ baseUrl: URL });
  clients.push(client);
  const { id } = await client.api(ProjectsContract).open({ path: 'game' });
  const tab = new CollabTab(client, id, 'main.ts');
  await tab.ready();
  return tab;
};

const file = () => join(folder, 'projects/game/main.ts');

test.beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'nf-collab-e2e-'));
  mkdirSync(join(folder, 'projects/game'), { recursive: true });
  writeFileSync(join(folder, 'projects/game/package.json'), '{ "name": "game" }');
  writeFileSync(file(), 'one\ntwo\nthree\n');
  await start();
});

test.afterEach(async () => {
  await kill();
  rmSync(folder, { recursive: true, force: true });
});

test('the built server relays, saves and merges shared docs', async () => {
  const a = await openTab();
  const b = await openTab();
  a.insert(0, 'from a\n');
  b.insert(b.text.length, 'from b 😀\n');
  await until(() => a.text === b.text && a.text.includes('from b'));
  expect(a.text).toBe('from a\none\ntwo\nthree\nfrom b 😀\n');

  expect(await a.save()).toMatchObject({ type: 'saved', author: { id: 'local' } });
  expect(readFileSync(file(), 'utf8')).toBe(a.text);

  a.insert(0, 'unsaved\n');
  writeFileSync(file(), 'from a\none\ntwo, on disk\nthree\nfrom b 😀\n');
  await until(() => a.of('merged').length && b.of('merged').length);
  expect(b.text).toBe('unsaved\nfrom a\none\ntwo, on disk\nthree\nfrom b 😀\n');
  /** The disk change only: the server's own write was not taken for one. */
  expect(b.of('merged')).toHaveLength(1);
  expect(b.of('saved').map(({ author }) => author?.id)).toEqual(['local']);

  b.send({ type: 'update', update: new Uint8Array([1, 2, 3]) });
  await until(() => b.error);
  expect(b.error).toMatchObject({ code: 'BAD_REQUEST' });
});

test('unsaved shared text survives a crash of the server, not a wiped data folder', async () => {
  const a = await openTab();
  const b = await openTab();
  a.insert(0, 'unsaved\n');
  await until(() => b.text.includes('unsaved'));
  await kill();
  await start();
  const back = await openTab();
  expect(back.text).toBe('unsaved\none\ntwo\nthree\n');
  expect(back.generation).toBe(a.generation);

  await kill();
  rmSync(join(folder, 'data'), { recursive: true });
  await start();
  const wiped = await openTab();
  expect(wiped.text).toBe('one\ntwo\nthree\n');
  expect(wiped.generation).not.toBe(a.generation);
});
