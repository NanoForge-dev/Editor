import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { Doc } from 'yjs';

import { CollabContract, ProjectsContract } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';
import { type EditorServer, createEditorServer, loadEnv } from '@nanoforge-dev/editor-server-core';
import { createLoopbackClient, disconnect, until } from '@nanoforge-dev/editor-server-core/testing';

import { PresenceService } from '../../src/presence/presence-service';

/** Retried: a server that stopped may still be writing its file hashes. */
const REMOVE = { recursive: true, force: true, maxRetries: 20, retryDelay: 20 };

let root: string;
let editor: EditorServer;
let clients: RpcClient[];
let services: PresenceService[];

const connect = (cookies = '') => {
  const client = createLoopbackClient(editor, cookies);
  clients.push(client);
  return client;
};

const enter = (client: RpcClient, project: string, you: { id: string; name: string }) => {
  const service = new PresenceService(client, project, you);
  services.push(service);
  return service;
};

const sees = (service: PresenceService, other: PresenceService) =>
  service.tabs.get().find(({ client }) => client === other.client.get());

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nf-presence-'));
  mkdirSync(join(root, 'projects/pong'), { recursive: true });
  writeFileSync(join(root, 'projects/pong/package.json'), '{ "name": "pong" }');
  clients = [];
  services = [];
});

afterEach(() => {
  for (const service of services) service.dispose();
  for (const client of clients) client.dispose();
  editor.dispose();
  rmSync(root, REMOVE);
});

describe('presence in a local editor', () => {
  const ME = { id: 'local', name: 'me' };

  beforeEach(() => {
    editor = createEditorServer({
      env: loadEnv(
        { NODE_ENV: 'test', FS_ROOT: join(root, 'projects'), DATA_DIR: join(root, 'data') },
        root,
      ),
      version: 'test',
    });
  });

  const open = async (client: RpcClient) =>
    (await client.api(ProjectsContract).open({ path: 'pong' })).id;

  it('tells a tab that joins later, then its moves and its leave', async () => {
    const [first, second] = [connect(), connect()];
    const project = await open(first);
    await open(second);
    const a = enter(first, project, ME);
    a.update({ file: 'main.ts', selection: null });
    /** Alone on the project: its entry must still reach the server. */
    await new Promise((resolve) => setTimeout(resolve, 150));
    const b = enter(second, project, ME);
    expect(await until(() => sees(b, a))).toMatchObject({ file: 'main.ts', user: { id: 'local' } });
    await until(() => sees(a, b));

    const selection = { anchor: { line: 2, column: 1 }, head: { line: 2, column: 4 } };
    a.update({
      file: 'src/game.ts',
      selection,
      entity: { file: 'client/main.ts', name: 'player' },
    });
    expect(await until(() => sees(b, a)?.file === 'src/game.ts' && sees(b, a))).toMatchObject({
      selection,
      entity: { file: 'client/main.ts', name: 'player' },
    });

    /** Two sessions of a local editor are one user: you, with two tabs. */
    expect(b.users.get()).toEqual([
      expect.objectContaining({
        you: true,
        tabs: [
          expect.objectContaining({ client: b.client.get() }),
          expect.objectContaining({ client: a.client.get() }),
        ],
      }),
    ]);

    a.dispose();
    await until(() => !sees(b, a));
    expect(b.users.get()[0]!.tabs).toHaveLength(1);
  });

  it('comes back after its socket dropped', async () => {
    const [first, second] = [connect(), connect()];
    const project = await open(first);
    await open(second);
    const a = enter(first, project, ME);
    const b = enter(second, project, ME);
    await until(() => sees(b, a) && sees(a, b));
    disconnect(first);
    await until(() => !sees(b, a));
    await until(() => sees(b, a) && sees(a, b));
  });
});

describe('presence in a hosted editor with shared editing on', () => {
  /** Who each access token is: both may open project-1. */
  const USERS: Record<string, string> = { ada: 'user-ada', bob: 'user-bob' };

  const api = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const name = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    const json = (status: number, body: object) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (!USERS[name]) return json(401, {});
    if (pathname === '/users/me')
      return json(200, { id: USERS[name], username: name, email: `${name}@nanoforge.test` });
    return json(200, {
      id: 'project-1',
      code: 'pong',
      name: 'Pong',
      description: '',
      gatewayProjectRegistryUrl: 'https://git.test/project-1.git',
      gatewayProjectRegistryMetadata: { dir: null },
      token: 'git-token',
    });
  }) as typeof globalThis.fetch;

  beforeEach(() => {
    /** A git that "clones" a project with one file. */
    const git = join(root, 'git');
    writeFileSync(
      git,
      '#!/bin/sh\nfor last; do :; done\nmkdir -p "$last/.git"\necho "{}" > "$last/package.json"\n',
    );
    chmodSync(git, 0o755);
    editor = createEditorServer({
      env: loadEnv(
        {
          NODE_ENV: 'test',
          FS_ROOT: join(root, 'projects'),
          DATA_DIR: join(root, 'data'),
          PUBLIC_MODE: 'ONLINE',
          API_KEY: 'key',
          API_URL: 'https://api.test',
          SESSION_SECRET: 'x'.repeat(32),
          GIT_PATH: git,
        },
        root,
      ),
      version: 'test',
      fetch: api,
      sharedEditing: true,
    });
  });

  const cookies = (name: string) => `accessToken=${name}; refreshToken=${name}`;
  const open = async (client: RpcClient) =>
    (await client.api(ProjectsContract).open({ gatewayId: 'project-1' })).id;

  it('shows each user by the name the server knows, joining and leaving', async () => {
    const [ada, bob] = [connect(cookies('ada')), connect(cookies('bob'))];
    const project = await open(ada);
    await open(bob);
    const hers = enter(ada, project, { id: 'user-ada', name: 'ada' });
    const his = enter(bob, project, { id: 'user-bob', name: 'bob' });
    await until(() => sees(his, hers) && sees(hers, his));
    expect(his.users.get().map(({ user, you, tabs }) => [user.name, you, tabs.length])).toEqual([
      ['bob', true, 1],
      ['ada', false, 1],
    ]);

    /** Ada's second tab: still one user. */
    const other = connect(cookies('ada'));
    await open(other);
    const again = enter(other, project, { id: 'user-ada', name: 'ada' });
    await until(() => sees(his, again));
    expect(his.users.get()[1]).toMatchObject({ user: { name: 'ada' }, tabs: [{}, {}] });

    hers.dispose();
    again.dispose();
    await until(() => his.users.get().length === 1);
  });

  it('never lets a client pass for another user', async () => {
    const [ada, bob] = [connect(cookies('ada')), connect(cookies('bob'))];
    const project = await open(ada);
    await open(bob);
    const his = enter(bob, project, { id: 'user-bob', name: 'bob' });
    const forged = new Awareness(new Doc());
    forged.setLocalState({
      user: { id: 'user-bob', name: 'bob' },
      color: 0,
      file: null,
      selection: null,
      entity: null,
    });
    const stream = ada.subscribe(CollabContract, 'awareness', { project }, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    stream.send({ update: encodeAwarenessUpdate(forged, [forged.clientID]) });
    const seen = await until(() => his.tabs.get().find(({ client }) => client === forged.clientID));
    expect(seen.user).toEqual({ id: 'user-ada', name: 'ada' });
    stream.dispose();
    forged.destroy();
  });
});
