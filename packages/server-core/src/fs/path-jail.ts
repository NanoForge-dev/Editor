import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { RpcError } from '@nanoforge-dev/editor-rpc';

const isInside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** Closest existing ancestor's real path + the remaining (not yet existing) segments. */
const realpathLenient = async (target: string): Promise<string> => {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
};

/**
 * Refuses a path by what it really points to (project-relative POSIX path, links followed):
 * returns the reason, or nothing to accept it.
 */
export type PathGuard = (real: string) => string | undefined;

/**
 * A repository's own folder is never reached through the file API: writing hooks or config there
 * runs code on the next git command, and its config may hold credentials.
 */
export const isGitPath = (path: string): boolean =>
  path.split(/[\\/]/).some((part) => part.toLowerCase() === '.git');

/** {@link PathGuard} refusing a path inside a `.git` folder. */
export const gitReason: PathGuard = (path) =>
  isGitPath(path) ? `${path} is inside a .git folder` : undefined;

/**
 * Resolves project-relative paths to absolute ones inside `root`, rejecting `..` escapes and
 * symlinks pointing outside of the project. `guard` also sees where a path really leads, so a
 * link inside the project cannot reach a folder the requested path does not name (`.git`).
 * A `guard` given to {@link PathJail.resolve} also applies, to that call only (writes).
 */
export class PathJail {
  private _realRoot: string | undefined;

  constructor(
    readonly root: string,
    private readonly _guard?: PathGuard,
  ) {}

  async resolve(path: string, guard?: PathGuard): Promise<string> {
    return (await this.locate(path, guard)).target;
  }

  /**
   * {@link resolve}, plus where the path really leads (`real`, links followed, the path the
   * checks saw): write there, so that what is written is what was checked. A dangling link
   * leads to itself (it has no target to check).
   */
  async locate(path: string, guard?: PathGuard): Promise<{ target: string; real: string }> {
    const target = resolve(this.root, path);
    if (!isInside(this.root, target)) throw this._escape(path);
    return { target, real: await this.leadsInside(target, path, guard) };
  }

  /**
   * Checks where an absolute path really leads (links followed): inside the root, and accepted
   * by the guards. Returns that real path; `name` is the path shown in the error.
   */
  async leadsInside(absolute: string, name: string, guard?: PathGuard): Promise<string> {
    this._realRoot ??= await realpath(this.root);
    const real = await realpathLenient(absolute);
    if (!isInside(this._realRoot, real)) throw this._escape(name);
    const rel = relative(this._realRoot, real).split(sep).join('/');
    const refused = this._guard?.(rel) ?? guard?.(rel);
    if (refused) throw new RpcError('FORBIDDEN', refused);
    return real;
  }

  /** Project-relative POSIX path of an absolute path inside the root. */
  relative(absolute: string): string {
    return relative(this.root, absolute).split(sep).join('/');
  }

  private _escape(path: string) {
    return new RpcError('FORBIDDEN', `Path escapes the project: ${path}`);
  }
}
