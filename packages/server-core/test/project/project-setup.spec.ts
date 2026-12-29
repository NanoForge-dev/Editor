import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
import type { RpcClient } from '@nanoforge-dev/editor-rpc';

import { type EditorServer, createEditorServer, loadEnv } from '../../src';
import { ApiClient } from '../../src/api/api-client';
import { GitService } from '../../src/git/git-service';
import { TemplateCatalog } from '../../src/project/template-catalog';
import type { Session } from '../../src/session/session-store';
import { createLoopbackClient } from '../../src/testing';
import { PROJECT, createMockApi } from '../mocks/nanoforge-api';
import { gitCalls, nfRuns, writeFakeGit, writeFakeNf } from '../mocks/setup-tools';

const SIGNED_IN = 'accessToken=access-1; refreshToken=refresh-1';
const MANIFEST = {
  type: 'template',
  templates: [
    { name: 'default', path: 'templates/default' },
    { name: 'platformer', path: 'templates/platformer' },
  ],
};

let workspace: string;
let tools: string;
let remote: string;
let editor: EditorServer;
let clients: RpcClient[];
let tokens: number;

const raw = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const start = (mode: 'ONLINE' | 'OFFLINE' = 'ONLINE') => {
  const api = createMockApi({ gitToken: () => `git-token-${++tokens}` });
  editor = createEditorServer({
    env: loadEnv(
      {
        NODE_ENV: 'test',
        FS_ROOT: workspace,
        DATA_DIR: join(tools, 'data'),
        NF_CLI_PATH: writeFakeNf(tools),
        GIT_PATH: writeFakeGit(tools, PROJECT.gatewayProjectRegistryUrl, remote),
        ...(mode === 'ONLINE' && {
          PUBLIC_MODE: 'ONLINE',
          API_KEY: 'test-key',
          API_URL: 'https://api.test',
          SESSION_SECRET: 'secret',
        }),
      },
      workspace,
    ),
    version: '0.0.0-test',
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('https://raw.githubusercontent.com/NanoForge-dev/templates/HEAD/')
        ? Response.json(MANIFEST)
        : api.fetch(input, init)) as typeof fetch,
  });
};

const client = (cookies = SIGNED_IN) => {
  const created = createLoopbackClient(editor, cookies);
  clients.push(created);
  return created.api(ProjectsContract);
};

/** The commits of the remote's `main`, newest first, as `subject|author|email`. */
const pushed = () => {
  try {
    return raw(remote, 'log', '--format=%s|%an|%ae', 'main').split('\n');
  } catch {
    return [];
  }
};

const BLANK = { kind: 'blank', language: 'js', server: true, strict: false } as const;

/**
 * Someone pushes a commit to the remote from another computer, on `branch`. As on GitHub, the
 * first branch pushed to an empty repository becomes its default one.
 */
const pushElsewhere = (branch = 'main') => {
  const other = join(tools, `other-${branch}`);
  raw(tools, 'clone', '--quiet', remote, other);
  writeFileSync(join(other, 'README.md'), 'made elsewhere\n');
  raw(other, 'switch', '--quiet', '-c', branch);
  raw(other, 'add', '-A');
  raw(other, '-c', 'user.name=Bob', '-c', 'user.email=bob@test', 'commit', '-qm', 'readme');
  raw(other, 'push', '--quiet', 'origin', branch);
  raw(remote, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
};

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'nf-setup-'));
  tools = mkdtempSync(join(tmpdir(), 'nf-setup-tools-'));
  remote = join(tools, 'remote.git');
  raw(tools, 'init', '--quiet', '--bare', '-b', 'main', remote);
  clients = [];
  tokens = 0;
  start();
});

afterEach(() => {
  for (const created of clients) created.dispose();
  editor.dispose();
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
});

