import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import type * as Os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  FsContract,
  GitContract,
  ProjectsContract,
  SessionContract,
  ShareContract,
} from '@nanoforge-dev/editor-protocol';
import { RPC_WS_PATH, type RpcClient } from '@nanoforge-dev/editor-rpc';

import { loadEnv } from '../../src/env/load-env';
import { createEditorServer } from '../../src/server/create-editor-server';
import type { EditorServer, ServerSocket, SocketData } from '../../src/server/editor-server.type';
import { TEST_ORIGIN, createLoopbackClient } from '../../src/testing';

vi.mock('node:os', async (original) => ({
  ...(await original<typeof Os>()),
  networkInterfaces: () => ({
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
  }),
}));

const FIXTURES = join(import.meta.dirname, '../fixtures');
const LAN = 'http://192.168.1.20:4999';

let workspace: string;
let editor: EditorServer;
let host: RpcClient;
const listener = { port: 4999, stop: vi.fn() };
const clients: RpcClient[] = [];

/** The cookie a response sets, as a request sends it back. */
const cookieOf = (response: Response | undefined, name: string) =>
  response?.headers
    .getSetCookie()
    .map((set) => set.split(';')[0]!)
    .find((pair) => pair.startsWith(`${name}=`)) ?? '';

const visit = (url: string, cookie = '') =>
  editor.fetch(new Request(url, { headers: { accept: 'text/html', cookie } }));

