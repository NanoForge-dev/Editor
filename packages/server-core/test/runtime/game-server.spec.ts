import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GameServerProcess } from '../../src/runtime/game-server';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nf-game-server-'));
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const createServer = (bunPath: string) =>
  new GameServerProcess({
    app: 'server',
    run: 'run-1',
    cwd: dir,
    main: join(dir, 'main.js'),
    files: {},
    env: {},
    dataDir: dir,
    bunPath,
  });

/** Starts the server and resolves with the exit code it reports. */
const exitCodeOf = (server: GameServerProcess): Promise<number | null | undefined> =>
  new Promise((resolve, reject) => {
    server.onEvent((event) => {
      if (event.type === 'server' && event.state === 'exited') resolve(event.exitCode);
    });
    server.start().catch(reject);
  });

describe('GameServerProcess', () => {
  it('keeps the exit code when a message is sent to a process that is exiting', async () => {
    const bun = join(dir, 'bun');
    const source = `process.send({ type: 'bridge', event: 'hello', args: [] }, () => process.exit(3));`;
    await writeFile(bun, `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
    const server = createServer(bun);
    server.onEvent((event) => {
      if (event.type !== 'bridge') return;
      /** Blocks this thread until the process is gone, so the write fails before its exit is seen. */
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      server.send('welcome');
    });
    expect(await exitCodeOf(server)).toBe(3);
  });

  it('reports a process that cannot start as exited without a code', async () => {
    expect(await exitCodeOf(createServer(join(dir, 'missing')))).toBeNull();
  });
});
