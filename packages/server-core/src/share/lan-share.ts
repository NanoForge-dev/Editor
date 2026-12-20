import { randomBytes, randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';

import type { User } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { EditorEnv } from '../env/editor-env.type';
import { launchTokenCheck, linkWithToken, sameToken } from '../server/launch-token';
import type { Session, SessionStore } from '../session/session-store';

/** A listener the editor opened on the LAN for a share. */
export interface LanListener {
  readonly port: number;
  stop(): void;
}

/** Opens the editor on every address, on a free port (`apps/editor/server/main.ts` gives Bun's). */
export type ListenOnLan = () => LanListener | Promise<LanListener>;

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

/**
 * The IPv4 addresses of this machine's network interfaces, private LAN ranges first (a Docker
 * bridge, also private, comes after 192.168 and 10).
 * shortcut: IPv6 addresses are left out, add them when a LAN without IPv4 asks for it.
 */
export const lanAddresses = (): string[] => {
  const rank = (address: string) =>
    address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : 2;
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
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
  private _listener: LanListener | undefined;
  private _opening: Promise<LanListener> | undefined;
  /** Where guests reach the editor, best first: set while a share is on. */
  private _addresses: string[] = [];
  private readonly _projects = new Set<string>();
  private readonly _sockets = new Set<ShareSocket>();

  constructor(private readonly _options: LanShareOptions) {}

  /** Whether the editor is shared now. */
  get active(): boolean {
    return this._token !== undefined;
  }

  /** The host names guests send while the editor is shared (the DNS rebinding guard's list). */
  get hostNames(): readonly string[] {
    return this.active ? this._addresses : [];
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

  /** Throws FORBIDDEN for a guest: `what` stays with the host. */
  requireHost(session: Session, what: string): void {
    if (this.isGuest(session))
      throw new RpcError('FORBIDDEN', `${what} is for the host of this shared editor`);
  }

  /**
   * Marks a guest's session as one: it loses the local user (a guest is never the OS user) and
   * stays a guest after the share. Call it on every session a request resolves.
   */
  admit(session: Session): void {
    if (session.guest || !this.isGuest(session)) return;
    session.guest = true;
    session.user = null;
  }

  /** A guest takes a display name; the id it was given first stays. */
  join(session: Session, name: string): User {
    if (session.mode !== 'OFFLINE' || !this.isGuest(session))
      throw new RpcError('FORBIDDEN', 'Only a guest of a shared editor joins with a name');
    this.admit(session);
    session.user = { id: session.user?.id ?? `guest-${randomUUID()}`, name };
    return session.user;
  }

  /**
   * The gate of a shared editor, after the host guard and the launch token. The host link makes
   * the session the host and goes to the page without the secret. While a share is on, a request
   * of another session needs the guest token, as the launch token is checked (cookie, or a link
   * that sets it).
   */
  async check(request: Request): Promise<Response | undefined> {
    if (this._options.env.mode !== 'OFFLINE') return undefined;
    const url = new URL(request.url);
    const secret = url.searchParams.get(HOST_PARAM);
    if (secret && request.method === 'GET' && sameToken(secret, this._hostSecret)) {
      const { session, setCookies } = await this._options.sessions.resolve(
        request.headers.get('cookie'),
      );
      session.host = true;
      session.guest = false;
      session.user ??= this._options.sessions.localUser();
      url.searchParams.delete(HOST_PARAM);
      const headers = new Headers({
        location: `${url.pathname}${url.search}`,
        'cache-control': 'no-store',
      });
      for (const cookie of setCookies) headers.append('set-cookie', cookie);
      return new Response(null, { status: 303, headers });
    }
    if (!this._token) return undefined;
    const { session } = await this._options.sessions.resolve(request.headers.get('cookie'), {
      create: false,
    });
    if (session.host) return undefined;
    return launchTokenCheck(this._token, request);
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
   * and the session that shares becomes the host. Resolves with the guests' link.
   */
  async start(session: Session, projectId: string): Promise<{ link: string }> {
    this.requireHost(session, 'Sharing');
    const { listen } = this._options;
    if (!listen)
      throw new RpcError('PRECONDITION_FAILED', 'This editor cannot open itself on the LAN');
    if (!this._opening) {
      const found = lanAddresses();
      if (!found.length)
        throw new RpcError(
          'PRECONDITION_FAILED',
          'This computer has no LAN address: connect it to a network, then share again',
        );
      this._opening = Promise.resolve(listen());
      try {
        this._listener = await this._opening;
      } catch (error) {
        this._opening = undefined;
        throw error;
      }
      this._addresses = found;
      this._token = randomBytes(24).toString('base64url');
    }
    const listener = await this._opening;
    session.host = true;
    this._projects.add(projectId);
    return {
      link: linkWithToken(
        `http://${this._addresses[0]}:${listener.port}/project/${encodeURIComponent(projectId)}`,
        this._token!,
      ),
    };
  }

  /**
   * Ends the share: the LAN listener stops, the guest token goes (the next share has a new one),
   * and the guests' open sockets close, since the token is only checked before the upgrade. The
   * host keeps its session.
   */
  stop(): void {
    const guests = [...this._sockets].filter((socket) => this.isGuest(socket.data.session));
    for (const socket of guests) this.admit(socket.data.session);
    this._token = undefined;
    this._addresses = [];
    this._projects.clear();
    this._listener?.stop();
    this._listener = undefined;
    this._opening = undefined;
    for (const socket of guests) socket.close();
  }

  /** Follows an open WebSocket, so a stop can close it. */
  track(socket: ShareSocket): void {
    this._sockets.add(socket);
  }

  untrack(socket: ShareSocket): void {
    this._sockets.delete(socket);
  }
}
