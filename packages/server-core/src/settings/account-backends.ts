import { randomBytes } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Emitter, type Event } from '@nanoforge-dev/editor-kernel';
import { type AccountSettingsDocument, SETTINGS_LIMITS } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { ApiClient } from '../api/api-client';
import type { EditorEnv } from '../env/editor-env.type';
import { assertSameUser } from '../session/auth';
import type { Session } from '../session/session-store';
import { shortHash } from '../util/hash';
import { KeyedMutex } from '../util/keyed-mutex';

type Values = AccountSettingsDocument['values'];

/** Where account settings live: the NanoForge API (online) or the data dir (offline). */
export interface AccountSettingsBackend {
  /** Fires with the user id when a document was saved through this server. */
  readonly onDidChange: Event<{ userId: string; revision: string }>;
  get(session: Session): Promise<AccountSettingsDocument>;
  put(session: Session, baseRevision: string | null, values: Values): Promise<{ revision: string }>;
}

/** The settings of a guest of a shared editor go once it did not come back for this long. */
export const GUEST_SETTINGS_TTL_MS = 30 * 24 * 3600 * 1000;

const guestsDir = (dataDir: string) => join(dataDir, 'settings', 'guests');

/** Where a kind of settings is for a session: guests' are apart, as they don't stay for ever. */
const settingsDir = (env: EditorEnv, session: Session, kind: string) =>
  session.guest ? join(guestsDir(env.dataDir), kind) : join(env.dataDir, 'settings', kind);

/** A guest that reads its settings is still there: they stay for another while. */
const keepGuestFile = async (session: Session, file: string): Promise<void> => {
  if (!session.guest) return;
  const now = new Date();
  await utimes(file, now, now).catch(() => undefined);
};

/** Removes the settings of guests not seen for {@link GUEST_SETTINGS_TTL_MS}. */
export const purgeGuestSettings = async (dataDir: string, now = Date.now()): Promise<void> => {
  const purge = async (folder: string): Promise<void> => {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        await purge(path);
        /** Only when nothing is left in it. */
        await rmdir(path).catch(() => undefined);
      } else if (now - (await stat(path)).mtimeMs > GUEST_SETTINGS_TTL_MS)
        await rm(path, { force: true });
    }
  };
  await purge(guestsDir(dataDir));
};

const userOf = (session: Session) => {
  if (!session.user) throw new RpcError('UNAUTHORIZED', 'Not signed in');
  return session.user;
};

export const checkLimits = (values: Values): void => {
  const keys = Object.keys(values).length;
  const bytes = new TextEncoder().encode(JSON.stringify(values)).length;
  if (keys > SETTINGS_LIMITS.maxKeys || bytes > SETTINGS_LIMITS.maxBytes) {
    throw new RpcError('PAYLOAD_TOO_LARGE', `Settings too large (${keys} keys, ${bytes} bytes)`);
  }
};

/** Writes a whole file or nothing: a crash mid-write leaves the previous content. */
const writeAtomically = async (file: string, text: string): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, text);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

/**
 * Reads a JSON settings file: missing means empty. A file that is not valid JSON (edited by
 * hand) is set aside as `<name>.invalid-<time>.json` rather than overwritten by the next write.
 */
const readJson = async (file: string): Promise<unknown> => {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    await rename(file, file.replace(/\.json$/, `.invalid-${Date.now()}.json`)).catch(
      () => undefined,
    );
    return undefined;
  }
};

const conflict = (current: AccountSettingsDocument) =>
  new RpcError('CONFLICT', 'Settings changed on another device', current);

/** Offline editors: one revisioned JSON document per local user in the data dir. */
export class FileAccountBackend implements AccountSettingsBackend {
  private readonly _mutex = new KeyedMutex();
  private readonly _onDidChange = new Emitter<{ userId: string; revision: string }>();

  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly _env: EditorEnv) {}

  async get(session: Session): Promise<AccountSettingsDocument> {
    const file = this._file(session);
    await keepGuestFile(session, file);
    return this._read(file);
  }

  async put(
    session: Session,
    baseRevision: string | null,
    values: Values,
  ): Promise<{ revision: string }> {
    const user = userOf(session);
    checkLimits(values);
    const file = this._file(session);
    return this._mutex.run(file, async () => {
      const current = await this._read(file);
      if (current.revision !== baseRevision) throw conflict(current);
      const revision = String(Number(current.revision ?? '0') + 1);
      await writeAtomically(file, `${JSON.stringify({ revision, values }, null, 2)}\n`);
      this._onDidChange.fire({ userId: user.id, revision });
      return { revision };
    });
  }

  private _file(session: Session): string {
    const name = `${shortHash(userOf(session).id)}.json`;
    return join(settingsDir(this._env, session, 'accounts'), name);
  }

  private async _read(file: string): Promise<AccountSettingsDocument> {
    const document = (await readJson(file)) as Partial<AccountSettingsDocument> | undefined;
    return { revision: document?.revision ?? null, values: document?.values ?? {} };
  }
}

/**
 * Online editors: `GET/PUT /users/me/editor-settings` of the NanoForge API
 * (contract: docs/api/settings-sync.md).
 */
export class ApiAccountBackend implements AccountSettingsBackend {
  private readonly _onDidChange = new Emitter<{ userId: string; revision: string }>();

  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly _api: ApiClient) {}

  async get(session: Session): Promise<AccountSettingsDocument> {
    try {
      return await this._api.request<AccountSettingsDocument>(session, '/users/me/editor-settings');
    } catch (error) {
      if (RpcError.is(error, 'NOT_FOUND')) return { revision: null, values: {} };
      throw error;
    }
  }

  async put(
    session: Session,
    baseRevision: string | null,
    values: Values,
  ): Promise<{ revision: string }> {
    const user = userOf(session);
    checkLimits(values);
    try {
      const result = await this._api.request<{ revision: string }>(
        session,
        '/users/me/editor-settings',
        {
          method: 'PUT',
          body: { baseRevision, values },
        },
      );
      this._onDidChange.fire({ userId: user.id, revision: result.revision });
      return result;
    } catch (error) {
      if (!RpcError.is(error, 'CONFLICT')) throw error;
      assertSameUser(session, user.id);
      throw conflict(await this.get(session));
    }
  }
}

/** Hosted editors, and guests of a local one: settings per user and project, outside the project. */
export class ProjectLocalSettingsStore {
  private readonly _mutex = new KeyedMutex();

  constructor(private readonly _env: EditorEnv) {}

  async get(session: Session, projectId: string): Promise<Values> {
    const file = this._file(session, projectId);
    await keepGuestFile(session, file);
    return ((await readJson(file)) as Values | undefined) ?? {};
  }

  async put(session: Session, projectId: string, values: Values): Promise<void> {
    checkLimits(values);
    const file = this._file(session, projectId);
    return this._mutex.run(file, () =>
      writeAtomically(file, `${JSON.stringify(values, null, 2)}\n`),
    );
  }

  private _file(session: Session, projectId: string): string {
    const user = shortHash(userOf(session).id);
    return join(settingsDir(this._env, session, 'project-local'), user, `${projectId}.json`);
  }
}
