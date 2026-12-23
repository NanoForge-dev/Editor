/**
 * Test helpers: an RpcClient connected in memory to an editor server (no network, no Bun).
 * Used by server-core tests and by client packages' integration tests.
 */
import { ProjectsContract } from '@nanoforge-dev/editor-protocol';
import { RpcClient, type SocketLike } from '@nanoforge-dev/editor-rpc';

import type { EditorServer, ServerSocket, SocketData } from './server/editor-server.type';

export { CollabTab, disconnect, until } from './collab/collab-tab';

/** A loopback name: the server only answers to those and `ALLOWED_HOSTS` (DNS rebinding). */
export const TEST_ORIGIN = 'http://editor.localhost';

class LoopbackSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  onmessage: SocketLike['onmessage'] = null;
  private _server: ServerSocket | undefined;

  constructor(
    private readonly _editor: EditorServer,
    url: string,
    cookie: () => string,
    origin: string,
  ) {
    const request = new Request(url.replace(/^ws/, 'http'), {
      headers: { origin, cookie: cookie() },
    });
    void _editor
      .fetch(request, (_request, { data }) => {
        this._server = this._serverSide(data);
        return true;
      })
      .then(() => {
        if (!this._server) {
          this.readyState = 3;
          this.onclose?.({});
          return;
        }
        _editor.websocket.open(this._server);
        this.readyState = 1;
        this.onopen?.({});
      });
  }

  send(data: string): void {
    if (this._server) this._editor.websocket.message(this._server, data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this._server) this._editor.websocket.close(this._server);
    this.onclose?.({});
  }

  private _serverSide(data: SocketData): ServerSocket {
    return {
      data,
      send: (message) => {
        queueMicrotask(() => this.onmessage?.({ data: message }));
        return message.length;
      },
      close: () => this.close(),
    };
  }
}

/**
 * An RpcClient whose HTTP calls and WebSocket go straight to `editor` (cookies included).
 * `cookies`: sent with every request too, e.g. the NanoForge website's tokens of a signed-in user
 * (`accessToken=…; refreshToken=…`) for a hosted editor; a function when they change. `origin`:
 * where the page is, e.g. a shared editor's LAN address for a guest.
 */
export const createLoopbackClient = (
  editor: EditorServer,
  cookies: string | (() => string) = '',
  origin = TEST_ORIGIN,
): RpcClient => {
  /** The cookies the server set, by name. */
  const jar = new Map<string, string>();
  const cookie = () =>
    [...jar.values(), typeof cookies === 'string' ? cookies : cookies()].filter(Boolean).join('; ');
  return new RpcClient({
    baseUrl: origin,
    reconnectDelays: [10],
    fetch: async (url, init) => {
      const request = new Request(String(url), {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string>),
          origin,
          cookie: cookie(),
        },
      });
      const response = (await editor.fetch(request))!;
      for (const set of response.headers.getSetCookie()) {
        const pair = set.split(';')[0]!;
        jar.set(pair.slice(0, pair.indexOf('=')), pair);
      }
      return response;
    },
    createSocket: (url) => new LoopbackSocket(editor, url, cookie, origin),
  });
};

/**
 * Opens a local project in a trusted folder (its code may run: builds, games, plugins), as a
 * user who chose "Trust and open". Resolves with its id.
 */
export const openTrustedProject = async (client: RpcClient, path: string): Promise<string> => {
  const projects = client.api(ProjectsContract);
  const opened = await projects.open({ path });
  if (opened.trusted) return opened.id;
  await projects.trust({ id: opened.id });
  return (await projects.open({ path })).id;
};