describe('setting up a hosted project', () => {
  it('generates the project, then pushes its one first commit with a fresh token', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    expect(await api.setupState({ id })).toEqual({ needed: true, pushOnly: false });

    const opened = await api.initialize({ id, ...BLANK });
    expect(opened).toMatchObject({ id, trusted: false });
    expect(nfRuns(tools)).toEqual([
      expect.objectContaining({
        cwd: workspace,
        name: 'pong',
        path: `.nf-init/${id}`,
        language: 'js',
        server: true,
        strict: false,
        packageManager: 'npm',
        git: false,
        install: false,
      }),
    ]);
    expect(existsSync(join(workspace, '.nf-init', id))).toBe(false);

    expect(pushed()).toEqual(['chore: set up the project with nf new|ada|ada@nanoforge.test']);
    expect(raw(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual([
      'nanoforge.config.ts',
      'package.json',
      'src/main.js',
    ]);

    const push = gitCalls(tools).find((call) => call.args.startsWith('push'))!;
    expect(push.args).toBe('push --quiet -u origin main');
    const header = `Authorization: Basic ${Buffer.from(`oauth2:git-token-${tokens}`).toString('base64')}`;
    expect(push.env).toContain(`GIT_CONFIG_VALUE_0=${header}`);
    expect(tokens).toBeGreaterThan(1);
    expect(gitCalls(tools).some((call) => /--force|\s-f(\s|$)|\+/.test(call.args))).toBe(false);
    expect(readFileSync(join(workspace, id, '.git/config'), 'utf8')).not.toContain('git-token');

    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
    await expect(api.initialize({ id, ...BLANK })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(pushed()).toHaveLength(1);
  });

  it('only pushes again after a failed push, also once the project opens again', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    writeFileSync(join(tools, 'push-fails'), '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(api.initialize({ id, ...BLANK })).rejects.toThrow(/unable to access/);
    expect(pushed()).toEqual([]);
    expect(await api.setupState({ id })).toEqual({ needed: true, pushOnly: true });

    editor.projects.close(id);
    await api.open({ gatewayId: PROJECT.id });
    expect(gitCalls(tools).filter((call) => call.args.startsWith('pull'))).toEqual([]);
    expect(await api.setupState({ id })).toEqual({ needed: true, pushOnly: true });

    rmSync(join(tools, 'push-fails'));
    await api.initialize({ id, kind: 'template', template: 'default' });
    expect(nfRuns(tools)).toHaveLength(1);
    expect(pushed()).toHaveLength(1);
    expect(raw(remote, 'ls-tree', '--name-only', 'main', 'src/')).toBe('src/main.js');
  });

  it('clones a never-pushed repository again when it opens, to see what it has now', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    editor.projects.close(id);
    pushElsewhere();

    await api.open({ gatewayId: PROJECT.id });
    expect(existsSync(join(workspace, id, 'README.md'))).toBe(true);
    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
  });

  it('runs one setup for calls made at the same time', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    const [first, second] = await Promise.all([
      api.initialize({ id, ...BLANK }),
      api.initialize({ id, ...BLANK }),
    ]);
    expect(second).toEqual(first);
    expect(nfRuns(tools)).toHaveLength(1);
    expect(pushed()).toHaveLength(1);
  });

  it('renders a template of the templates repository with fixed options', async () => {
    const api = client();
    expect(await api.templates(null)).toEqual({
      templates: [{ name: 'default' }, { name: 'platformer' }],
    });
    const { id } = await api.open({ gatewayId: PROJECT.id });
    await expect(
      api.initialize({ id, kind: 'template', template: 'unknown' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(nfRuns(tools)).toEqual([]);

    await api.initialize({ id, kind: 'template', template: 'platformer' });
    expect(nfRuns(tools)).toEqual([
      expect.objectContaining({
        template: 'NanoForge-dev/templates/platformer',
        language: 'ts',
        strict: true,
        packageManager: 'npm',
      }),
    ]);
  });

  it('refuses a session that did not open the project, and a signed-out one', async () => {
    const { id } = await client().open({ gatewayId: PROJECT.id });
    await expect(client().initialize({ id, ...BLANK })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(client('').initialize({ id, ...BLANK })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(client().setupState({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(nfRuns(tools)).toEqual([]);
  });

  it('answers a page reloaded in a new session as its model does, after a restart', async () => {
    const { id } = await client().open({ gatewayId: PROJECT.id });
    editor.dispose();
    start();
    const reloaded = client();
    /** The project page then offers to reopen the project (`/load?gatewayId=`). */
    await expect(reloaded.model({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(reloaded.setupState({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await reloaded.open({ gatewayId: PROJECT.id });
    expect(await reloaded.setupState({ id })).toEqual({ needed: true, pushOnly: false });
  });

  it('follows commits the repository got before the setup, on any branch', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    pushElsewhere('trunk');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(api.initialize({ id, ...BLANK })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/already has commits/),
    });
    expect(nfRuns(tools)).toEqual([]);
    expect(raw(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe(
      'refs/heads/trunk',
    );
    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
    expect(existsSync(join(workspace, id, 'README.md'))).toBe(true);
  });

  it('follows commits pushed between its first commit and their push', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    writeFileSync(join(tools, 'push-fails'), '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(api.initialize({ id, ...BLANK })).rejects.toThrow(/unable to access/);
    pushElsewhere();
    rmSync(join(tools, 'push-fails'));

    await expect(api.initialize({ id, ...BLANK })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
    expect(pushed()).toEqual(['readme|Bob|bob@test']);
    expect(existsSync(join(workspace, id, 'README.md'))).toBe(true);
    expect(existsSync(join(workspace, id, 'package.json'))).toBe(false);
  });

  it('keeps a first commit never pushed aside when the project opens on a repository with commits', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    writeFileSync(join(workspace, id, 'notes.txt'), 'written before setup existed\n');
    writeFileSync(join(tools, 'push-fails'), '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(api.initialize({ id, ...BLANK })).rejects.toThrow(/unable to access/);
    rmSync(join(tools, 'push-fails'));
    pushElsewhere();

    editor.projects.close(id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await api.open({ gatewayId: PROJECT.id });
    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
    expect(existsSync(join(workspace, id, 'README.md'))).toBe(true);
    expect(existsSync(join(workspace, id, 'package.json'))).toBe(false);
    expect(existsSync(join(workspace, id, 'notes.txt'))).toBe(false);

    const kept = readdirSync(join(workspace, '.nf-kept'));
    expect(kept).toEqual([expect.stringMatching(new RegExp(`^${id}-\\d+$`))]);
    const copy = join(workspace, '.nf-kept', kept[0]!);
    expect(readFileSync(join(copy, 'notes.txt'), 'utf8')).toContain('before setup');
    expect(raw(copy, 'log', '--format=%s')).toBe('chore: set up the project with nf new');
    expect(warn.mock.calls.flat().map(String).join('\n')).toContain(copy);
  });

  it('tells a repository whose commits are on another branch than its default one', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    pushElsewhere('dev');
    raw(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(api.initialize({ id, ...BLANK })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringMatching(/another branch than its default one/),
    });
    expect(nfRuns(tools)).toEqual([]);
    expect(pushed()).toEqual([]);
    expect(await api.setupState({ id })).toEqual({ needed: true, pushOnly: false });
  });

  it('keeps files written in an empty clone, and pulls the commits under them', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    editor.projects.close(id);
    writeFileSync(join(workspace, id, 'notes.txt'), 'written before setup existed\n');

    await api.open({ gatewayId: PROJECT.id });
    expect(gitCalls(tools).filter((call) => call.args.startsWith('pull'))).toEqual([]);
    editor.projects.close(id);

    pushElsewhere();
    await api.open({ gatewayId: PROJECT.id });
    expect(existsSync(join(workspace, id, 'README.md'))).toBe(true);
    expect(readFileSync(join(workspace, id, 'notes.txt'), 'utf8')).toContain('before setup');
    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
  });

  it("keeps nf new's output in the server's log", async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    writeFileSync(join(tools, 'nf-fails'), '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = await api.initialize({ id, ...BLANK }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: 'nf new failed: error: the schematic failed' });
    expect((error as { data?: unknown }).data).toBeUndefined();
    expect(warn.mock.calls.flat().map(String).join('\n')).toContain('/srv/secret/path');
  });

  it.each([
    ['another user signed in', { id: 'bob', name: 'bob', email: 'bob@test' }, 'FORBIDDEN'],
    ['its user signed out', null, 'UNAUTHORIZED'],
  ])('commits nothing once %s while it generates', async (_, next, code) => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    const asked = vi.spyOn(ApiClient.prototype, 'gatewayProject');
    vi.spyOn(TemplateCatalog.prototype, 'list').mockImplementation(async () => {
      asked.mock.lastCall![0].user = next as Session['user'];
      return { templates: [{ name: 'default' }] };
    });
    await expect(
      api.initialize({ id, kind: 'template', template: 'default' }),
    ).rejects.toMatchObject({ code });
    expect(nfRuns(tools)).toHaveLength(1);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(existsSync(join(workspace, id, 'package.json'))).toBe(false);
    expect(gitCalls(tools).filter(({ args }) => /\b(commit|push)\b/.test(args))).toEqual([]);
    expect(pushed()).toEqual([]);
  });

  it('does not push its first commit once another user signed in', async () => {
    const api = client();
    const { id } = await api.open({ gatewayId: PROJECT.id });
    const asked = vi.spyOn(ApiClient.prototype, 'gatewayProject');
    const { firstCommit } = GitService.prototype;
    vi.spyOn(GitService.prototype, 'firstCommit').mockImplementation(async function (
      this: GitService,
      ...args
    ) {
      await firstCommit.apply(this, args);
      asked.mock.lastCall![0].user = { id: 'bob', name: 'bob', email: 'bob@test' };
    });
    await expect(api.initialize({ id, ...BLANK })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(raw(join(workspace, id), 'log', '--format=%an')).toBe('ada');
    expect(pushed()).toEqual([]);
  });

  it('is never needed nor allowed in a local editor', async () => {
    editor.dispose();
    start('OFFLINE');
    mkdirSync(join(workspace, 'game'));
    const api = client('');
    const { id } = await api.open({ path: 'game' });
    expect(await api.setupState({ id })).toEqual({ needed: false, pushOnly: false });
    await expect(api.initialize({ id, ...BLANK })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
