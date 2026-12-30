import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';

import type { User } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { EditorEnv } from '../env/editor-env.type';
import type { ProjectFileSystem } from '../fs/fs-service';
import type { OpenProject } from '../project/project-registry';
import {
  type LinkRefusal,
  launchTokenCheck,
  linkWithToken,
  pathWithin,
  sameToken,
} from '../server/launch-token';
import type { Session, SessionStore } from '../session/session-store';
import { shortHash } from '../util/hash';

/** A listener the editor opened on the LAN for a share. */
export interface LanListener {
  readonly port: number;
  stop(): void;
}

/**
 * Opens the editor on `hostname`, the LAN address the share chose, on a free port
 * (`apps/editor/server/main.ts` gives Bun's), and hands each request it takes to `fromLan` before
 * the editor's `fetch`: its URL comes from the Host header, so it can't say which listener it is.
 */
export type ListenOnLan = (
  hostname: string,
  fromLan: (request: Request) => void,
) => LanListener | Promise<LanListener>;

/** The part of a WebSocket a share closes. */
export interface ShareSocket {
  readonly data: { readonly session: Session };
  close(): void;
}

export interface LanShareOptions {
  readonly env: EditorEnv;
  readonly sessions: SessionStore;
  readonly listen?: ListenOnLan | undefined;
}

const HOST_PARAM = 'host';
const NO_NAMES: readonly string[] = [];
const STOPPED_WHILE_STARTING = 'Sharing stopped while it started: share again';
/** 10/8, 172.16/12 and 192.168/16: a share never goes out on a public address. */
const PRIVATE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/** What a request without the guest token gets: the link to ask for is the host's. */
const GUEST_LINK: LinkRefusal = {
  page: 'This editor is shared: open the link its host gave you (it ends with <code>?token=…</code>).',
  error: 'Open the link the host of this shared editor gave you',
};

/**
 * The private IPv4 addresses of this machine's network interfaces, 192.168 first, then 10, then
 * 172.16/12 (a Docker bridge lives there).
 * shortcut: IPv6 addresses are left out, add them when a LAN without IPv4 asks for it.
 */
export const lanAddresses = (): string[] => {
  const rank = (address: string) =>
    address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : 2;
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && PRIVATE.test(entry.address))
    .map((entry) => entry.address)
    .sort((a, b) => rank(a) - rank(b));
};

/**
 * A local editor shared on the LAN (ADR 0008). Before a share, every session has full rights, as
 * a local editor always did. The session that shares, or that opened the host link (printed at
 * start, with a secret of its own), is the host. While a share is on, any other session is a
 * guest: it needs the guest token, joins with a display name, and reaches only the shared
 * projects. Host status never comes from the peer address: through a tunnel or a local proxy,
 * every guest would come from loopback. A session that was a guest stays one.
 */
export class LanShare {
  /** The secret of the host link. */
  private readonly _hostSecret = randomBytes(24).toString('base64url');
  private _token: string | undefined;
  /** The LAN address the share listens on and links to. */
  private _address: string | undefined;
  private _listener: LanListener | undefined;
  private _opening: Promise<LanListener> | undefined;
  private readonly _projects = new Set<string>();
  private readonly _sockets = new Set<ShareSocket>();
  /**
   * Requests that passed the guest gate: their session is a guest's even when the share stops
   * before they resolve it (a body still coming in), or it would get the local user's rights.
   */
  private readonly _guestRequests = new WeakSet<Request>();
  /** Requests the LAN listener took. */
  private readonly _lanRequests = new WeakSet<Request>();

  constructor(private readonly _options: LanShareOptions) {}

  /** Whether the editor is shared now. */
  get active(): boolean {
    return this._token !== undefined;
  }

  /** The host names guests send while the editor is shared (the DNS rebinding guard's list). */
  get hostNames(): readonly string[] {
    return this.active && this._address ? [this._address] : NO_NAMES;
  }

  /** `base` with the host link's secret: what the editor prints when it starts. */
  hostLink(base: string): string {
    const url = new URL(base);
    url.searchParams.set(HOST_PARAM, this._hostSecret);
    return url.href;
  }

  /** Whether a session is a guest: it reaches only the shared projects. */
  isGuest(session: Session): boolean {
    return session.mode === 'OFFLINE' && (session.guest === true || (this.active && !session.host));
  }

  /** Whether a session may reach an open project: a guest, only a shared one, once it joined. */
  mayEnter(session: Session, projectId: string): boolean {
    if (!this.isGuest(session)) return true;
    return session.user !== null && this.active && this._projects.has(projectId);
  }

  /** The files of a project, as the session may reach them: a guest's leave the host's settings out. */
  files(session: Session, project: OpenProject): ProjectFileSystem {
    return this.isGuest(session) ? project.fs.forGuests : project.fs;
  }

  /** Throws FORBIDDEN for a guest: `what` stays with the host. */
  requireHost(session: Session, what: string): void {
    if (this.isGuest(session))
      throw new RpcError('FORBIDDEN', `${what} is for the host of this shared editor`);
  }

  /**
   * Marks a guest's session as one: it loses the local user (a guest is never the OS user) and
   * stays a guest after the share. Call it on every session a request resolves, with the request.
   */
  admit(session: Session, request?: Request): void {
    if (session.guest || session.mode !== 'OFFLINE') return;
    if (!this.isGuest(session) && !(request && this._guestRequests.has(request))) return;
    session.guest = true;
    session.user = null;
  }