const call = (origin: string, method: string, input: unknown, cookie = '') =>
  editor.fetch(
    new Request(`${origin}/rpc/${method}`, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );

const client = (cookies = '', origin = TEST_ORIGIN) => {
  const created = createLoopbackClient(editor, cookies, origin);
  clients.push(created);
  return created;
};

/** A guest that opened the share's link: its token cookie, then a client with it. */
const guestOf = async (link: string) => {
  const opened = await visit(link);
  expect(opened?.status).toBe(303);
  const token = cookieOf(opened, 'nf_editor_token_4999');
  return { token, rpc: client(token, LAN) };
};

/** A WebSocket the server holds for these cookies, as Bun would after the upgrade. */
const socketOf = async (origin: string, cookie: string): Promise<ServerSocket> => {
  let data: SocketData | undefined;
  await editor.fetch(
    new Request(`${origin}${RPC_WS_PATH}`, { headers: { origin, cookie } }),
    (_request, options) => {
      data = options.data;
      return true;
    },
  );
  const socket: ServerSocket = { data: data!, send: () => 1, close: vi.fn() };
  editor.websocket.open(socket);
  return socket;
};

beforeAll(() => {
  workspace = mkdtempSync(join(import.meta.dirname, '../.tmp-share-'));
  cpSync(join(FIXTURES, 'pong-network'), join(workspace, 'pong'), { recursive: true });
  cpSync(join(FIXTURES, 'pong-network'), join(workspace, 'other'), { recursive: true });
  const env = loadEnv(
    {
      NODE_ENV: 'test',
      FS_ROOT: workspace,
      DATA_DIR: join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor'),
    },
    workspace,
  );
  editor = createEditorServer({ env, version: '0.0.0-test', listenOnLan: () => listener });
  host = client();
});

afterAll(() => {
  for (const created of clients) created.dispose();
  editor.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

describe('a local editor shared on the LAN', () => {
  let pong: string;
  let other: string;
  let link: string;

  it('gives every session full rights before a share, as nf editor expects', async () => {
    pong = (await host.api(ProjectsContract).open({ path: 'pong' })).id;
    other = (await host.api(ProjectsContract).open({ path: 'other' })).id;
    const another = client();
    expect(await another.api(SessionContract).info(null)).toMatchObject({
      guest: false,
      user: { id: 'local' },
    });
    await expect(another.api(ProjectsContract).model({ id: other })).resolves.toBeTruthy();
    expect((await call(LAN, 'session.info', null))?.status).toBe(421);
  });

  it('shares a project and makes the sharing session the host', async () => {
    ({ link } = await host.api(ShareContract).start({ project: pong }));
    expect(link).toMatch(
      new RegExp(`^${LAN}/project/${pong}\\?token=[\\w-]{32}$`.replaceAll('.', '\\.')),
    );
    expect(editor.share.active).toBe(true);
    await expect(host.api(ProjectsContract).open({ path: 'other' })).resolves.toMatchObject({
      id: other,
    });
    expect(await host.api(SessionContract).info(null)).toMatchObject({ guest: false });
  });

  it('refuses a request without the token, on the LAN and on loopback', async () => {
    expect((await call(LAN, 'session.info', null))?.status).toBe(401);
    expect((await call(LAN, 'session.info', null, 'nf_editor_token_4999=wrong'))?.status).toBe(401);
    /** A local proxy or a tunnel brings guests from loopback: the token is asked there too. */
    expect((await call(TEST_ORIGIN, 'session.info', null))?.status).toBe(401);
    expect((await visit(`${LAN}/project/${pong}`))?.status).toBe(401);
  });

  it('lets a guest with the link join the shared project under its name', async () => {
    const { rpc } = await guestOf(link);
    expect(await rpc.api(SessionContract).info(null)).toMatchObject({ guest: true, user: null });
    await expect(rpc.api(ProjectsContract).model({ id: pong })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: expect.stringMatching(/Join this shared editor/) as unknown,
    });
    await expect(rpc.api(SessionContract).join({ name: 'a\nb' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    const user = await rpc.api(SessionContract).join({ name: '  Ada ' });
    expect(user).toEqual({ id: expect.stringMatching(/^guest-/) as unknown, name: 'Ada' });
    expect((await rpc.api(SessionContract).join({ name: 'Grace' })).id).toBe(user.id);
    expect((await rpc.api(ProjectsContract).model({ id: pong })).name).toBeTruthy();
    const file = await rpc.api(FsContract).read({ project: pong, path: 'package.json' });
    expect(file.content.byteLength).toBeGreaterThan(0);
    /** The host is still the OS user: a guest never gets it. */
    expect((await host.api(SessionContract).info(null)).user?.id).toBe('local');
  });

  it('refuses a guest another project, opening and trusting folders, and git', async () => {
    const { rpc } = await guestOf(link);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    const projects = rpc.api(ProjectsContract);
    await expect(projects.model({ id: other })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const refused = { code: 'FORBIDDEN' };
    await expect(projects.open({ path: 'other' })).rejects.toMatchObject(refused);
    await expect(projects.open({ path: 'pong' })).rejects.toMatchObject(refused);
    await expect(projects.locate({ path: 'other' })).rejects.toMatchObject(refused);
    await expect(projects.trust({ id: pong })).rejects.toMatchObject(refused);
    await expect(projects.create({ name: 'new', language: 'ts' })).rejects.toMatchObject(refused);
    const git = rpc.api(GitContract);
    await expect(git.init({ project: pong })).rejects.toMatchObject(refused);
    await expect(
      git.commit({ project: pong, message: 'x', all: true, amend: false }),
    ).rejects.toMatchObject(refused);
    await expect(git.pull({ project: pong })).rejects.toMatchObject(refused);
    await expect(git.push({ project: pong })).rejects.toMatchObject(refused);
    await expect(rpc.api(FsContract).reveal({ project: pong, path: '' })).rejects.toMatchObject(
      refused,
    );
    await expect(rpc.api(ShareContract).start({ project: pong })).rejects.toMatchObject(refused);
    await expect(rpc.api(ShareContract).stop(null)).rejects.toMatchObject(refused);
    expect((await visit(`${LAN}/files/${other}/package.json`, ''))?.status).toBe(401);
  });

  it('makes the session that opens the host link the host', async () => {
    const browser = client();
    await expect(browser.api(SessionContract).info(null)).rejects.toBeTruthy();
    const opened = await visit(editor.share.hostLink(`${TEST_ORIGIN}/project/${other}`));
    expect(opened?.status).toBe(303);
    expect(opened?.headers.get('location')).toBe(`/project/${other}`);
    const session = cookieOf(opened, 'nf_editor_session');
    const hosting = client(session);
    expect(await hosting.api(SessionContract).info(null)).toMatchObject({
      guest: false,
      user: { id: 'local' },
    });
    await expect(hosting.api(ProjectsContract).model({ id: other })).resolves.toBeTruthy();
    expect(
      (await visit(editor.share.hostLink(TEST_ORIGIN).replace(/host=.*/, 'host=no')))?.status,
    ).toBe(401);
  });

  it('closes the guests’ sockets on stop, keeps the host’s, and needs a new link after', async () => {
    const { token } = await guestOf(link);
    const joined = await call(LAN, 'session.join', { name: 'Bob' }, token);
    const guestCookies = `${token}; ${cookieOf(joined, 'nf_editor_session')}`;
    const guestSocket = await socketOf(LAN, guestCookies);
    const hostSession = cookieOf(
      await visit(editor.share.hostLink(TEST_ORIGIN)),
      'nf_editor_session',
    );
    const hostSocket = await socketOf(TEST_ORIGIN, hostSession);
    expect(guestSocket.data.session.guest).toBe(true);

    await host.api(ShareContract).stop(null);
    expect(guestSocket.close).toHaveBeenCalled();
    expect(hostSocket.close).not.toHaveBeenCalled();
    expect(listener.stop).toHaveBeenCalledOnce();
    expect(editor.share.active).toBe(false);
    expect((await call(LAN, 'session.info', null, guestCookies))?.status).toBe(421);
    /** Through loopback (a proxy), a guest stays one, with nothing shared. */
    const through = await call(TEST_ORIGIN, 'projects.model', { id: pong }, guestCookies);
    expect(through?.status).toBe(404);
    await expect(host.api(ProjectsContract).model({ id: other })).resolves.toBeTruthy();

    const again = await host.api(ShareContract).start({ project: pong });
    expect(new URL(again.link).searchParams.get('token')).not.toBe(
      new URL(link).searchParams.get('token'),
    );
    expect((await call(LAN, 'session.info', null, guestCookies))?.status).toBe(401);
    await host.api(ShareContract).stop(null);
  });
});
