import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as Os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  CollabContract,
  type CollabFiles,
  FsContract,
  GitContract,
  PluginsContract,
  ProjectsContract,
  RuntimeContract,
  SessionContract,
  SettingsContract,
  ShareContract,
} from '@nanoforge-dev/editor-protocol';
import { RPC_WS_PATH, type RpcClient, defineContract } from '@nanoforge-dev/editor-rpc';

import type { EditorEnv } from '../../src/env/editor-env.type';
import { loadEnv } from '../../src/env/load-env';
import { createEditorServer } from '../../src/server/create-editor-server';
import type { EditorServer, ServerSocket, SocketData } from '../../src/server/editor-server.type';
import type { Session, SessionStore } from '../../src/session/session-store';
import { LanShare, lanAddresses } from '../../src/share/lan-share';
import { CollabTab, TEST_ORIGIN, createLoopbackClient, until } from '../../src/testing';

vi.mock('node:os', async (original) => ({
  ...(await original<typeof Os>()),
  networkInterfaces: () => ({
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    vpn0: [{ family: 'IPv4', internal: false, address: '203.0.113.7' }],
    wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
  }),
}));

const FIXTURES = join(import.meta.dirname, '../fixtures');
const LAN = 'http://192.168.1.20:4999';

let workspace: string;
let editor: EditorServer;
let host: RpcClient;
const listener = { port: 4999, stop: vi.fn() };
/** Marks a request as the LAN listener's, as `apps/editor/server/main.ts` does. */
let viaLan: (request: Request) => void = () => undefined;
const clients: RpcClient[] = [];
const servePage = vi.fn(() => Promise.resolve(new Response('the page')));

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
  editor = createEditorServer({
    env,
    version: '0.0.0-test',
    servePage,
    listenOnLan: (_hostname, fromLan) => {
      viaLan = fromLan;
      return listener;
    },
  });
  host = client();
});

