/**
 * Entry of the editor server (`nf editor` runs `bun dist/index.js`): serves the RPC endpoint,
 * the WebSocket, plugin files and the built UI.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  type SocketData,
  createEditorServer,
  linkWithToken,
  loadEnv,
} from '@nanoforge-dev/editor-server-core';

import pkg from '../package.json' with { type: 'json' };

const env = loadEnv();

/** What every listener of the editor runs: the one it starts with, and a share's on the LAN. */
const handlers = {
  fetch: (request: Request, bun: Bun.Server<SocketData>) =>
    editor.fetch(request, (upgradeRequest, options) => bun.upgrade(upgradeRequest, options)),
  websocket: {
    open: (socket: Bun.ServerWebSocket<SocketData>) => editor.websocket.open(socket),
    message: (socket: Bun.ServerWebSocket<SocketData>, message: string | Buffer) =>
      editor.websocket.message(socket, message),
    drain: (socket: Bun.ServerWebSocket<SocketData>) => editor.websocket.drain(socket),
    close: (socket: Bun.ServerWebSocket<SocketData>) => editor.websocket.close(socket),
  },
};
const staticDir = process.env.EDITOR_STATIC_DIR ?? join(import.meta.dir, 'client');
const editor = createEditorServer({
  env: {
    ...env,
    bundledPluginsDir: env.bundledPluginsDir ?? join(import.meta.dir, 'plugins'),
    /** Next to the built server, or the sources' `tutorial/` when run from them (dev). */
    tutorialDir:
      env.tutorialDir ??
      [join(import.meta.dir, 'tutorial'), join(import.meta.dir, '../tutorial')].find((dir) =>
        existsSync(dir),
      ),
  },
  version: pkg.version,
  ...(process.env.EDITOR_NO_STATIC ? {} : { staticDir }),
  /** A share opens the editor on its LAN address too, on a free port, until it stops. */
  listenOnLan: (hostname, fromLan) => {
    const lan = Bun.serve<SocketData>({
      ...handlers,
      fetch: (request, bun) => {
        fromLan(request);
        return handlers.fetch(request, bun);
      },
      hostname,
      port: 0,
    });
    return { port: lan.port!, stop: () => void lan.stop(true) };
  },
});
await editor.start();

const server = Bun.serve<SocketData>({ ...handlers, hostname: env.host, port: env.port });

const link = env.launchToken ? linkWithToken(server.url.href, env.launchToken) : server.url.href;
const logger = editor.logs.getLogger('server');
logger.info(`NanoForge editor ${pkg.version} (${env.mode}) on ${link}`);
if (env.mode === 'OFFLINE')
  logger.info(
    `Host link, to keep every right while the editor is shared on the LAN: ${editor.share.hostLink(link)}`,
  );

const shutdown = () => {
  editor.dispose();
  void server.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
