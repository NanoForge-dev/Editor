import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  FsContract,
  PluginsContract,
  ProjectsContract,
  SessionContract,
  SettingsContract,
} from '@nanoforge-dev/editor-protocol';
import { RpcClient, USER_HEADER, defineContract } from '@nanoforge-dev/editor-rpc';

import { loadEnv } from '../../src/env/load-env';
import { createEditorServer } from '../../src/server/create-editor-server';
import type { EditorServer } from '../../src/server/editor-server.type';
import { TEST_ORIGIN as ORIGIN, createLoopbackClient, openTrustedProject } from '../../src/testing';

const FIXTURES = join(import.meta.dirname, '../fixtures');

let workspace: string;
let editor: EditorServer;
let client: RpcClient;

beforeAll(async () => {
  workspace = mkdtempSync(join(import.meta.dirname, '../.tmp-server-'));
  cpSync(join(FIXTURES, 'pong-network'), join(workspace, 'pong'), { recursive: true });
  const staticDir = join(workspace, 'static');
  mkdirSync(join(staticDir, '_app'), { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<html>editor</html>');
  writeFileSync(join(staticDir, '_app/app.js'), 'console.log(1)');

  const env = loadEnv(
    {
      NODE_ENV: 'test',
      FS_ROOT: workspace,
      DATA_DIR: join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor'),
      BUNDLED_PLUGINS_DIR: join(FIXTURES, 'plugins'),
    },
    workspace,
  );
  editor = createEditorServer({ env, version: '0.0.0-test', staticDir });
  await editor.start();

  client = createLoopbackClient(editor);
});

afterAll(() => {
  client.dispose();
  editor.dispose();
  rmSync(workspace, { recursive: true, force: true });
});

describe('editor server', () => {
  it('opens pong-network and exposes its model', async () => {
    const session = await client.api(SessionContract).info(null);
    expect(session).toMatchObject({ mode: 'OFFLINE', user: { id: 'local' }, loginUrl: null });

    const projects = client.api(ProjectsContract);
    const { id } = await projects.open({ path: 'pong' });
    const model = await projects.model({ id });
    expect(model.apps.map((app) => [app.id, app.type])).toEqual([
      ['apps/client', 'client'],
      ['apps/server', 'server'],
    ]);
    expect(model.apps[0]!.engineLibs).toHaveProperty('@nanoforge-dev/ecs');
    expect((await projects.recent(null)).map((project) => project.id)).toEqual([id]);
    expect((await projects.open({ path: 'pong' })).id).toBe(id);
  });

  it('streams disk changes to clients within 200 ms', async () => {
    const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
    const received: string[] = [];
    const subscription = client.subscribe(FsContract, 'changes', { project: id }, ({ changes }) =>
      received.push(...changes.map((change) => `${change.type}:${change.path}`)),
    );
    /** Watcher initial scan. */
    await new Promise((resolve) => setTimeout(resolve, 300));
    const start = Date.now();
    writeFileSync(join(workspace, 'pong/apps/client/src/new.ts'), 'export {};');
    while (!received.length && Date.now() - start < 2000)
      await new Promise((r) => setTimeout(r, 5));
    subscription.dispose();
    expect(received).toEqual(['created:apps/client/src/new.ts']);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('reads and writes files through rpc', async () => {
    const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
    const fs = client.api(FsContract);
    const file = await fs.read({ project: id, path: 'apps/client/src/main.ts' });
    expect(new TextDecoder().decode(file.content)).toContain('NanoforgeFactory');
    await fs.write({ project: id, path: 'notes.md', content: '# hi', expectedHash: null });
    await expect(fs.read({ project: id, path: '../outside' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('runs plugin server entries in their namespace', async () => {
    const echo = defineContract('plugin.@acme/echo', {
      methods: { echo: { input: z.object({ text: z.string() }), output: z.string() } },
    });
    await expect(client.api(echo).echo({ text: 'hello' })).resolves.toMatch(/^hello from /);
    expect(editor.serverPlugins.active).toEqual(['@acme/echo']);
  });

  it('lists the plugins of the open project and serves them to it', async () => {
    const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
    const dir = join(workspace, 'pong/.nanoforge/plugins/@acme/local');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'nanoforge.manifest.json'),
      JSON.stringify({
        type: 'plugin',
        name: '@acme/local',
        version: '1.0.0',
        engines: { editor: '*' },
        entry: { client: 'index.js' },
      }),
    );
    writeFileSync(join(dir, 'index.js'), 'export const activate = () => {};');
    writeFileSync(join(dir, 'page.html'), '<script>parent.alert(1)</script>');
    try {
      const plugins = client.api(PluginsContract);
      const names = (listings: { manifest: unknown }[]) =>
        listings.map((listing) => (listing.manifest as { name: string }).name);
      expect(names(await plugins.list(null))).toEqual(['@acme/echo']);
      const listings = await plugins.list({ project: id });
      expect(names(listings)).toEqual(['@acme/echo', '@acme/local']);
      expect(listings[1]).toMatchObject({
        source: 'project',
        baseUrl: `/plugins/project/${id}/@acme/local/1.0.0/`,
      });
      const get = (path: string) =>
        editor.fetch(new Request(`${ORIGIN}${path}`)) as Promise<Response>;
      const script = `/plugins/project/${id}/@acme/local/1.0.0/index.js`;
      expect((await get(script)).status).toBe(404);
      expect(await openTrustedProject(client, 'pong')).toBe(id);
      expect((await get(script)).status).toBe(200);
      expect((await get(script)).headers.get('content-security-policy')).toBeNull();
      const page = await get(`/plugins/project/${id}/@acme/local/1.0.0/page.html`);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toBe('sandbox');
      expect((await get('/plugins/project/unknown/@acme/local/1.0.0/index.js')).status).toBe(404);
      expect((await get(`/plugins/project/${id}/@acme/local/1.0.0/%E0`)).status).toBe(404);
      expect((await get('/plugins/bundled/%E0')).status).toBe(404);
      await expect(plugins.list({ project: 'unknown' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    } finally {
      rmSync(join(workspace, 'pong/.nanoforge/plugins'), { recursive: true, force: true });
    }
  });

  it('collects the plugins that installed packages suggest', async () => {
    const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
    const write = (path: string, manifest: object) => {
      mkdirSync(join(workspace, 'pong/nf_modules', path), { recursive: true });
      writeFileSync(
        join(workspace, 'pong/nf_modules', path, 'nanoforge.manifest.json'),
        JSON.stringify(manifest),
      );
    };
    const pkg = (manifest: object) => ({ type: 'package', version: '1.0.0', ...manifest });
    write(
      '@nanoforge/motion',
      pkg({ name: '@nanoforge/motion', suggestedPlugins: ['@nanoforge/ecs'] }),
    );
    write(
      '@nanoforge/render-2d',
      pkg({
        name: '@nanoforge/render-2d',
        include: ['shapes'],
        suggestedPlugins: { '@nanoforge/ecs': '^1.0.0', '@nanoforge/graphics-gizmos': '*' },
      }),
    );
    write('@nanoforge/render-2d/shapes', {
      contents: [{ kind: 'asset', path: 'circle.png' }],
      suggestedPlugins: ['@nanoforge/ignored'],
    });
    write('@evil/bad', pkg({ name: '@evil/bad', suggestedPlugins: { '@x/y': 'not a range' } }));
    try {
      expect(await client.api(PluginsContract).suggestions({ project: id })).toEqual([
        {
          name: '@nanoforge/ecs',
          suggestedBy: [
            { package: '@nanoforge/motion', range: '*' },
            { package: '@nanoforge/render-2d', range: '^1.0.0' },
          ],
        },
        {
          name: '@nanoforge/graphics-gizmos',
          suggestedBy: [{ package: '@nanoforge/render-2d', range: '*' }],
        },
      ]);
    } finally {
      rmSync(join(workspace, 'pong/nf_modules'), { recursive: true, force: true });
    }
  });

  it('serves plugin files, the SPA and refuses foreign origins', async () => {
    const get = (path: string, headers: Record<string, string> = {}) =>
      editor.fetch(new Request(`${ORIGIN}${path}`, { headers })) as Promise<Response>;
    const plugin = await get('/plugins/bundled/@acme/echo/1.0.0/index.js');
    expect(plugin.status).toBe(200);
    expect(plugin.headers.get('content-type')).toContain('javascript');
    /** Revalidated, not immutable: a new editor may ship other files under the same version. */
    expect(plugin.headers.get('cache-control')).toBe('public, no-cache');
    const etag = plugin.headers.get('etag')!;
    expect(etag).toMatch(/^W\/"/);
    expect(
      (await get('/plugins/bundled/@acme/echo/1.0.0/index.js', { 'if-none-match': etag })).status,
    ).toBe(304);
    expect(
      (await get('/plugins/bundled/@acme/echo/1.0.0/../../../../../package.json')).status,
    ).toBe(404);
    const shell = await get('/project/abc');
    expect(await shell.text()).toBe('<html>editor</html>');
    const policy = shell.headers.get('content-security-policy')!;
    expect(policy).toContain("frame-ancestors 'self'");
    expect(policy).toMatch(/script-src 'self' '(unsafe-eval|wasm-unsafe-eval)'/);
    expect(policy).toContain("object-src 'none'");
    expect(shell.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect((await get('/_app/missing.js')).status).toBe(404);

    const forged = await editor.fetch(
      new Request(`${ORIGIN}/rpc/session.info`, {
        method: 'POST',
        body: 'null',
        headers: { origin: 'https://evil.example' },
      }),
    );
    expect(forged!.status).toBe(403);

    const rebound = await editor.fetch(
      new Request('http://evil.example/rpc/session.info', {
        method: 'POST',
        body: 'null',
        headers: { origin: 'http://evil.example' },
      }),
    );
    expect(rebound!.status).toBe(421);
    expect((await get('/files/x/%E0')).status).toBe(404);
    expect((await get('/%E0')).status).toBe(404);
  });

  it('answers a page whoever it says it was opened by: a local editor has one user', async () => {
    const answer = await editor.fetch(
      new Request(`${ORIGIN}/rpc/settings.accountGet`, {
        method: 'POST',
        body: 'null',
        headers: { origin: ORIGIN, [USER_HEADER]: 'someone' },
      }),
    );
    expect(answer!.status).toBe(200);
  });

  it('survives WebSocket frames that are not messages', async () => {
    const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
    let rpc: { receive(raw: string): Promise<void> } | undefined;
    await editor.fetch(new Request(`${ORIGIN}/rpc/ws`), (_request, { data }) => {
      editor.websocket.open({ data, send: () => 1, close: () => undefined });
      rpc = data.rpc;
      return true;
    });
    for (const frame of ['null', '1', '"x"', '[]'])
      await expect(rpc!.receive(frame)).resolves.toBeUndefined();
    expect((await client.api(ProjectsContract).model({ id })).name).toBeTruthy();
  });

  it('serves project files and downloads folders as zip', async () => {
    const { id } = await client.api(ProjectsContract).open({ path: 'pong' });
    const fetchFile = async (path: string, headers: Record<string, string> = {}) => {
      const response = await editor.fetch(
        new Request(`${ORIGIN}/files/${id}/${path}`, { headers: { cookie: '', ...headers } }),
      );
      return response!;
    };
    const file = await fetchFile('apps/client/package.json');
    expect(file.status).toBe(200);
    const etag = file.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    const again = await fetchFile('apps/client/package.json', { 'if-none-match': etag! });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(file.headers.get('content-security-policy')).toBe('sandbox');
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await file.json()).toMatchObject({ name: expect.any(String) });

    const download = await fetchFile('apps/client/package.json?download');
    expect(download.headers.get('content-disposition')).toBe('attachment; filename="package.json"');

    const archive = await fetchFile('apps?download');
    expect(archive.headers.get('content-type')).toBe('application/zip');
    const bytes = new Uint8Array(await archive.arrayBuffer());
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe('PK');

    expect((await fetchFile('..%2Foutside')).status).toBe(404);
  });
});

describe('hosted editor server', () => {
  /** A browser: its pages share cookies, whoever is signed in. An access token is a user's id. */
  const browser = () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'nf-data-'));
    const hosted = createEditorServer({
      env: loadEnv({
        PUBLIC_MODE: 'ONLINE',
        API_KEY: 'test-key',
        API_URL: 'https://api.test',
        SESSION_SECRET: 'secret',
        DATA_DIR: dataDir,
      }),
      version: '0.0.0-test',
      fetch: (async (url: URL, init?: RequestInit) => {
        if (url.pathname === '/projects') {
          await whileListing?.();
          return Response.json([]);
        }
        const id = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '');
        return Response.json({ id: decodeURIComponent(id!), username: 'Someone' });
      }) as typeof fetch,
    });
    let whileListing: (() => Promise<unknown>) | undefined;
    const tokenCookies: string[] = [];
    let editorSession = '';
    let signedIn = '';
    const page = (openedBy?: string) =>
      new RpcClient({
        baseUrl: ORIGIN,
        headers: (): Record<string, string> =>
          openedBy ? { [USER_HEADER]: encodeURIComponent(openedBy) } : {},
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          const token = signedIn && `accessToken=${encodeURIComponent(signedIn)}; refreshToken=r`;
          headers.set('cookie', [editorSession, token].filter(Boolean).join('; '));
          const response = (await hosted.fetch(new Request(String(url), { ...init, headers })))!;
          for (const cookie of response.headers.getSetCookie()) {
            if (cookie.startsWith('nf_editor_session=')) editorSession = cookie.split(';')[0]!;
            else tokenCookies.push(cookie);
          }
          return response;
        },
      });
    return {
      page,
      tokenCookies,
      listing: (during: () => Promise<unknown>) => (whileListing = during),
      signIn: (user: string) => (signedIn = user),
      close: () => {
        hosted.dispose();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  };

  it('answers a page only as the user it was opened by', async () => {
    const { page, signIn, close } = browser();
    signIn('ada');
    const adas = page('ada').api(SettingsContract);
    await adas.accountPut({ baseRevision: null, values: { 'editor.fontSize': 18 } });

    signIn('zoé');
    const refused = { code: 'FORBIDDEN' };
    await expect(adas.accountGet(null)).rejects.toMatchObject(refused);
    await expect(
      adas.accountPut({ baseRevision: null, values: { 'editor.fontSize': 18 } }),
    ).rejects.toMatchObject(refused);
    /** The page can still ask who is signed in now. */
    expect((await page('ada').api(SessionContract).info(null)).user?.id).toBe('zoé');
    const empty = { revision: null, values: {} };
    expect(await page('zoé').api(SettingsContract).accountGet(null)).toEqual(empty);
    expect(await page().api(SettingsContract).accountGet(null)).toEqual(empty);

    signIn('');
    await expect(adas.accountGet(null)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    signIn('ada');
    expect((await adas.accountGet(null)).values).toEqual({ 'editor.fontSize': 18 });
    close();
  });

  it('sends no token cookies with an answer begun for another user', async () => {
    const { page, signIn, listing, tokenCookies, close } = browser();
    listing(() => {
      signIn('bob');
      return page('bob').api(SessionContract).info(null);
    });
    signIn('ada');
    await page('ada').api(SessionContract).info(null);
    expect(await page('ada').api(ProjectsContract).gateways(null)).toEqual([]);
    expect(tokenCookies).toEqual([]);
    close();
  });
});
