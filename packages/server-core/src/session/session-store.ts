import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';

import { Emitter, type Event } from '@nanoforge-dev/editor-kernel';
import type { User } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { EditorEnv } from '../env/editor-env.type';
import { parseCookies, serializeCookie, sign, unsign } from './cookies';

export const SESSION_COOKIE = 'nf_editor_session';
/** The secret a guest of a shared local editor is known by, over restarts (`LanShare.join`). */
export const GUEST_COOKIE = 'nf_editor_guest';
/** Set by the NanoForge projects website (shared parent domain) in ONLINE mode. */
export const ACCESS_TOKEN_COOKIE = 'accessToken';
export const REFRESH_TOKEN_COOKIE = 'refreshToken';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface Session {
  readonly id: string;
  readonly mode: 'OFFLINE' | 'ONLINE';
  user: User | null;
  tokens: AuthTokens | null;
  /**
   * Projects this session's user opened (ONLINE access control). They were granted to its user: a
   * session whose user changes or signs out loses them.
   */
  readonly projects: Set<string>;
  lastSeen: number;
  /** Open WebSockets of this session: its projects stay open while there is one. */
  sockets: number;
  /** A local editor's host: it shared the editor, or opened the host link (`LanShare`). */
  host?: boolean;
  /** A guest of a shared local editor, for good: its user is the name it joined with. */
  guest?: boolean;
}

export interface SessionResolution {
  readonly session: Session;
  /** `Set-Cookie` headers to send back (new session, refreshed tokens…). */
  readonly setCookies: string[];
}

export interface SessionStoreOptions {
  /**
   * Who an access token belongs to, asked to the API (`ApiClient.currentUser`). It may refresh
   * the session's tokens; null when the tokens are not valid. A thrown `RpcError` other than
   * `UNAVAILABLE` counts as null. Any other error (API unreachable) is transient: the session
   * keeps its user only when it presented the tokens it already holds, and the next request asks
   * again.
   */
  readonly verify: (session: Session) => Promise<User | null>;
  /** Sessions kept at most; the least recently seen ones go first. */
  readonly maxSessions?: number;
}

const IDLE_TTL_MS = 7 * 24 * 3600 * 1000;
/** Tokens the API refused are not asked about again for this long (each check costs two calls). */
const REJECTED_TTL_MS = 60_000;
const MAX_SESSIONS = 10_000;

/** What the store remembers of the tokens it checked, per session. */
interface Verification {
  /** The access token the user was verified with (after a refresh, the new one). */
  token: string;
  /** The token a refresh replaced: requests sent before the new cookie arrived still carry it. */
  replaced?: string;
  pending?: Promise<void>;
  /** The tokens the check is for: only a request presenting them may take its answer. */
  key?: string;
  /** A sign-out, a drop or another check replaced this one while it ran: its answer was dropped. */
  superseded?: boolean;
  /** The API refused these tokens: until then, the same cookies are refused without asking. */
  rejectedUntil?: number;
}

/**
 * In-memory sessions identified by a signed cookie. OFFLINE sessions belong to the local OS user;
 * ONLINE sessions carry the API tokens found in the website cookies, and their user is the one
 * the API answers for them (a token is never trusted on its own).
 */
export class SessionStore {
  private readonly _sessions = new Map<string, Session>();
  private readonly _verifications = new Map<string, Verification>();
  private readonly _onDidDrop = new Emitter<Session>();
  private readonly _onDidRevoke = new Emitter<Session>();

  /** A session was pruned or evicted: what it held can be released. */
  readonly onDidDrop: Event<Session> = this._onDidDrop.event;

  /** A session lost its projects (another user, a sign-out): what it follows there must stop. */
  readonly onDidRevoke: Event<Session> = this._onDidRevoke.event;

  constructor(
    private readonly _env: EditorEnv,
    private readonly _options: SessionStoreOptions,
  ) {}

  /**
   * The session of a request. Without `create`, a request with no known session gets a
   * throwaway one that is neither stored nor sent back (static files, plugin files…).
   */
  async resolve(
    cookieHeader: string | null | undefined,
    options: { create?: boolean } = {},
  ): Promise<SessionResolution> {
    const cookies = parseCookies(cookieHeader);
    const setCookies: string[] = [];
    const id = cookies[SESSION_COOKIE] && unsign(cookies[SESSION_COOKIE], this._env.sessionSecret);
    let session = id ? this._sessions.get(id) : undefined;
    if (!session) {
      session = this._new();
      if (options.create === false) return { session, setCookies };
      this._store(session);
      setCookies.push(
        serializeCookie(SESSION_COOKIE, sign(session.id, this._env.sessionSecret), {
          secure: this._env.production && this._env.mode === 'ONLINE',
        }),
      );
    } else {
      this._sessions.delete(session.id);
      this._sessions.set(session.id, session);
    }
    session.lastSeen = Date.now();
    /** A request whose check was replaced while it ran gets a signed-out session of its own. */
    if (session.mode === 'ONLINE' && !(await this._authenticate(session, cookies)))
      return { session: this._new(), setCookies };
    return { session, setCookies };
  }

