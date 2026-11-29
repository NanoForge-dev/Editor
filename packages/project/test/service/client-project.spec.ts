import { describe, expect, it, vi } from 'vitest';

import {
  type ProjectModel,
  ProjectsContract,
  type RecentProject,
} from '@nanoforge-dev/editor-protocol';
import { type RpcClient, RpcError } from '@nanoforge-dev/editor-rpc';

import { ClientProject, memoryCacheFactory } from '../../src/service/client-project';

const MODEL: ProjectModel = { id: 'p', name: 'p', location: '/p', apps: [], diagnostics: [] };
const RECENT: RecentProject = {
  id: 'p',
  name: 'p',
  location: '/p',
  ref: { path: '/p' },
  openedAt: new Date(0),
};

type OnError = (error: RpcError) => void;

/** An RPC client whose streams the test refuses, and whose `recent` and `open` it gives. */
const fakeRpc = (projects: {
  recent: () => Promise<RecentProject[]>;
  open: () => Promise<{ id: string; name: string; trusted: boolean }>;
}) => {
  const streams: Record<string, OnError[]> = { changes: [], model: [] };
  /** Every new `fs.changes` stream after the first is refused at once. */
  let refuseNewStreams = false;
  /** Answers of `fs.list` the test holds back, in call order (else an empty tree). */
  const lists: Promise<[]>[] = [];
  let reconnected: (() => void) | undefined;
  const rpc = {
    api: (contract: unknown) =>
      contract === ProjectsContract
        ? projects
        : { list: () => lists.shift() ?? Promise.resolve([]) },
    subscribe: (
      _contract: unknown,
      topic: string,
      _params: unknown,
      _onEvent: unknown,
      handlers: { onError: OnError },
    ) => {
      streams[topic]!.push(handlers.onError);
      if (topic === 'changes' && refuseNewStreams && streams.changes!.length > 1)
        queueMicrotask(() => handlers.onError(new RpcError('NOT_FOUND', 'Project p is not open')));
      return { dispose: () => undefined };
    },
    onDidReconnect: (listener: () => void) => {
      reconnected = listener;
      return { dispose: () => undefined };
    },
  } as unknown as RpcClient;
  return {
    rpc,
    streams,
    lists,
    refuseNewStreams: () => (refuseNewStreams = true),
    reconnect: () => reconnected?.(),
    /** The server's sweep closed the project: its change stream is refused. */
    lose: () => streams.changes!.at(-1)!(new RpcError('NOT_FOUND', 'Project p is not open')),
  };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const start = async (server: ReturnType<typeof fakeRpc>, trusted = false) => {
  const project = new ClientProject(MODEL, server.rpc, memoryCacheFactory(), trusted);
  await project.fs.initialize();
  const lost = vi.fn();
  project.onDidLose(lost);
  return { project, lost };
};

describe('ClientProject reopen', () => {
  it('opens a project the server closed again, and follows it again', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: false })),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    expect(projects.open).toHaveBeenCalledWith({ path: '/p' });
    expect(server.streams.changes).toHaveLength(2);
    expect(server.streams.model).toHaveLength(2);
    expect(lost).not.toHaveBeenCalled();
    project.dispose();
  });

  it('gives up a project that comes back with another trust', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: true })),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    expect(lost).toHaveBeenCalledOnce();
    expect(server.streams.changes).toHaveLength(1);
    project.dispose();
  });

  it('gives up a project the recent list does not have, without opening anything', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([])),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: false })),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    expect(projects.open).not.toHaveBeenCalled();
    expect(lost).toHaveBeenCalledOnce();
    project.dispose();
  });

  it('gives up when the open fails', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi.fn(() => Promise.reject(new RpcError('NOT_FOUND', 'No project directory at /p'))),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    expect(lost).toHaveBeenCalledOnce();
    project.dispose();
  });

  it('opens nothing once disposed during the reopen', async () => {
    let answer!: (recent: RecentProject[]) => void;
    const projects = {
      recent: vi.fn(() => new Promise<RecentProject[]>((resolve) => (answer = resolve))),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: false })),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    project.dispose();
    answer([RECENT]);
    await settle();
    expect(projects.open).not.toHaveBeenCalled();
    expect(lost).not.toHaveBeenCalled();
  });

  it('opens a project lost again and again only once', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: false })),
    };
    const server = fakeRpc(projects);
    server.refuseNewStreams();
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    server.lose();
    server.lose();
    await settle();
    expect(projects.open).toHaveBeenCalledOnce();
    expect(lost).toHaveBeenCalledOnce();
    project.dispose();
  });

  it('tries again on the next loss when the open may pass', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi
        .fn()
        .mockRejectedValueOnce(new RpcError('UNAVAILABLE', 'Editor server unreachable'))
        .mockResolvedValue({ id: 'p', name: 'p', trusted: false }),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    server.lose();
    await settle();
    expect(lost).not.toHaveBeenCalled();
    server.lose();
    await settle();
    expect(projects.open).toHaveBeenCalledTimes(2);
    expect(server.streams.changes).toHaveLength(2);
    expect(lost).not.toHaveBeenCalled();
    project.dispose();
  });

  it('gives up a project lost again within 30 s of its reopen, not later', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: false })),
    };
    const later = fakeRpc(projects);
    const first = await start(later);
    later.lose();
    await settle();
    now.mockReturnValue(1_000_000 + 31_000);
    later.lose();
    await settle();
    expect(projects.open).toHaveBeenCalledTimes(2);
    expect(first.lost).not.toHaveBeenCalled();
    first.project.dispose();

    projects.open.mockClear();
    now.mockReturnValue(2_000_000);
    const soon = fakeRpc(projects);
    const second = await start(soon);
    soon.lose();
    await settle();
    now.mockReturnValue(2_000_000 + 29_000);
    soon.lose();
    await settle();
    expect(projects.open).toHaveBeenCalledOnce();
    expect(second.lost).toHaveBeenCalledOnce();
    second.project.dispose();
    now.mockRestore();
  });

  it('takes no refusal of a request sent before the reopen for a new loss', async () => {
    const projects = {
      recent: vi.fn(() => Promise.resolve([RECENT])),
      open: vi.fn(() => Promise.resolve({ id: 'p', name: 'p', trusted: false })),
    };
    const server = fakeRpc(projects);
    const { project, lost } = await start(server);
    let refuse!: (error: RpcError) => void;
    server.lists.push(new Promise<[]>((_resolve, reject) => (refuse = reject)));
    /** The reconnect's refresh is on its way when the stream reports the loss. */
    server.reconnect();
    server.lose();
    await settle();
    refuse(new RpcError('NOT_FOUND', 'Project p is not open'));
    await settle();
    expect(projects.open).toHaveBeenCalledOnce();
    expect(lost).not.toHaveBeenCalled();
    project.dispose();
  });
});
