import ignore, { type Ignore } from 'ignore';
import { randomBytes } from 'node:crypto';
import { constants, existsSync, readlinkSync, realpathSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';

import type {
  FileContent,
  FileEntry,
  ReadRequest,
  ReadResult,
} from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import { sha1 } from '../util/hash';
import { KeyedMutex } from '../util/keyed-mutex';
import { FileHashes, type FileVersion } from './file-hashes';
import { type PathGuard, PathJail, gitReason, isGitPath } from './path-jail';

export const EDITOR_DIR = '.nanoforge/editor';
export const TRASH_DIR = `${EDITOR_DIR}/trash`;
/** Hides files from the whole editor (gitignore syntax); optional. */
export const NFIGNORE_FILE = '.nfignore';
/** Installed bundles: usable, never modified (copy an entry into the project to change it). */
export const PACKAGES_DIR = 'nf_modules';
const EDITOR_GITIGNORE = 'trash/\nlocal.json\n';
/** The settings and layout of whoever runs a local editor, in the project: never a guest's. */
const HOST_SETTINGS_FILE = `${EDITOR_DIR}/local.json`;
/** Its name in the trash, told apart from any other `local.json` there. */
const HOST_SETTINGS_TRASHED = 'host-settings.json';
/** By its name only: the trash may be a link, or be moved with what it holds. */
const TRASHED_HOST_SETTINGS = new RegExp(`(^|/)\\d+-[0-9a-f]{6}-${HOST_SETTINGS_TRASHED}$`);
/** Deleted entries are kept this long in the trash (their name starts with when they went). */
export const TRASH_TTL_MS = 30 * 24 * 3600 * 1000;

export const MAX_READ_BYTES = 64 * 1024 * 1024;
/** Bytes `readMany` sends in one answer (a file larger than this still goes, alone). */
const MAX_BATCH_BYTES = 8 * 1024 * 1024;

const notFound = (path: string) => new RpcError('NOT_FOUND', `No such file or directory: ${path}`);

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

const mapError = (error: unknown, path: string): never => {
  switch (errno(error)) {
    case 'ENOENT':
      throw notFound(path);
    case 'EEXIST':
    case 'ENOTEMPTY':
    case 'ERR_FS_CP_EEXIST':
      throw new RpcError('CONFLICT', `Already exists: ${path}`);
    case 'EISDIR':
    case 'ENOTDIR':
      throw new RpcError('BAD_REQUEST', `Wrong entry kind: ${path}`);
    case 'EACCES':
    case 'EPERM':
      throw new RpcError('FORBIDDEN', `Permission denied: ${path}`);
    default:
      throw error;
  }
};

const assertAccessible = (path: string) => {
  const refused = gitReason(path);
  if (refused) throw new RpcError('FORBIDDEN', refused);
};

/**
 * {@link PathGuard} refusing a path inside `nf_modules`, whatever its case (one folder on macOS and
 * Windows, as `.git` is): installing is the only way to change it.
 */
const packagesReason: PathGuard = (path) =>
  path.split(/[\\/]/, 1)[0]!.toLowerCase() === PACKAGES_DIR
    ? `${path} is part of an installed package (nf_modules), which cannot be changed. ` +
      'Copy it into your project to modify it.'
    : undefined;

/** A path as {@link HOST_SETTINGS_FILE} is written, whatever its case (one file on macOS and Windows). */
const comparable = (path: string) => path.replaceAll('\\', '/').toLowerCase();

/** How many links the system follows on one path (Linux's limit). */
const MAX_LINKS = 40;

/**
 * Where the host's settings are, as {@link comparable} paths: each place a link on the way
 * (`.nanoforge` kept in another folder) puts them, even one that does not exist yet. Names are
 * followed one by one, as the system does: `..` after a link leaves the folder it leads to.
 */
const hostSettingsFiles = (realRoot: string): readonly string[] => {
  const files = [HOST_SETTINGS_FILE];
  const names = HOST_SETTINGS_FILE.split('/');
  let place = realRoot;
  let links = 0;
  while (names.length && links <= MAX_LINKS) {
    const next = join(place, names.shift()!);
    /** With a `..` still to come, what is on the way counts too: moving it leads elsewhere. */
    if (names.includes('..')) files.push(comparable(`${relative(realRoot, next)}/..`));
    const target = linkTarget(next);
    if (target === undefined) {
      place = next;
      continue;
    }
    links++;
    files.push(comparable(relative(realRoot, join(next, ...names))));
    const { root } = parse(target);
    if (root) place = root;
    names.unshift(...target.slice(root.length).split(sep));
  }
  /** Links in a circle lead nowhere. */
  if (!names.length) files.push(comparable(relative(realRoot, place)));
  return files;
};

/** What a link holds; nothing for any other entry, or none. */
const linkTarget = (path: string): string | undefined => {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
};

/** Why a guest of a shared editor can't reach a path: the host's settings are not its to see. */
const hostSettingsReason = (path: string, files: readonly string[]): string | undefined => {
  const compared = comparable(path);
  const kept = files.some(
    (file) =>
      compared === file ||
      /** A guest making a folder of that name would keep the host from saving its settings. */
      compared.startsWith(`${file}/`) ||
      /** What `write` names the file while it writes it. */
      compared.startsWith(`${dirname(file)}/.${basename(file)}.nf-`),
  );
  return kept || TRASHED_HOST_SETTINGS.test(compared)
    ? `${path} holds the settings of the host of this shared editor`
    : undefined;
};

/** Why a guest can't change a path: the `.gitignore` keeps the host's settings out of git. */
const settingsIgnoreReason = (path: string, files: readonly string[]): string | undefined => {
  const compared = comparable(path);
  return files.some((file) => `${compared}/`.startsWith(`${dirname(file)}/.gitignore/`))
    ? `${path} keeps the settings of the host of this shared editor out of git`
    : undefined;
};

/**
 * Why a guest can't move, copy or replace a path: a folder with the host's settings in it, or their
 * `.gitignore`.
 */
const holdsHostSettingsReason = (path: string, files: readonly string[]): string | undefined => {
  const compared = comparable(path);
  return path === '' || files.some((file) => file.startsWith(`${compared}/`))
    ? `${path || 'The project'} holds the settings of the host of this shared editor`
    : settingsIgnoreReason(path, files);
};

const assertWritable = (path: string) => {
  assertAccessible(path);
  const refused = packagesReason(path);
  if (refused) throw new RpcError('FORBIDDEN', refused);
};

/**
 * Every change of a project through the file API runs alone, checks then act, so another change
 * can't move a link into a path between its check and its write. One lock per real root, shared by
 * every instance on it (a project closed and opened again during a long copy gets a new one). It
 * does not cover anything outside the file API (a game, git, the user's tools): see `copyTree`.
 */
const CHANGES = new KeyedMutex();

/** File operations of one project, jailed to its root. */
export class ProjectFileSystem {
  readonly jail: PathJail;
  /** Also the key of the project in {@link CHANGES}, the same for every instance on it. */
  private readonly _realRoot: string;
  private readonly _hashes: FileHashes;
  private _ignore: { mtime: number; rules: Ignore } | undefined;
  private _forGuests: ProjectFileSystem | undefined;

  constructor(
    readonly root: string,
    /** Hashes shared by the server's projects (kept between runs); its own otherwise. */
    hashes?: FileHashes,
    /** Told of a subfolder a recursive listing skips because it can't be read. */
    private readonly _onSkip?: (path: string, error: unknown) => void,
    /** For the guests of a shared editor (see {@link forGuests}). */
    private readonly _guest = false,
  ) {
    this._hashes = hashes ?? new FileHashes({ maxBytes: MAX_READ_BYTES });
    this.jail = new PathJail(
      root,
      _guest
        ? (path) => gitReason(path) ?? hostSettingsReason(path, hostSettingsFiles(this._realRoot))
        : gitReason,
    );
    this._realRoot = (() => {
      try {
        return realpathSync(root);
      } catch {
        return resolve(root);
      }
    })();
  }

  /** The same files as a guest of a shared editor reaches them: without the host's settings. */
  get forGuests(): ProjectFileSystem {
    this._forGuests ??= new ProjectFileSystem(this.root, this._hashes, this._onSkip, true);
    return this._forGuests;
  }

  /** Whether a path is kept from whoever these files are for. */
  isKeptBack(path: string): boolean {
    return this._guest && hostSettingsReason(path, hostSettingsFiles(this._realRoot)) !== undefined;
  }

  /** Whether `.nfignore` hides a path (directories are tested with and without a trailing /). */
  isIgnored(path: string, directory?: boolean): boolean {
    const rules = this._ignore?.rules;
    if (!rules || !path || path === NFIGNORE_FILE) return false;
    if (directory !== false && rules.ignores(`${path}/`)) return true;
    return directory !== true && rules.ignores(path);
  }

  /** Refuses a path `write` would refuse: outside the project, in `.git` or in `nf_modules`. */
  async assertWritable(path: string): Promise<void> {
    assertWritable(path);
    await this.jail.resolve(path, this._moveReason);
  }

  /** Reloads `.nfignore` when it changed (called before listings and by the watcher). */
  async refreshIgnore(): Promise<void> {
    const file = join(this.root, NFIGNORE_FILE);
    const info = await stat(file).catch(() => undefined);
    if (!info) {
      this._ignore = undefined;
      return;
    }
    if (this._ignore?.mtime === info.mtimeMs) return;
    const text = await readFile(file, 'utf8').catch(() => '');
    this._ignore = { mtime: info.mtimeMs, rules: ignore().add(text) };
  }

  async stat(path: string): Promise<FileEntry | null> {
    assertAccessible(path);
    const absolute = await this.jail.resolve(path);
    try {
      const info = await stat(absolute);
      const kind = info.isDirectory() ? 'directory' : 'file';
      /** A file that can't be read (permissions, a lock) or a pipe gets no hash, not an error. */
      const hash = info.isFile()
        ? await this._hashes.of(absolute, info).catch(() => undefined)
        : undefined;
      return { path, kind, size: info.size, mtime: info.mtimeMs, ...(hash && { hash }) };
    } catch (error) {
      if (errno(error) === 'ENOENT') return null;
      return mapError(error, path);
    }
  }

  /**
   * Entries of a folder, sorted by name. `hash: false` skips the content hashes (sizes only);
   * `leaveOut` folders (project-relative) are neither listed nor walked.
   */
  async list(
    path: string,
    recursive = false,
    options: { hash?: boolean; leaveOut?: readonly string[] } = {},
  ): Promise<FileEntry[]> {
    assertAccessible(path);
    const { target: absolute, real } = await this.jail.locate(path);
    await this.refreshIgnore();
    /** Where the folder really is: a link may lead to the one of the host's settings. */
    const realPath = relative(await realpath(this.root), real);
    const kept = this._guest ? hostSettingsFiles(this._realRoot) : undefined;
    const entries: FileEntry[] = [];
    /** Files to hash once the walk is done, a few at a time. */
    const files: { index: number; absolute: string; info: FileVersion }[] = [];
    const walk = async (dir: string, rel: string) => {
      let names;
      try {
        names = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        /** One unreadable subfolder (a root-owned `pgdata/`) must not hide the whole project. */
        const code = errno(error);
        if (dir !== absolute && (code === 'EACCES' || code === 'EPERM')) {
          this._onSkip?.(rel, error);
          return;
        }
        return mapError(error, rel);
      }
      for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink() || isGitPath(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const info = await stat(join(dir, entry.name)).catch(() => undefined);
        if (!info) continue;
        const kind = info.isDirectory() ? 'directory' : 'file';
        if (this.isIgnored(childRel, kind === 'directory')) continue;
        if (
          kept &&
          hostSettingsReason(join(realPath, relative(absolute, join(dir, entry.name))), kept)
        )
          continue;
        if (options.leaveOut?.some((folder) => isUnder(childRel, folder))) continue;
        /** Pipes would block the read; the trash is never read, so its files cost nothing. */
        if (options.hash !== false && info.isFile() && !inTrash(childRel))
          files.push({ index: entries.length, absolute: join(dir, entry.name), info });
        entries.push({ path: childRel, kind, size: info.size, mtime: info.mtimeMs });
        if (recursive && kind === 'directory' && !SKIPPED_IN_RECURSIVE_LIST.has(entry.name)) {
          await walk(join(dir, entry.name), childRel);
        }
      }
    };
    await walk(absolute, path);
    const queue = [...files];
    const hashNext = async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        const hash = await this._hashes.of(file.absolute, file.info).catch(() => undefined);
        if (hash) entries[file.index] = { ...entries[file.index]!, hash };
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, hashNext));
    return entries;
  }

  async read(path: string): Promise<FileContent> {
    assertAccessible(path);
    const absolute = await this.jail.resolve(path);
    try {
      const info = await stat(absolute);
      if (info.isDirectory()) throw new RpcError('BAD_REQUEST', `Is a directory: ${path}`);
      if (info.size > MAX_READ_BYTES)
        throw new RpcError('PAYLOAD_TOO_LARGE', `File too large: ${path}`);
      const content = new Uint8Array(await readFile(absolute));
      const hash = sha1(content);
      this._hashes.remember(absolute, info, hash);
      return { path, kind: 'file', size: info.size, mtime: info.mtimeMs, content, hash };
    } catch (error) {
      if (error instanceof RpcError) throw error;
      return mapError(error, path);
    }
  }

  /**
   * Several files at once: a file whose `knownHash` is current comes back `notModified`, without
   * its bytes. Answers stop past {@link MAX_BATCH_BYTES}; `rest` holds the paths not read yet.
   */
  async readMany(files: readonly ReadRequest[]): Promise<{ files: ReadResult[]; rest: string[] }> {
    const results: ReadResult[] = [];
    let bytes = 0;
    /** Eight files at a time, as separate reads would run; sizes are known before reading. */
    for (let start = 0; start < files.length;) {
      const window = files.slice(start, start + 8);
      const sizes = await Promise.all(
        window.map(async (file) => {
          try {
            return (await stat(await this.jail.resolve(file.path))).size;
          } catch {
            return 0;
          }
        }),
      );
      let take = 0;
      for (const size of sizes) {
        /** A file that would cross the cap waits for the next answer, unless it comes alone. */
        if (bytes + size > MAX_BATCH_BYTES && (results.length || take)) break;
        bytes += size;
        take++;
      }
      const batch = await Promise.all(window.slice(0, take).map((file) => this._readOne(file)));
      results.push(...batch);
      start += take;
      if (take < window.length)
        return { files: results, rest: files.slice(start).map((rest) => rest.path) };
    }
    return { files: results, rest: [] };
  }

  /**
   * Atomic write (temp file + rename). With `expectedHash`, fails with CONFLICT when the file
   * changed since it was read (`null` means "must not exist").
   */
  write(
    path: string,
    content: Uint8Array | string,
    options: { expectedHash?: string | null; createParents?: boolean } = {},
  ): Promise<FileEntry & { hash: string }> {
    return this._serial(async () => {
      if (path === '') throw new RpcError('BAD_REQUEST', 'Cannot write the project root');
      assertWritable(path);
      /**
       * A link is saved through to its target: the very path the jail checked, never looked up
       * again (a dangling link is replaced, even if its target appears meanwhile).
       */
      const { target: absolute, real: target } = await this.jail.locate(path, this._moveReason);
      if (options.expectedHash !== undefined) {
        const current = await readFile(absolute).then(
          (buffer) => sha1(buffer),
          (error: unknown) => (errno(error) === 'ENOENT' ? null : mapError(error, path)),
        );
        if (current !== options.expectedHash) {
          throw new RpcError('CONFLICT', `File changed on disk: ${path}`, { hash: current });
        }
      }
      if (options.createParents !== false) await mkdir(dirname(absolute), { recursive: true });
      const temp = join(
        dirname(target),
        `.${basename(target)}.nf-${randomBytes(4).toString('hex')}`,
      );
      /** The new file keeps the old one's permissions (a script stays executable), never setuid. */
      const mode = (await stat(target).catch(() => undefined))?.mode;
      try {
        await writeFile(temp, content);
        if (mode !== undefined) await chmod(temp, mode & 0o777);
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true });
        return mapError(error, path);
      }
      const info = await stat(absolute);
      const hash = sha1(content);
      this._hashes.remember(absolute, info, hash);
      return { path, kind: 'file', size: info.size, mtime: info.mtimeMs, hash };
    });
  }

  mkdir(path: string): Promise<FileEntry> {
    return this._serial(async () => {
      assertWritable(path);
      const kept = this._guest ? hostSettingsFiles(this._realRoot) : undefined;
      const absolute = await this.jail.resolve(
        path,
        (real) => packagesReason(real) ?? (kept && settingsIgnoreReason(real, kept)),
      );
      await mkdir(absolute, { recursive: true }).catch((error: unknown) => mapError(error, path));
      return (await this.stat(path))!;
    });
  }

  rename(from: string, to: string, overwrite = false): Promise<FileEntry> {
    return this._serial(async () => {
      assertWritable(from);
      assertWritable(to);
      const source = await this.jail.resolve(from, this._moveReason);
      const target = await this.jail.resolve(to, this._moveReason);
      if (!existsSync(source)) throw notFound(from);
      if (!overwrite && existsSync(target)) throw new RpcError('CONFLICT', `Already exists: ${to}`);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target).catch((error: unknown) => mapError(error, from));
      return (await this.stat(to))!;
    });
  }

  copy(from: string, to: string, overwrite = false): Promise<FileEntry> {
    return this._serial(async () => {
      assertAccessible(from);
      assertWritable(to);
      const kept = this._guest ? hostSettingsFiles(this._realRoot) : undefined;
      const named = await this.jail.locate(
        from,
        kept && ((path) => holdsHostSettingsReason(path, kept)),
      );
      const { target: destination, real: target } = await this.jail.locate(to, this._moveReason);
      if (!existsSync(named.real)) throw notFound(from);
      if ((await lstat(destination).catch(() => undefined))?.isSymbolicLink())
        throw new RpcError('FORBIDDEN', `${to} is a link: copy somewhere else`);
      /** A link the copy names is copied as a link (see `copyLink`), not what it leads to. */
      const isLink = (await lstat(named.target)).isSymbolicLink();
      const source = isLink ? named.target : named.real;
      if (!isLink && (target === source || target.startsWith(`${source}${sep}`)))
        throw new RpcError('BAD_REQUEST', `Cannot copy ${from} into itself`);
      /** Folders made to hold `target`, one by one: a failed copy removes those still empty. */
      const missing: string[] = [];
      for (let folder = dirname(target); !(await lstat(folder).catch(() => undefined));) {
        missing.unshift(folder);
        folder = dirname(folder);
      }
      const madeFolders: string[] = [];
      const created = !(await lstat(target).catch(() => undefined));
      const walk: CopyWalk = {
        overwrite,
        refuse: kept && ((path) => hostSettingsReason(path, kept)),
        checkLink: (real, path) => this.jail.leadsInside(real, path, packagesReason),
        links: [],
        failed: false,
        limit: limiter(COPY_CONCURRENCY),
      };
      try {
        for (const folder of missing) {
          const made = await mkdir(folder).then(
            () => true,
            (error: unknown) => (errno(error) === 'EEXIST' ? false : Promise.reject(error)),
          );
          if (made) madeFolders.push(folder);
          else if (!(await lstat(folder)).isDirectory())
            throw new RpcError('FORBIDDEN', `${to}: a folder on its way is not a folder`);
        }
        /** The walk's paths are where entries really go (`target`), as the guards read them. */
        const realRoot = await realpath(this.root);
        await copyTree(source, target, relative(realRoot, target).split(sep).join('/'), walk);
        await copyLinks(walk);
      } catch (error) {
        /** A copy to a new place is all or nothing. */
        if (created) await removeMade(target);
        for (const folder of madeFolders.reverse()) await removeEmptyFolder(folder);
        return mapError(error, to);
      }
      return (await this.stat(to))!;
    });
  }

  /**
   * Moves the entry into the project trash (recoverable), never deletes directly. Returns its
   * place in the trash, for `restore`.
   */
  delete(path: string): Promise<{ trashPath: string }> {
    return this._serial(async () => {
      if (path === '' || inTrash(path)) {
        throw new RpcError('BAD_REQUEST', `Cannot delete ${path || 'the project root'}`);
      }
      assertWritable(path);
      const { target: source, real } = await this.jail.locate(path, this._moveReason);
      if (!existsSync(source)) throw notFound(path);
      const isHostSettings = hostSettingsFiles(this._realRoot).includes(
        comparable(relative(await realpath(this.root), real)),
      );
      const trash = await this.jail.resolve(TRASH_DIR, packagesReason);
      await mkdir(trash, { recursive: true });
      await this._ensureEditorGitignore();
      const target = join(
        trash,
        `${Date.now()}-${randomBytes(3).toString('hex')}-${isHostSettings ? HOST_SETTINGS_TRASHED : basename(source)}`,
      );
      await rename(source, target).catch((error: unknown) => mapError(error, path));
      return { trashPath: `${TRASH_DIR}/${basename(target)}` };
    });
  }

  /**
   * Empties the trash of entries deleted more than `TRASH_TTL_MS` ago (their undo can no longer
   * bring them back). Returns how many went.
   */
  purgeTrash(now = Date.now()): Promise<number> {
    return this._serial(async () => {
      const trash = await this.jail.resolve(TRASH_DIR, packagesReason);
      const names = await readdir(trash).catch(() => [] as string[]);
      let purged = 0;
      for (const name of names) {
        const deletedAt = Number(/^(\d+)-/.exec(name)?.[1]);
        if (!Number.isFinite(deletedAt) || now - deletedAt <= TRASH_TTL_MS) continue;
        await rm(join(trash, name), { recursive: true, force: true });
        purged++;
      }
      return purged;
    });
  }

  /** Brings a deleted entry back from the trash (undo of `delete`). */
  restore(trashPath: string, to: string): Promise<FileEntry> {
    return this._serial(async () => {
      /** One entry of the trash: a plain name, no separator of any platform, never `.` or `..`. */
      const name = trashPath.slice(TRASH_DIR.length + 1);
      if (!trashPath.startsWith(`${TRASH_DIR}/`) || !name || /[\\/]|^\.\.?$/.test(name)) {
        throw new RpcError('BAD_REQUEST', `Not in the trash: ${trashPath}`);
      }
      assertWritable(to);
      /** The trash may be a link: what leaves it must not come out of nf_modules. */
      const source = await this.jail.resolve(trashPath, packagesReason);
      const target = await this.jail.resolve(to, this._moveReason);
      if (!existsSync(source)) throw notFound(trashPath);
      if (existsSync(target)) throw new RpcError('CONFLICT', `Already exists: ${to}`);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target).catch((error: unknown) => mapError(error, to));
      return (await this.stat(to))!;
    });
  }

  /** {@link PathGuard} of an entry that moves, goes or is replaced, with all it holds. */
  private readonly _moveReason: PathGuard = (path) =>
    packagesReason(path) ??
    (this._guest ? holdsHostSettingsReason(path, hostSettingsFiles(this._realRoot)) : undefined);

  private _serial<T>(task: () => Promise<T>): Promise<T> {
    return CHANGES.run(this._realRoot, task);
  }

  private async _readOne(file: ReadRequest): Promise<ReadResult> {
    try {
      const entry = file.knownHash ? await this.stat(file.path) : undefined;
      if (entry === null) throw notFound(file.path);
      if (entry?.hash && entry.hash === file.knownHash)
        return { ...entry, hash: entry.hash, notModified: true };
      return await this.read(file.path);
    } catch (error) {
      return {
        path: file.path,
        error: {
          code: error instanceof RpcError ? error.code : 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private async _ensureEditorGitignore(): Promise<void> {
    const { real } = await this.jail.locate(`${EDITOR_DIR}/.gitignore`, packagesReason);
    /**
     * Created only where nothing is (`wx` never follows a link, even a dangling one, whose
     * target the jail could not check): an existing file or link is left as it is.
     */
    await writeFile(real, EDITOR_GITIGNORE, { flag: 'wx' }).catch((error: unknown) => {
      if (errno(error) !== 'EEXIST') throw error;
    });
  }
}

/** Heavy folders a recursive listing does not descend into. */
const SKIPPED_IN_RECURSIVE_LIST = new Set(['node_modules']);

/** Each entry a copy makes, by its real project path: a copy into the root holds `nf_modules`. */
const assertCopyTarget = (path: string, refuse?: PathGuard) => {
  const refused = path ? (gitReason(path) ?? packagesReason(path) ?? refuse?.(path)) : undefined;
  if (refused) throw new RpcError('FORBIDDEN', refused);
};

const inTheWay = (path: string) => new RpcError('CONFLICT', `Already exists: ${path}`);

/** Project-relative path of `name` in the folder `path` (`''` is the project root). */
const childPath = (path: string, name: string) => (path ? `${path}/${name}` : name);

interface CopyWalk {
  readonly overwrite: boolean;
  /** Refuses more places to copy to (a guest's). */
  readonly refuse: PathGuard | undefined;
  /** Where a copied link really leads must still be inside the project (and not nf_modules). */
  readonly checkLink: (real: string, path: string) => Promise<unknown>;
  /** Links met by the walk: made once the whole tree is there, so any target they have exists. */
  readonly links: { from: string; to: string; path: string }[];
  /** Set once an entry failed: the entries not started yet are skipped. */
  failed: boolean;
  /** Runs one entry's file operations, {@link COPY_CONCURRENCY} at a time over the whole walk. */
  readonly limit: <T>(task: () => Promise<T>) => Promise<T>;
}

/** Entries a copy works on at once (one at a time made a 10k-file copy take about a second). */
const COPY_CONCURRENCY = 16;

/** Runs tasks at most `max` at a time. */
const limiter = (max: number): CopyWalk['limit'] => {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
};

/** Waits for every task, then throws the first failure (none still runs once it throws). */
const settleAll = async (tasks: Promise<unknown>[]): Promise<void> => {
  const failed = (await Promise.allSettled(tasks)).find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed) throw failed.reason;
};

/**
 * Copies `from` to `to` entry by entry, never through a link at the destination (Bun's `cp`
 * writes through one, out of the project): a folder is made by a plain `mkdir` or must already
 * be a real folder, a file goes to a temp name renamed over the old entry (a link already
 * there is a conflict, never followed). Links are only collected (see {@link copyLink});
 * pipes, sockets and `.git` are left out. `path` (project-relative) names the destination in
 * errors.
 */
const copyTree = async (from: string, to: string, path: string, walk: CopyWalk): Promise<void> => {
  const children = await walk
    .limit(() => copyEntry(from, to, path, walk))
    .catch((error: unknown) => {
      walk.failed = true;
      throw error;
    });
  await settleAll(
    children.map((name) => copyTree(join(from, name), join(to, name), childPath(path, name), walk)),
  );
};

/** One entry of {@link copyTree}: returns the names to copy inside it (a folder's). */
const copyEntry = async (
  from: string,
  to: string,
  path: string,
  walk: CopyWalk,
): Promise<string[]> => {
  if (walk.failed) return [];
  assertCopyTarget(path, walk.refuse);
  const info = await lstat(from);
  if (info.isSymbolicLink()) {
    walk.links.push({ from, to, path });
    return [];
  }
  const existing = await lstat(to).catch(() => undefined);
  if (info.isDirectory()) {
    if (existing?.isSymbolicLink())
      throw new RpcError('FORBIDDEN', `${path} is a link: copy somewhere else`);
    if (!existing) {
      await assertSameFolder(dirname(to), path);
      await mkdir(to);
    } else if (!existing.isDirectory()) throw inTheWay(path);
    /** In name order, the same on every runtime: what is copied before a failure is predictable. */
    return (await readdir(from)).filter((name) => !isGitPath(name)).sort();
  }
  if (!info.isFile()) return [];
  /** A link already there is never replaced: it could change where other links lead. */
  if (existing && (!walk.overwrite || existing.isDirectory() || existing.isSymbolicLink()))
    throw inTheWay(path);
  if (walk.failed) return [];
  await replaceWith(to, path, (temp) => copyFile(from, temp, constants.COPYFILE_EXCL));
  return [];
};

/**
 * Copies the links a walk met, as links, once the real path each leads to from its new folder
 * passes `checkLink`. A link may lead through another one (`.bin/x -> ../x/bin`, `x` a link):
 * those that lead nowhere yet wait for the others, and are refused once a round makes none. A
 * link the copy replaces can change where an earlier one leads, so every link made is checked
 * again at the end. In path order, so what is refused does not depend on timing.
 */
const copyLinks = async (walk: CopyWalk): Promise<void> => {
  const links = walk.links.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  let pending = links;
  while (pending.length) {
    const waiting: CopyWalk['links'] = [];
    for (const link of pending) if (!(await copyLink(link, walk))) waiting.push(link);
    if (waiting.length === pending.length)
      throw new RpcError('FORBIDDEN', `${waiting[0]!.path} is a link that leads nowhere`);
    pending = waiting;
  }
  /** Every link is checked, every refused one removed, then the first error is thrown. */
  const errors: unknown[] = [];
  for (const { to, path } of links) {
    try {
      const real = await realpath(to).catch(() => undefined);
      const refused = real
        ? await walk.checkLink(real, path).then(
            () => undefined,
            (error: unknown) => error,
          )
        : new RpcError('FORBIDDEN', `${path} is a link that leads nowhere`);
      if (!refused) continue;
      errors.push(refused);
      await assertSameFolder(dirname(to), path);
      if ((await lstat(to).catch(() => undefined))?.isSymbolicLink()) await rm(to);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
};

/** Thrown inside {@link copyLink} for a link that leads nowhere (yet). */
const NOWHERE = new Error('leads nowhere');

/**
 * One link of {@link copyLinks}: false when it leads nowhere (yet). It is made at a temp name
 * next to where it goes and checked there by `realpath`: the system follows it as it will follow
 * the copy (a link's text is never joined to a path, where `..` would be collapsed as text: Bun's
 * `realpath` does that, and `hop/..` is above where `hop` leads).
 */
const copyLink = async (
  { from, to, path }: CopyWalk['links'][number],
  walk: CopyWalk,
): Promise<boolean> => {
  assertCopyTarget(path, walk.refuse);
  const existing = await lstat(to).catch(() => undefined);
  /** A link already there is never replaced: it could change where other links lead. */
  if (existing && (!walk.overwrite || existing.isDirectory() || existing.isSymbolicLink()))
    throw inTheWay(path);
  const link = await readlink(from);
  return replaceWith(to, path, async (temp) => {
    await symlink(link, temp);
    const real = await realpath(temp).catch(() => undefined);
    if (!real) throw NOWHERE;
    await walk.checkLink(real, path);
  }).then(
    () => true,
    (error: unknown) => {
      if (error === NOWHERE) return false;
      throw error;
    },
  );
};

/**
 * Refuses to write into `folder` unless it still really is that path. The walk only makes real
 * folders, but something outside the file API (a game, git, the user's tools) can swap one for a
 * link while it copies; the file API's lock can't stop that. shortcut: this narrows the window to
 * the time between this check and the write, Node has no `openat` to close it.
 */
const assertSameFolder = async (folder: string, path: string): Promise<void> => {
  if ((await realpath(folder).catch(() => undefined)) !== folder)
    throw new RpcError('FORBIDDEN', `${path} was moved while it was copied`);
};

/**
 * Removes what a failed copy made, only while its folder still really is that path (swapped for a
 * link, the removal would reach outside). It is moved to a temp name in that folder first, so
 * what is removed is what was checked; a link moved in is removed, never followed.
 * shortcut: the folder can still be swapped between the realpath check and the rename (Node has
 * no `openat`), upgrade if Node or Bun gets one.
 */
const removeMade = async (made: string): Promise<void> => {
  const folder = dirname(made);
  if ((await realpath(folder).catch(() => undefined)) !== folder) return;
  const temp = join(folder, `.${basename(made)}.nf-${randomBytes(4).toString('hex')}`);
  if (
    await rename(made, temp).then(
      () => true,
      () => false,
    )
  )
    await rm(temp, { recursive: true, force: true });
};

/** Removes a folder a failed copy made, if it is still empty and still really that folder. */
const removeEmptyFolder = async (folder: string): Promise<void> => {
  if ((await realpath(folder).catch(() => undefined)) === folder)
    await rmdir(folder).catch(() => {});
};

/** Makes `to` through a temp name next to it, renamed over what was there (never followed). */
const replaceWith = async (
  to: string,
  path: string,
  make: (temp: string) => Promise<void>,
): Promise<void> => {
  await assertSameFolder(dirname(to), path);
  const temp = join(dirname(to), `.${basename(to)}.nf-${randomBytes(4).toString('hex')}`);
  try {
    await make(temp);
    await rename(temp, to);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

const isUnder = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

const inTrash = (path: string) => isUnder(path, TRASH_DIR);