  /** Drops sessions idle for more than a week. */
  prune(now = Date.now()): void {
    for (const session of [...this._sessions.values()]) {
      if (now - session.lastSeen > IDLE_TTL_MS && !session.sockets) this._drop(session);
    }
  }

  /** Sessions that opened a project. */
  holders(projectId: string): Session[] {
    return [...this._sessions.values()].filter((session) => session.projects.has(projectId));
  }

  /** The user of a local editor's sessions: the OS user. */
  localUser(): User {
    return { id: 'local', name: localUserName() };
  }

  dispose(): void {
    this._onDidDrop.dispose();
    this._onDidRevoke.dispose();
  }

  /**
   * Checks the tokens a request presents. False when a sign-out, a drop or another check
   * replaced the check it waited on: the session then belongs to someone else's request, and
   * this one must not touch it nor be answered with it.
   */
  private async _authenticate(session: Session, cookies: Record<string, string>): Promise<boolean> {
    const accessToken = cookies[ACCESS_TOKEN_COOKIE];
    const refreshToken = cookies[REFRESH_TOKEN_COOKIE];
    if (!accessToken && !refreshToken) {
      session.tokens = null;
      this._setUser(session, null);
      this._verifications.delete(session.id);
      return true;
    }
    const key = JSON.stringify([accessToken ?? '', refreshToken ?? '']);
    const known = this._verifications.get(session.id);
    if (known?.pending) {
      /** Other tokens wait for that check, then get their own: two at once would race on the session. */
      await known.pending;
      if (known.superseded) return false;
      if (known.key !== key) return this._authenticate(session, cookies);
      return true;
    }
    if (known?.rejectedUntil !== undefined) {
      if (known.token === key && Date.now() < known.rejectedUntil) return true;
      this._verifications.delete(session.id);
    }
    if (known && (accessToken === known.token || (accessToken && accessToken === known.replaced)))
      return true;
    const presented = { accessToken: accessToken ?? '', refreshToken: refreshToken ?? '' };
    /** Checked on a copy: the session keeps its verified tokens until the API accepts these. */
    const candidate: Session = { ...session, tokens: presented };
    const verification: Verification = { token: presented.accessToken, key };
    const signOut = () => {
      session.tokens = null;
      this._setUser(session, null);
    };
    const reject = () => {
      signOut();
      this._verifications.set(session.id, {
        token: key,
        rejectedUntil: Date.now() + REJECTED_TTL_MS,
      });
    };
    /** A sign-out or a drop while this check ran replaced it: its answer no longer applies. */
    const current = () => {
      if (this._verifications.get(session.id) !== verification) verification.superseded = true;
      return !verification.superseded;
    };
    verification.pending = this._options.verify(candidate).then(
      (user) => {
        delete verification.pending;
        if (!current()) return;
        if (!user || !candidate.tokens) return reject();
        session.tokens = candidate.tokens;
        this._setUser(session, user);
        verification.token = candidate.tokens.accessToken;
        if (accessToken && accessToken !== verification.token) verification.replaced = accessToken;
      },
      (error: unknown) => {
        delete verification.pending;
        if (!current()) return;
        if (error instanceof RpcError && error.code !== 'UNAVAILABLE') return reject();
        this._verifications.delete(session.id);
        const verified =
          session.tokens?.accessToken === presented.accessToken &&
          session.tokens.refreshToken === presented.refreshToken;
        if (!verified) signOut();
      },
    );
    this._verifications.set(session.id, verification);
    await verification.pending;
    return !verification.superseded;
  }

  /**
   * Who a session belongs to now. The projects it opened belong to its user: another user (or
   * none, after a sign-out) gets none of them, even on the same browser.
   */
  private _setUser(session: Session, user: User | null): void {
    /** Without a user it has none, even when a refused token already took its user away. */
    const revoked = (!user || user.id !== session.user?.id) && session.projects.size > 0;
    if (revoked) session.projects.clear();
    session.user = user;
    if (revoked) this._onDidRevoke.fire(session);
  }

  private _new(): Session {
    const offline = this._env.mode === 'OFFLINE';
    return {
      id: randomUUID(),
      mode: this._env.mode,
      user: offline ? this.localUser() : null,
      tokens: null,
      projects: new Set(),
      lastSeen: Date.now(),
      sockets: 0,
    };
  }

  /**
   * Keeps a new session within the cap, dropping the least recently seen ones without a user
   * first: requests without cookies can't push signed-in users out.
   */
  private _store(session: Session): void {
    this._sessions.set(session.id, session);
    const max = this._options.maxSessions ?? MAX_SESSIONS;
    for (const anonymousOnly of [true, false]) {
      for (const oldest of this._sessions.values()) {
        if (this._sessions.size <= max) return;
        if (oldest === session || oldest.sockets || (anonymousOnly && oldest.user)) continue;
        this._drop(oldest);
      }
    }
  }

  private _drop(session: Session): void {
    this._sessions.delete(session.id);
    this._verifications.delete(session.id);
    this._onDidDrop.fire(session);
  }
}

const localUserName = () => {
  try {
    return userInfo().username;
  } catch {
    return 'local';
  }
};
