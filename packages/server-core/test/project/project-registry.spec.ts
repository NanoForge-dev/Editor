import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type LogEntry, LoggerService } from '@nanoforge-dev/editor-kernel';
import type { User } from '@nanoforge-dev/editor-protocol';

import type { ApiClient, GatewayProject } from '../../src/api/api-client';
import { loadEnv } from '../../src/env/load-env';
import type { GitService } from '../../src/git/git-service';
import { ProjectRegistry } from '../../src/project/project-registry';
import type { Session } from '../../src/session/session-store';

const user: User = { id: 'user-1', name: 'Ada' };

let workspace: string;
let dataDir: string;
let entries: LogEntry[];
const registries: ProjectRegistry[] = [];
const git = { clone: 0, pull: 0 };

beforeEach(() => {
  workspace = mkdtempSync(join(import.meta.dirname, '../.tmp-project-registry-'));
  dataDir = join(mkdtempSync(join(tmpdir(), 'nf-data-')), 'editor');
  mkdirSync(join(workspace, 'pong'));
  writeFileSync(join(workspace, 'pong/package.json'), JSON.stringify({ name: 'pong' }));
  entries = [];
  git.clone = git.pull = 0;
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
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name: 'remote' }));
  },
  pull: async () => {
    git.pull++;
  },
} as unknown as GitService;

const gateway: GatewayProject = {
  name: 'Remote pong',
  gatewayProjectRegistryUrl: 'https://git.test/ada/pong.git',
  gatewayProjectRegistryMetadata: { dir: null },
  token: 'git-token',
} as GatewayProject;

const create = (mode: Session['mode']) => {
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
  const api = { gatewayProject: async () => gateway } as unknown as ApiClient;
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
