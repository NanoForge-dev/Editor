import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type LogEntry, LoggerService } from '@nanoforge-dev/editor-kernel';
import type { User } from '@nanoforge-dev/editor-protocol';

import type { ApiClient, GatewayProject } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import type { GitService } from '../../src/git/git-service';
import { ProjectRegistry, gatewayProjectRoot } from '../../src/project/project-registry';
import type { Session } from '../../src/session/session-store';

const user: User = { id: 'user-1', name: 'Ada' };

let workspace: string;
let dataDir: string;
let entries: LogEntry[];
const registries: ProjectRegistry[] = [];
const git = { clone: 0, pull: 0 };
/**
 * What the stand-in's clone holds (commits, and whether it pushed them: `upstream`), and whether
 * its remote has commits.
 */
const repository = { commits: true, upstream: true, remote: true };

beforeEach(() => {
  workspace = mkdtempSync(join(import.meta.dirname, '../.tmp-project-registry-'));
  dataDir = join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor');
  mkdirSync(join(workspace, 'pong'));
  writeFileSync(join(workspace, 'pong/package.json'), JSON.stringify({ name: 'pong' }));
  entries = [];
  git.clone = git.pull = 0;
  Object.assign(repository, { commits: true, upstream: true, remote: true });
});

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
  rmSync(workspace, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const session = (mode: Session['mode'], signedIn = true): Session => ({
  id: `session-${Math.random()}`,
  mode,
  user: signedIn ? user : null,
  tokens: null,
  projects: new Set(),
  lastSeen: Date.now(),
  sockets: 0,
});

/** A git stand-in: a clone writes the project folder, as the real one does. */
const fakeGit = {
  isRepository: (path: string) => existsSync(join(path, '.git')),
  clone: async (_url: string, path: string) => {
    git.clone++;
    mkdirSync(join(path, '.git'), { recursive: true });
    if (repository.commits)
      writeFileSync(join(path, 'package.json'), JSON.stringify({ name: 'remote' }));
  },
  pull: async () => {
    git.pull++;
  },
  hasCommits: async () => repository.commits,
  hasUpstream: async () => repository.commits && repository.upstream,
  remoteHasCommits: async () => repository.remote,
} as unknown as GitService;

const gateway: GatewayProject = {
  name: 'Remote pong',
  gatewayProjectRegistryUrl: 'https://git.test/ada/pong.git',
  gatewayProjectRegistryMetadata: { dir: null },
  token: 'git-token',
} as GatewayProject;

const create = (mode: Session['mode'], opening?: () => void) => {
  const env = loadEnv(
    {
      NODE_ENV: 'test',
      FS_ROOT: workspace,
      DATA_DIR: dataDir,
      ...(mode === 'ONLINE' && {
        PUBLIC_MODE: 'ONLINE',
        API_KEY: 'test-key',
        API_URL: 'https://api.test',
        SESSION_SECRET: 'secret',
      }),
    },
    workspace,
  );
  const logs = new LoggerService();
  logs.addSink((entry) => entries.push(entry));
  const api = {
    gatewayProject: async () => {
      opening?.();
      return gateway;
    },
  } as unknown as ApiClient;
  const registry = new ProjectRegistry(env, fakeGit, api, logs.getLogger('projects'));
  registries.push(registry);
  return registry;
};

const closed = (registry: ProjectRegistry) => {
  const ids: string[] = [];
  registry.onDidClose((id) => ids.push(id));
  return ids;
};

describe('ProjectRegistry', () => {
  it('gives the same open project to every session, until it is closed', async () => {
    const registry = create('OFFLINE');
    const ids = closed(registry);
    const first = await registry.open(session('OFFLINE'), { path: 'pong' });
    expect(await registry.open(session('OFFLINE'), { path: 'pong' })).toBe(first);

    registry.close(first.id);
    registry.close(first.id);
    expect(ids).toEqual([first.id]);
    expect(() => registry.get(session('OFFLINE'), first.id)).toThrow(/is not open/);
    expect(await registry.open(session('OFFLINE'), { path: 'pong' })).not.toBe(first);
  });

  it('refuses a folder outside the root, a missing one and a local folder online', async () => {
    const registry = create('OFFLINE');
    await expect(registry.open(session('OFFLINE'), { path: '../x' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(registry.open(session('OFFLINE'), { path: 'missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(create('ONLINE').open(session('ONLINE'), { path: 'pong' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('gives a project to the user who opened it, not to who signed in meanwhile', async () => {
    const bob: User = { id: 'user-2', name: 'Bob' };
    const shared = session('ONLINE');
    const registry = create('ONLINE', () => (shared.user = bob));
    await expect(registry.open(shared, { gatewayId: 'p1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect([...shared.projects]).toEqual([]);
    expect(await registry.recent(bob)).toEqual([]);
  });

  it('sweeps only the projects nobody uses and nobody asked for lately', async () => {
    const registry = create('OFFLINE');
    const ids = closed(registry);
    mkdirSync(join(workspace, 'other'));
    const pong = await registry.open(session('OFFLINE'), { path: 'pong' });
    const other = await registry.open(session('OFFLINE'), { path: 'other' });
    const now = Date.now();

    registry.sweep(() => false, 60_000, now);
    expect(registry.openIds.sort()).toEqual([pong.id, other.id].sort());

    registry.sweep((id) => id === pong.id, 60_000, now + 120_000);
    expect(registry.openIds).toEqual([pong.id]);
    expect(ids).toEqual([other.id]);
  });

  it('closes a project in use when its folder is trusted, and opens it again trusted', async () => {
    const registry = create('OFFLINE');
    const ids = closed(registry);
    const editor = session('OFFLINE');
    const project = await registry.open(editor, { path: 'pong' });
    expect(project.trusted).toBe(false);
    expect(() => registry.assertTrusted(project, 'Play')).toThrow(/trust pong first/);

    await registry.trustProject(project);
    expect(ids).toEqual([project.id]);
    expect(editor.projects.has(project.id)).toBe(true);
    expect(() => registry.get(editor, project.id)).toThrow(/is not open/);
    const reopened = await registry.open(editor, { path: 'pong' });
    expect(reopened.id).toBe(project.id);
    expect(reopened.trusted).toBe(true);
    expect(() => registry.assertTrusted(reopened, 'Play')).not.toThrow();
  });

  it('refuses to trust a hosted project', async () => {
    const registry = create('ONLINE');
    const project = await registry.open(session('ONLINE'), { gatewayId: 'pong' });
    await expect(registry.trustProject(project)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(() => registry.assertTrusted(project, 'Play')).toThrow(/not available in a hosted/);
  });

  it('clones a gateway project once, then pulls it only when it opens again', async () => {
    const registry = create('ONLINE');
    const owner = session('ONLINE');
    const project = await registry.open(owner, { gatewayId: 'pong' });
    expect(project.id).toBe('gw-pong');
    expect(project.trusted).toBe(false);
    expect(project.name).toBe('remote');
    expect(git).toMatchObject({ clone: 1, pull: 0 });

    await registry.open(session('ONLINE'), { gatewayId: 'pong' });
    expect(git).toMatchObject({ clone: 1, pull: 0 });

    registry.close(project.id);
    await registry.open(owner, { gatewayId: 'pong' });
    expect(git).toMatchObject({ clone: 1, pull: 1 });
  });

  it('follows a never-pushed clone to its remote when it opens again', async () => {
    Object.assign(repository, { commits: false, remote: false });
    const registry = create('ONLINE');
    const owner = session('ONLINE');
    const reopen = async () => {
      registry.close('gw-pong');
      return registry.open(owner, { gatewayId: 'pong' });
    };
    const project = await registry.open(owner, { gatewayId: 'pong' });
    await reopen();
    expect(git).toMatchObject({ clone: 2, pull: 0 });

    writeFileSync(join(project.root, 'notes.txt'), 'written before projects were set up');
    await reopen();
    expect(git).toMatchObject({ clone: 2, pull: 0 });
    repository.remote = true;
    await reopen();
    expect(git).toMatchObject({ clone: 2, pull: 1 });
    expect(readFileSync(join(project.root, 'notes.txt'), 'utf8')).toContain('written');

    Object.assign(repository, { commits: true, upstream: false, remote: false });
    await reopen();
    expect(git).toMatchObject({ clone: 2, pull: 1 });
    repository.remote = true;
    await reopen();
    expect(git).toMatchObject({ clone: 3, pull: 1 });
    expect(existsSync(join(project.root, 'notes.txt'))).toBe(false);
    const [kept, ...others] = readdirSync(join(workspace, '.nf-kept'));
    expect(others).toEqual([]);
    expect(kept).toMatch(/^gw-pong-\d+$/);
    expect(readFileSync(join(workspace, '.nf-kept', kept!, 'notes.txt'), 'utf8')).toContain(
      'written',
    );

    repository.upstream = true;
    await reopen();
    expect(git).toMatchObject({ clone: 3, pull: 2 });
  });

  it('opens an empty repository whose project folder does not exist yet', async () => {
    repository.commits = false;
    gateway.gatewayProjectRegistryMetadata = { dir: 'game' };
    try {
      const project = await create('ONLINE').open(session('ONLINE'), { gatewayId: 'pong' });
      expect(project.root).toBe(join(workspace, 'gw-pong', 'game'));
      expect(project.model.get().apps).toEqual([]);
    } finally {
      gateway.gatewayProjectRegistryMetadata = { dir: null };
    }
  });

  it('gives a gateway project only to the sessions that opened it', async () => {
    const registry = create('ONLINE');
    const owner = session('ONLINE');
    const project = await registry.open(owner, { gatewayId: 'pong' });
    expect(registry.get(owner, project.id)).toBe(project);
    expect(() => registry.get(session('ONLINE'), project.id)).toThrow(/is not open/);
    expect(() => registry.get(session('ONLINE', false), project.id)).toThrow(/is not open/);
  });

  it('refuses a gateway project offline, and a malformed gateway id', async () => {
    await expect(
      create('OFFLINE').open(session('OFFLINE'), { gatewayId: 'pong' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      create('ONLINE').open(session('ONLINE'), { gatewayId: '../pong' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(git.clone).toBe(0);
  });

  it('replaces an unreadable recent-projects.json on the next write', async () => {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, 'recent-projects.json');
    writeFileSync(file, '{ not json');
    const registry = create('OFFLINE');
    expect(await registry.recent(user)).toEqual([]);

    const project = await registry.open(session('OFFLINE'), { path: 'pong' });
    const store = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { id: string }[]>;
    expect(Object.keys(store)).toEqual([user.id]);
    expect(store[user.id]!.map((entry) => entry.id)).toEqual([project.id]);
    expect((await registry.recent(user))[0]!.openedAt).toBeInstanceOf(Date);
    expect(
      entries.some((entry) => entry.message === 'Ignoring unreadable recent-projects.json'),
    ).toBe(true);
  });
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const clone = () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-gateway-'));
  roots.push(root);
  mkdirSync(join(root, '.git/hooks'), { recursive: true });
  mkdirSync(join(root, 'game'));
  symlinkSync('.git', join(root, 'sub'));
  return root;
};

describe('gatewayProjectRoot', () => {
  it('takes the clone, or the folder its dir names inside it', async () => {
    const root = clone();
    expect(await gatewayProjectRoot(root, null)).toBe(root);
    expect(await gatewayProjectRoot(root, 'game')).toBe(join(root, 'game'));
  });

  it('never roots a project in the clone .git folder, nor outside the clone', async () => {
    const root = clone();
    for (const dir of ['.git', '.git/hooks', '.GIT', 'game/../.git', 'sub', '..', '/etc'])
      await expect(gatewayProjectRoot(root, dir), dir).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
  });
});

describe('ProjectRegistry.locate', () => {
  let root: string;
  let hosted: ProjectRegistry;

  beforeEach(() => {
    root = mkdtempSync(join(import.meta.dirname, '../.tmp-registry-'));
    cpSync(join(import.meta.dirname, '../fixtures/pong-network'), join(root, 'pong'), {
      recursive: true,
    });
    const env = loadEnv(
      {
        NODE_ENV: 'test',
        PUBLIC_MODE: 'ONLINE',
        API_KEY: 'key',
        SESSION_SECRET: 'x'.repeat(32),
        FS_ROOT: root,
        DATA_DIR: join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor'),
      },
      root,
    );
    /** Hosted `locate` reaches neither git nor the API. */
    const unused = new Proxy(
      {},
      {
        get: (_target, key) => () => {
          throw new Error(`unexpected call to ${String(key)}`);
        },
      },
    );
    hosted = new ProjectRegistry(
      env,
      unused as GitService,
      unused as ApiClient,
      new LoggerService().getLogger('projects'),
    );
  });

  afterEach(() => {
    hosted.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses on a hosted editor before looking at the folder', async () => {
    const refusal = (path: string) =>
      hosted.locate(path).then(
        () => 'located',
        (error: { code: string; message: string }) => `${error.code}: ${error.message}`,
      );
    /** One answer for an existing, a missing and an outside folder: nothing about them leaks. */
    const answers = await Promise.all(['pong', 'missing-folder', '../outside'].map(refusal));
    expect(answers).toEqual(Array(3).fill(answers[0]));
    expect(answers[0]).toMatch(/^FORBIDDEN: /);
  });
});