afterAll(() => {
  for (const created of clients) created.dispose();
  editor.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

describe('a local editor shared on the LAN', () => {
  /** What the tests of the host's settings make in pong, even when one of them fails. */
  afterEach(() => {
    for (const path of ['linked', 'linked.json', 'hop', 'fake', 'scratch', '.nanoforge', 'conf'])
      rmSync(join(workspace, 'pong', path), { recursive: true, force: true });
  });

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
    const before = await socketOf(TEST_ORIGIN, '');
    const hostSession = cookieOf(
      await visit(editor.share.hostLink(TEST_ORIGIN)),
      'nf_editor_session',
    );
    const hostTab = await socketOf(TEST_ORIGIN, hostSession);
    ({ link } = await host.api(ShareContract).start({ project: pong }));
    /** A socket opened before the share never went through the guest gate: it closes. */
    expect(before.close).toHaveBeenCalled();
    expect(before.data.session).toMatchObject({ guest: true, user: null });
    expect(hostTab.close).not.toHaveBeenCalled();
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

  it('gives the page to guests with the link only, from the dev server too', async () => {
    const page = `${LAN}/project/${pong}`;
    expect((await visit(page))?.status).toBe(401);
    expect(servePage).not.toHaveBeenCalled();
    const { token } = await guestOf(link);
    expect(await (await visit(page, token))?.text()).toBe('the page');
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

  it('lets a joined guest edit and save a file with the host, and no other project', async () => {
    const path = 'apps/client/src/main.ts';
    const early = new CollabTab((await guestOf(link)).rpc, pong, path);
    expect(await until(() => early.error)).toMatchObject({ code: 'UNAUTHORIZED' });
    const { rpc } = await guestOf(link);
    const { id } = await rpc.api(SessionContract).join({ name: 'Ada' });

    let files: CollabFiles | undefined;
    rpc.subscribe(CollabContract, 'files', { project: pong }, (next) => (files = next));
    const hosts = new CollabTab(host, pong, path);
    const guests = new CollabTab(rpc, pong, path);
    await Promise.all([hosts.ready(), guests.ready()]);
    guests.insert(0, '/* guest */ ');
    await until(() => hosts.text.startsWith('/* guest */ '));
    hosts.insert(0, '/* host */ ');
    await until(() => guests.text.startsWith('/* host */ /* guest */ '));
    await until(() => files?.unsaved.includes(path));
    /** The server names the author, from the session. */
    expect(hosts.of('update').at(-1)?.author).toMatchObject({ id, name: 'Ada' });

    const asked = { project: pong, paths: ['apps'] };
    expect(await host.api(CollabContract).openElsewhere(asked)).toEqual([
      { path, users: [{ id, name: 'Ada' }] },
    ]);
    await expect(
      rpc.api(CollabContract).openElsewhere({ ...asked, project: other }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(await guests.save()).toMatchObject({ type: 'saved', author: { id } });
    await until(() => files?.unsaved.length === 0);
    expect(readFileSync(join(workspace, 'pong', path), 'utf8')).toBe(hosts.text);

    const refused = new CollabTab(rpc, other, path);
    expect(await until(() => refused.error)).toMatchObject({ code: 'NOT_FOUND' });
    for (const tab of [hosts, guests]) tab.close();
  });

  it("keeps each guest's project-local settings to itself, on shared projects only", async () => {
    const [ada, bob, early] = await Promise.all([guestOf(link), guestOf(link), guestOf(link)]);
    await ada.rpc.api(SessionContract).join({ name: 'Ada' });
    await bob.rpc.api(SessionContract).join({ name: 'Bob' });
    const settings = (rpc: RpcClient) => rpc.api(SettingsContract);
    const read = (rpc: RpcClient) => settings(rpc).projectLocalGet({ project: pong });
    await settings(ada.rpc).projectLocalPut({ project: pong, values: { 'test.guest': 'Ada' } });
    expect(await read(ada.rpc)).toEqual({ 'test.guest': 'Ada' });
    expect(await read(bob.rpc)).toEqual({});
    expect(await read(host)).toEqual({});
    await expect(settings(ada.rpc).projectLocalGet({ project: other })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(read(early.rpc)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it("keeps the host's own settings from guests, however they reach for them", async () => {
    const LOCAL = '.nanoforge/editor/local.json';
    const root = join(workspace, 'pong');
    const secret = '{ "runtime.env": { "KEY": "of the host" } }\n';
    mkdirSync(join(root, '.nanoforge/editor'), { recursive: true });
    writeFileSync(join(root, LOCAL), secret);
    writeFileSync(join(root, '.nanoforge/editor/settings.json'), '{}\n');
    symlinkSync('.nanoforge/editor', join(root, 'linked'));
    symlinkSync(LOCAL, join(root, 'linked.json'));
    symlinkSync('.nanoforge', join(root, 'hop'));
    const { token } = await guestOf(link);
    const joined = await call(LAN, 'session.join', { name: 'Eve' }, token);
    const cookies = `${token}; ${cookieOf(joined, 'nf_editor_session')}`;
    const rpc = client(cookies, LAN);
    const fs = rpc.api(FsContract);
    const project = pong;
    const refused = { code: 'FORBIDDEN' };
    const content = new TextEncoder().encode('{}');
    /** The host has it open, unsaved text included: the guest can't join that doc either. */
    const hosts = new CollabTab(host, pong, LOCAL);
    await hosts.ready();

    for (const path of [
      LOCAL,
      '.nanoforge/Editor/LOCAL.json',
      'linked/local.json',
      'hop/editor/local.json',
      'linked.json',
    ]) {
      await expect(fs.read({ project, path }), path).rejects.toMatchObject(refused);
      await expect(fs.stat({ project, path }), path).rejects.toMatchObject(refused);
      await expect(fs.write({ project, path, content }), path).rejects.toMatchObject(refused);
      await expect(fs.copy({ project, from: path, to: 'mine.json' }), path).rejects.toMatchObject(
        refused,
      );
      expect((await fs.readMany({ project, files: [{ path }] })).files, path).toMatchObject([
        { error: refused },
      ]);
      const tab = new CollabTab(rpc, pong, path);
      expect(await until(() => tab.error), path).toMatchObject(refused);
      expect((await visit(`${LAN}/files/${pong}/${path}`, cookies))?.status, path).toBe(404);
    }
    for (const path of [LOCAL, '.nanoforge/editor', '.nanoforge', 'hop/editor']) {
      await expect(fs.delete({ project, path }), path).rejects.toMatchObject(refused);
      await expect(fs.rename({ project, from: path, to: 'moved' }), path).rejects.toMatchObject(
        refused,
      );
      await expect(fs.copy({ project, from: path, to: 'copied' }), path).rejects.toMatchObject(
        refused,
      );
    }
    /** Nor replaced, by a folder that holds a file of that name. */
    await fs.write({ project, path: 'fake/editor/local.json', content });
    await expect(
      fs.copy({ project, from: 'fake', to: '.nanoforge', overwrite: true }),
    ).rejects.toMatchObject(refused);

    /** Not listed, in a zip neither; the project's shared settings are. */
    for (const path of ['.nanoforge', 'linked', '']) {
      const names = (await fs.list({ project, path, recursive: true })).map((entry) => entry.path);
      expect(names.filter((name) => /(editor|linked)\/local\.json$/.test(name))).toEqual(
        path === '' ? ['fake/editor/local.json'] : [],
      );
    }
    const zip = await visit(`${LAN}/files/${pong}/.nanoforge?download`, cookies);
    const zipped = Buffer.from(await zip!.arrayBuffer()).toString('latin1');
    expect(zipped).toContain('editor/settings.json');
    expect(zipped).not.toContain('local.json');
    await expect(
      fs.read({ project, path: '.nanoforge/editor/settings.json' }),
    ).resolves.toBeTruthy();

    expect(readFileSync(join(root, LOCAL), 'utf8')).toBe(secret);
    for (const path of ['mine.json', 'moved', 'copied'])
      expect(existsSync(join(root, path)), path).toBe(false);
    expect(
      new TextDecoder().decode((await host.api(FsContract).read({ project, path: LOCAL })).content),
    ).toBe(secret);
    hosts.close();
  });

  it("keeps the host's own settings from guests in the trash too, not the guest's own files", async () => {
    const root = join(workspace, 'pong');
    const LOCAL = '.nanoforge/editor/local.json';
    mkdirSync(join(root, '.nanoforge/editor'), { recursive: true });
    writeFileSync(join(root, LOCAL), '{ "of": "the host" }\n');
    symlinkSync('.nanoforge/editor', join(root, 'linked'));
    const { rpc } = await guestOf(link);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    const fs = rpc.api(FsContract);
    const hosts = host.api(FsContract);
    const project = pong;
    const refused = { code: 'FORBIDDEN' };

    for (const path of [LOCAL, 'linked/local.json']) {
      const { trashPath } = await hosts.delete({ project, path });
      const names = (await fs.list({ project, path: '.nanoforge', recursive: true })).map(
        (entry) => entry.path,
      );
      expect(names).toContain('.nanoforge/editor/trash');
      expect(names).not.toContain(trashPath);
      await expect(fs.read({ project, path: trashPath })).rejects.toMatchObject(refused);
      await expect(fs.copy({ project, from: trashPath, to: 'mine' })).rejects.toMatchObject(
        refused,
      );
      await expect(
        fs.copy({ project, from: '.nanoforge/editor/trash', to: 'mine' }),
      ).rejects.toMatchObject(refused);
      await expect(fs.rename({ project, from: trashPath, to: 'mine' })).rejects.toMatchObject(
        refused,
      );
      await expect(fs.restore({ project, trashPath, path: 'mine' })).rejects.toMatchObject(refused);
      expect(existsSync(join(root, 'mine'))).toBe(false);
      await hosts.restore({ project, trashPath, path: LOCAL });
      expect(readFileSync(join(root, LOCAL), 'utf8')).toContain('the host');
    }

    const content = new TextEncoder().encode('{}');
    await fs.write({ project, path: 'scratch/local.json', content });
    const { trashPath } = await fs.delete({ project, path: 'scratch/local.json' });
    await fs.restore({ project, trashPath, path: 'scratch/local.json' });
    expect(existsSync(join(root, 'scratch/local.json'))).toBe(true);
  });

  it("finds the host's own settings behind a linked folder, before they exist and in git", async () => {
    const root = join(workspace, 'pong');
    const LOCAL = '.nanoforge/editor/local.json';
    const project = pong;
    const refused = { code: 'FORBIDDEN' };
    const content = new TextEncoder().encode('{}');
    const { rpc } = await guestOf(link);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    const fs = rpc.api(FsContract);

    /** Nothing there yet: a guest can't take the place of the file, nor of its folders. */
    rmSync(join(root, '.nanoforge'), { recursive: true, force: true });
    for (const path of [`${LOCAL}/x`, LOCAL, '.nanoforge/editor', '.nanoforge'])
      await expect(fs.write({ project, path, content }), path).rejects.toMatchObject(refused);
    const ignore = '.nanoforge/editor/.gitignore';
    for (const path of [ignore, `${ignore}/x`])
      await expect(fs.write({ project, path, content }), path).rejects.toMatchObject(refused);
    for (const path of [`${LOCAL}/x`, LOCAL, ignore, `${ignore}/x`])
      await expect(fs.mkdir({ project, path }), path).rejects.toMatchObject(refused);
    await expect(
      fs.copy({ project, from: 'package.json', to: '.nanoforge/editor' }),
    ).rejects.toMatchObject(refused);

    mkdirSync(join(root, 'conf/editor'), { recursive: true });
    symlinkSync('conf', join(root, '.nanoforge'));
    writeFileSync(join(root, LOCAL), '{ "of": "the host" }\n');
    for (const path of [LOCAL, 'conf/editor/local.json', 'conf/Editor/LOCAL.json']) {
      await expect(fs.read({ project, path }), path).rejects.toMatchObject(refused);
      await expect(fs.write({ project, path, content }), path).rejects.toMatchObject(refused);
      await expect(
        rpc.api(GitContract).show({ project, path, revision: 'HEAD' }),
        path,
      ).rejects.toMatchObject(refused);
    }
    await expect(fs.rename({ project, from: 'conf', to: 'mine' })).rejects.toMatchObject(refused);
    const names = (await fs.list({ project, path: 'conf', recursive: true })).map(
      (entry) => entry.path,
    );
    expect(names).toEqual(['conf/editor']);
    /** What keeps the file out of the repository is not a guest's to change either. */
    await expect(
      fs.write({ project, path: '.nanoforge/editor/.gitignore', content }),
    ).rejects.toMatchObject(refused);

    const tab = new CollabTab(rpc, pong, '.nanoforge/editor/.gitignore');
    expect(await until(() => tab.error)).toMatchObject(refused);

    /** Everything else there is a guest's to edit, and git's to show. */
    await fs.write({ project, path: '.nanoforge/editor/settings.json', content });
    await expect(
      rpc.api(GitContract).show({ project, path: 'package.json', revision: 'HEAD' }),
    ).resolves.toBeNull();
  });

  it("finds the host's own settings through links that lead nowhere yet, or to other links", async () => {
    const root = join(workspace, 'pong');
    const project = pong;
    const refused = { code: 'FORBIDDEN' };
    const content = new TextEncoder().encode('{}');
    const { rpc } = await guestOf(link);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    const fs = rpc.api(FsContract);

    rmSync(join(root, '.nanoforge'), { recursive: true, force: true });
    symlinkSync('conf', join(root, '.nanoforge'));
    await expect(
      fs.write({ project, path: 'conf/editor/local.json', content }),
    ).rejects.toMatchObject(refused);

    mkdirSync(join(root, 'conf'));
    symlinkSync('../fake/ed', join(root, 'conf/editor'));
    await expect(fs.write({ project, path: 'fake/ed/local.json', content })).rejects.toMatchObject(
      refused,
    );
    mkdirSync(join(root, 'fake/ed'), { recursive: true });
    symlinkSync('../../scratch/my.json', join(root, 'fake/ed/local.json'));
    await expect(fs.write({ project, path: 'scratch/my.json', content })).rejects.toMatchObject(
      refused,
    );
    for (const from of ['conf', 'fake', 'fake/ed'])
      await expect(fs.rename({ project, from, to: 'mine' }), from).rejects.toMatchObject(refused);
    await fs.write({ project, path: 'scratch/other.json', content });
  });

  it("reads a link to the host's settings as the system does, `..` after a link included", async () => {
    const root = join(workspace, 'pong');
    const project = pong;
    const refused = { code: 'FORBIDDEN' };
    const content = new TextEncoder().encode('{}');
    const { rpc } = await guestOf(link);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    const fs = rpc.api(FsContract);
    const path = 'fake/conf/editor/local.json';
    /** `hop` leads to `fake/deep`: `hop/../conf` is `fake/conf`, not `conf`. */
    mkdirSync(join(root, 'fake/deep'), { recursive: true });
    mkdirSync(join(root, 'scratch'));
    symlinkSync('fake/deep', join(root, 'hop'));
    symlinkSync('../fake/deep', join(root, 'scratch/hop'));
    for (const target of ['hop/../conf', `${root}/hop/../conf`, 'scratch/hop/../../fake/conf']) {
      rmSync(join(root, '.nanoforge'), { recursive: true, force: true });
      symlinkSync(target, join(root, '.nanoforge'));
      await expect(fs.write({ project, path, content }), target).rejects.toMatchObject(refused);
      mkdirSync(join(root, 'fake/conf/editor'), { recursive: true });
      writeFileSync(join(root, '.nanoforge/editor/local.json'), '{ "of": "the host" }\n');
      expect(readFileSync(join(root, path), 'utf8')).toContain('the host');
      await expect(fs.read({ project, path }), target).rejects.toMatchObject(refused);
      /** Nor moved out of the way, for the file to be found nowhere and be read. */
      for (const from of ['fake/deep', target.startsWith('scratch') ? 'scratch' : 'hop']) {
        await expect(fs.delete({ project, path: from }), from).rejects.toMatchObject(refused);
        await expect(fs.rename({ project, from, to: 'mine' }), from).rejects.toMatchObject(refused);
      }
      rmSync(join(root, 'fake/conf'), { recursive: true });
    }
  });

  it('ends on links that go round in circles', async () => {
    const root = join(workspace, 'pong');
    rmSync(join(root, '.nanoforge'), { recursive: true, force: true });
    symlinkSync('conf', join(root, '.nanoforge'));
    symlinkSync('.nanoforge', join(root, 'conf'));
    const { rpc } = await guestOf(link);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    await expect(
      rpc.api(FsContract).read({ project: pong, path: 'package.json' }),
    ).resolves.toBeTruthy();
    await expect(rpc.api(FsContract).list({ project: pong, path: '' })).resolves.toBeTruthy();
  });

  it('knows a guest again by its key once its session is gone, and nobody else', async () => {
    const { token } = await guestOf(link);
    const joinedAs = async (response: Response | undefined) =>
      (await response!.json()) as { result?: { id: string }; id?: string };
    const joined = await call(LAN, 'session.join', { name: 'Ada' }, token);
    const key = cookieOf(joined, 'nf_editor_guest');
    const first = await joinedAs(joined);
    /** As after a restart: no session, the key only. */
    const back = await call(LAN, 'session.join', { name: 'Ada' }, `${token}; ${key}`);
    expect(await joinedAs(back)).toEqual(first);
    expect(cookieOf(back, 'nf_editor_guest')).toBe(key);
    /** The others see the id: it is not the key, and does not work as one. */
    expect(JSON.stringify(first)).not.toContain(key.split('=')[1]);
    const id = /guest-\w+/.exec(JSON.stringify(first))![0];
    const posing = await call(
      LAN,
      'session.join',
      { name: 'Ada' },
      `${token}; nf_editor_guest=${id}`,
    );
    expect(JSON.stringify(await joinedAs(posing))).not.toContain(id);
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
    await expect(
      rpc.api(RuntimeContract).env({ project: pong, app: 'server' }),
    ).rejects.toMatchObject(refused);
    const sync = vi.spyOn(editor.serverPlugins, 'syncProject');
    await expect(
      rpc.api(PluginsContract).runProjectServers({ project: null, names: [] }),
    ).resolves.toBeNull();
    expect(sync).not.toHaveBeenCalled();
  });

  it("refuses a guest the server entries of plugins, which run with the host's rights", async () => {
    const contract = defineContract('plugin.@acme/shell', {
      methods: {
        run: { input: z.null(), output: z.string() },
        open: { input: z.null(), output: z.string(), public: true },
      },
      streams: { log: { params: z.null(), event: z.string() } },
    });
    const run = vi.fn(() => 'ran');
    const log = vi.fn();
    const implementation = editor.router.implement(contract, {
      methods: { run, open: run },
      streams: { log },
    });
    const { rpc } = await guestOf(link);
    const refused = { code: 'FORBIDDEN' };
    /** Before the guest joins too: a public method needs no user. */
    await expect(rpc.api(contract).open(null)).rejects.toMatchObject(refused);
    await rpc.api(SessionContract).join({ name: 'Eve' });
    await expect(rpc.api(contract).run(null)).rejects.toMatchObject(refused);
    const error = await new Promise((resolve) =>
      rpc.subscribe(contract, 'log', null, () => undefined, { onError: resolve }),
    );
    expect(error).toMatchObject(refused);
    expect(run).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(await host.api(contract).run(null)).toBe('ran');
    implementation.dispose();
  });

  it('keeps the links it redirects to on this editor', async () => {
    const token = new URL(link).searchParams.get('token')!;
    const opened = await visit(`${LAN}//evil.example/?token=${token}`);
    expect(opened?.headers.get('location')).toBe('/evil.example/');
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
    /** The LAN listener is for guests: the host link does nothing there, whatever Host it names. */
    for (const base of [LAN, TEST_ORIGIN]) {
      const request = new Request(editor.share.hostLink(base), {
        headers: { accept: 'text/html' },
      });
      viaLan(request);
      expect((await editor.fetch(request))?.status).toBe(401);
    }
    const { token } = await guestOf(link);
    const joined = await call(LAN, 'session.join', { name: 'Ada' }, token);
    const guestSession = cookieOf(joined, 'nf_editor_session');
    await visit(editor.share.hostLink(TEST_ORIGIN), guestSession);
    expect(await client(guestSession).api(SessionContract).info(null)).toMatchObject({
      guest: false,
      user: { id: 'local' },
    });
  });

  it('keeps a guest a guest when the share stops while its request comes in', async () => {
    const { token } = await guestOf(link);
    let pulled!: () => void;
    const reading = new Promise<void>((resolve) => (pulled = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        pulled();
        await held;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ project: pong })));
        controller.close();
      },
    });
    const pending = editor.fetch(
      new Request(`${LAN}/rpc/share.start`, {
        method: 'POST',
        headers: { origin: LAN, cookie: token, 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit),
    );
    await reading;
    await host.api(ShareContract).stop(null);
    release();
    /** A guest without a name, not the local user with every right: it must join first. */
    expect((await pending)?.status).toBe(401);
    expect(editor.share.active).toBe(false);
    ({ link } = await host.api(ShareContract).start({ project: pong }));
    listener.stop.mockClear();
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

describe('LanShare', () => {
  const env = { mode: 'OFFLINE' } as EditorEnv;
  const sessions = {} as SessionStore;
  const hostSession = () => ({ mode: 'OFFLINE', user: null }) as unknown as Session;

  it('links only to a private address, 192.168 first', () => {
    expect(lanAddresses()).toEqual(['192.168.1.20', '172.17.0.1']);
  });

  it('stays stopped when it stops while its listener opens', async () => {
    const stop = vi.fn();
    let open!: () => void;
    const share = new LanShare({
      env,
      sessions,
      listen: () => new Promise((resolve) => (open = () => resolve({ port: 5000, stop }))),
    });
    const starting = share.start(hostSession(), 'pong');
    await vi.waitFor(() => expect(open).toBeTypeOf('function'));
    share.stop();
    open();
    await expect(starting).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(share.active).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('keeps a start the share outran out of the next share', async () => {
    const opens: (() => void)[] = [];
    const share = new LanShare({
      env,
      sessions,
      listen: () =>
        new Promise((resolve) => opens.push(() => resolve({ port: 5000, stop: vi.fn() }))),
    });
    const stale = share.start(hostSession(), 'unshared');
    await vi.waitFor(() => expect(opens).toHaveLength(1));
    share.stop();
    const fresh = share.start(hostSession(), 'pong');
    await vi.waitFor(() => expect(opens).toHaveLength(2));
    opens[1]!();
    await expect(fresh).resolves.toBeTruthy();
    opens[0]!();
    await expect(stale).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      share.mayEnter({ mode: 'OFFLINE', user: { id: 'g', name: 'G' } } as Session, 'unshared'),
    ).toBe(false);
    share.stop();
  });

  it('opens one listener for two shares at once', async () => {
    const listen = vi.fn(() => ({ port: 5000, stop: vi.fn() }));
    const share = new LanShare({ env, sessions, listen });
    const session = hostSession();
    const [a, b] = await Promise.all([share.start(session, 'a'), share.start(session, 'b')]);
    expect(listen).toHaveBeenCalledOnce();
    expect(listen).toHaveBeenCalledWith('192.168.1.20', expect.any(Function));
    expect(new URL(a.link).search).toBe(new URL(b.link).search);
    share.stop();
  });

  it('leaves the other sessions as they were when the listener fails to open', async () => {
    const share = new LanShare({
      env,
      sessions,
      listen: () => {
        throw new Error('EADDRNOTAVAIL');
      },
    });
    const other = { mode: 'OFFLINE', user: { id: 'local', name: 'me' } } as Session;
    const socket = { data: { session: other }, close: vi.fn() };
    share.track(socket);
    await expect(share.start(hostSession(), 'pong')).rejects.toThrow('EADDRNOTAVAIL');
    expect(socket.close).not.toHaveBeenCalled();
    expect(other.guest).toBeUndefined();
    expect(share.active).toBe(false);
  });

  it('closes a socket whose upgrade passed before the share and opens after it', async () => {
    const share = new LanShare({ env, sessions, listen: () => ({ port: 5000, stop: vi.fn() }) });
    await share.start(hostSession(), 'pong');
    const late = { mode: 'OFFLINE', user: { id: 'local', name: 'me' } } as Session;
    const socket = { data: { session: late }, close: vi.fn() };
    share.track(socket);
    expect(socket.close).toHaveBeenCalled();
    expect(late).toMatchObject({ guest: true, user: null });
    share.stop();
  });

  it('tells a request of the LAN listener to ask the host for the link', async () => {
    let fromLan: (request: Request) => void = () => undefined;
    const share = new LanShare({
      env,
      sessions,
      listen: (_hostname, mark) => {
        fromLan = mark;
        return { port: 5000, stop: vi.fn() };
      },
    });
    await share.start(hostSession(), 'pong');
    const lan = new Request('http://192.168.1.20:5000/');
    fromLan(lan);
    expect(share.refusalFor(lan)?.error).toMatch(/host of this shared editor/);
    expect(share.refusalFor(new Request('http://127.0.0.1:3000/'))).toBeUndefined();
    share.stop();
  });
});