  /**
   * A guest takes a display name; the id it was given first stays. The id comes from `key`, a
   * secret its browser keeps (`GUEST_COOKIE`): after a restart, with the sessions gone, it is the
   * same guest with its settings. Everyone sees the id, and none finds the key from it.
   */
  join(session: Session, name: string, key: string): User {
    if (session.mode !== 'OFFLINE' || !this.isGuest(session))
      throw new RpcError('FORBIDDEN', 'Only a guest of a shared editor joins with a name');
    this.admit(session);
    session.user = { id: session.user?.id ?? `guest-${shortHash(key, 32)}`, name };
    return session.user;
  }

  /**
   * The gate of a shared editor, after the host guard and the launch token. The host link makes
   * the session the host and goes to the page without the secret; it is not taken on the LAN
   * listener, which only guests need. While a share is on, a request of another session needs
   * the guest token, as the launch token is checked (cookie, or a link that sets it).
   */
  async check(request: Request): Promise<Response | undefined> {
    if (this._options.env.mode !== 'OFFLINE') return undefined;
    if (!this._token && !request.url.includes(`${HOST_PARAM}=`)) return undefined;
    const url = new URL(request.url);
    const secret = url.searchParams.get(HOST_PARAM);
    if (
      secret &&
      request.method === 'GET' &&
      !this._lanRequests.has(request) &&
      sameToken(secret, this._hostSecret)
    ) {
      const { session, setCookies } = await this._options.sessions.resolve(
        request.headers.get('cookie'),
      );
      session.host = true;
      session.guest = false;
      session.user = this._options.sessions.localUser();
      url.searchParams.delete(HOST_PARAM);
      const headers = new Headers({ location: pathWithin(url), 'cache-control': 'no-store' });
      for (const cookie of setCookies) headers.append('set-cookie', cookie);
      return new Response(null, { status: 303, headers });
    }
    if (!this._token) return undefined;
    const { session } = await this._options.sessions.resolve(request.headers.get('cookie'), {
      create: false,
    });
    if (session.host) return undefined;
    const refused = launchTokenCheck(this._token, request, GUEST_LINK);
    if (!refused) this._guestRequests.add(request);
    return refused;
  }

  /**
   * Whether a request carries the guest token (cookie or link): it then skips the launch token,
   * which guests on the LAN never had.
   */
  carriesToken(request: Request): boolean {
    return this._token !== undefined && launchTokenCheck(this._token, request)?.status !== 401;
  }

  /**
   * Shares an open project. The first share opens the editor on the LAN with a new guest token,
   * and closes the sockets of every other session, opened before the share: they come back
   * through the guest gate. The session that shares becomes the host. Resolves with the guests'
   * link.
   */
  async start(session: Session, projectId: string): Promise<{ link: string }> {
    this.requireHost(session, 'Sharing');
    const { listen } = this._options;
    if (!listen)
      throw new RpcError('PRECONDITION_FAILED', 'This editor cannot open itself on the LAN');
    session.host = true;
    if (!this._opening) {
      const [address] = lanAddresses();
      if (!address)
        throw new RpcError(
          'PRECONDITION_FAILED',
          'This computer has no private LAN address: connect it to a network, then share again',
        );
      /** The token first: the new listener checks it from its first request. */
      this._token = randomBytes(24).toString('base64url');
      this._address = address;
      const opening = Promise.resolve().then(() =>
        listen(address, (request) => this._lanRequests.add(request)),
      );
      this._opening = opening;
      try {
        const listener = await opening;
        if (this._opening !== opening) {
          listener.stop();
          throw new RpcError('CONFLICT', STOPPED_WHILE_STARTING);
        }
        this._listener = listener;
      } catch (error) {
        if (this._opening === opening) this._reset();
        throw error;
      }
      /** Once the share is open: a failed one leaves the other sessions as they were. */
      for (const socket of this._guestSockets()) socket.close();
    }
    const pending = this._opening;
    const listener = await pending;
    if (!listener || this._opening !== pending || !this._token || !this._address)
      throw new RpcError('CONFLICT', STOPPED_WHILE_STARTING);
    this._projects.add(projectId);
    return {
      link: linkWithToken(
        `http://${this._address}:${listener.port}/project/${encodeURIComponent(projectId)}`,
        this._token,
      ),
    };
  }

  /**
   * Ends the share: the LAN listener stops, the guest token goes (the next share has a new one),
   * and the guests' open sockets close, since the token is only checked before the upgrade. The
   * host keeps its session.
   */
  stop(): void {
    const guests = this._guestSockets();
    this._reset();
    for (const socket of guests) socket.close();
  }

  /**
   * Follows an open WebSocket, so a share can close it. One whose upgrade passed before a share
   * started, and opens after, closes at once: it comes back through the guest gate.
   */
  track(socket: ShareSocket): void {
    this._sockets.add(socket);
    const { session } = socket.data;
    if (session.guest || !this.isGuest(session)) return;
    this.admit(session);
    socket.close();
  }

  /** What a request without the right token is told: guests on the LAN, the host's link. */
  refusalFor(request: Request): LinkRefusal | undefined {
    return this._lanRequests.has(request) ? GUEST_LINK : undefined;
  }

  untrack(socket: ShareSocket): void {
    this._sockets.delete(socket);
  }

  /** Back to no share, the sockets left as they are. */
  private _reset(): void {
    this._token = undefined;
    this._address = undefined;
    this._projects.clear();
    this._listener?.stop();
    this._listener = undefined;
    this._opening = undefined;
  }

  /** The open sockets of guests, their sessions marked as guests'. */
  private _guestSockets(): ShareSocket[] {
    const guests = [...this._sockets].filter((socket) => this.isGuest(socket.data.session));
    for (const socket of guests) this.admit(socket.data.session);
    return guests;
  }
}
