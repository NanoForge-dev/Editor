import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type {
  GitBranch,
  GitChange,
  GitCommit,
  GitStash,
  GitStatus,
} from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { EditorEnv } from '../env/editor-env.type';
import { runProcess } from '../process/run-process';
import { KeyedMutex } from '../util/keyed-mutex';
import { authEnv, redact, withGitConfig, withoutCredentials } from './git-token';
import { parseStatus } from './parse-status';

/**
 * Repository settings that make git run a command. A hosted editor overrides them: a tenant's
 * repository must not run code on the server. The file API cannot reach `.git` (the first line of
 * defence); this one holds if another way in appears. A local editor keeps them: the repository
 * is the user's own, and its hooks (lint-staged…) must keep running.
 */
const HOSTED_CONFIG = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.sshCommand', 'ssh'],
  ['core.askPass', ''],
  ['credential.helper', ''],
] as const;

/**
 * A hosted editor's git also writes a committed link (`link -> /`) as a plain file, in what it
 * clones, pulls or checks out from now on. A clone made before keeps the links it has: the file
 * API still checks where every path leads. An untrusted local folder keeps its links (the user's
 * own checkout).
 */
const SERVER_CONFIG = [...HOSTED_CONFIG, ['core.symlinks', 'false']] as const;

/** Git CLI wrapper; operations on the same repository are serialized. */
export class GitService {
  private readonly _mutex = new KeyedMutex();

  constructor(
    private readonly _env: EditorEnv,
    /** How long a command that talks to a remote may take before it is stopped. */
    private readonly _networkTimeoutMs = 60_000,
    /**
     * Whether a local repository is in a trusted folder: an untrusted one gets the hosted
     * hardening too (its hooks and command settings never run). Trusted when not given.
     */
    private readonly _trusted?: (root: string) => Promise<boolean>,
  ) {}

  isRepository(path: string): boolean {
    return existsSync(join(path, '.git'));
  }

  /**
   * Clones `url` into `path`. A token for an https remote goes in an authorization header
   * passed through the environment: never in the URL, which `ps` shows and `.git/config` keeps.
   */
  clone(url: string, path: string, token?: string): Promise<void> {
    return this._mutex.run(path, async () => {
      await this._git(this._env.fsRoot, ['clone', '--', url, path], true, authEnv(url, token));
    });
  }

  /** Fast-forwards a clone made by `clone`, with the same token. */
  pull(path: string, url: string, token?: string): Promise<void> {
    return this._mutex.run(path, async () => {
      const remote = (await this._git(path, ['remote', 'get-url', 'origin'])).trim();
      if (remote !== url && withoutCredentials(remote) === url) {
        await this._git(path, ['remote', 'set-url', 'origin', url]);
      }
      await this._git(path, ['pull', '--ff-only'], true, authEnv(url, token));
    });
  }

  /** The state of a folder's repository; `repository: false` when it has none of its own. */
  projectStatus(path: string): Promise<GitStatus> {
    if (!this.isRepository(path)) {
      return Promise.resolve({
        repository: false,
        ahead: 0,
        behind: 0,
        merging: false,
        files: [],
      });
    }
    return this._mutex.run(path, async () => {
      const output = await this._git(path, [
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '--untracked-files=all',
      ]);
      return { ...parseStatus(output), merging: existsSync(join(path, '.git', 'MERGE_HEAD')) };
    });
  }

  init(path: string): Promise<void> {
    return this._run(path, ['init', '-b', 'main']);
  }

  stage(path: string, paths: readonly string[]): Promise<void> {
    return this._run(path, ['add', '-A', '--', ...paths]);
  }

  unstage(path: string, paths: readonly string[]): Promise<void> {
    return this._run(path, ['reset', '-q', '--', ...paths]);
  }

  /**
   * Rolls files back to the last commit: changed and deleted files are restored (staged or
   * not), a file added since stays on disk but leaves the index, an untracked one is deleted.
   */
  discard(path: string, paths: readonly string[]): Promise<void> {
    return this._mutex.run(path, async () => {
      const list = async (args: string[]) =>
        new Set((await this._git(path, args)).split('\0').filter(Boolean));
      const hasHead =
        (await this._exec(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).exitCode === 0;
      const committed = hasHead
        ? await list(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...paths])
        : new Set<string>();
      const indexed = await list(['ls-files', '-z', '--', ...paths]);
      const restore = paths.filter((file) => committed.has(file));
      const forget = paths.filter((file) => !committed.has(file) && indexed.has(file));
      const remove = paths.filter((file) => !committed.has(file) && !indexed.has(file));
      if (restore.length) {
        await this._git(path, [
          'restore',
          '--source=HEAD',
          '--staged',
          '--worktree',
          '--',
          ...restore,
        ]);
      }
      if (forget.length) await this._git(path, ['rm', '--cached', '-q', '-f', '--', ...forget]);
      if (remove.length) await this._git(path, ['clean', '-f', '-d', '-q', '--', ...remove]);
    });
  }

  /**
   * Commits `paths` only (the rest of what is staged stays out of the commit), the staged
   * changes when there are no `paths`, or everything with `all`.
   */
  commit(
    path: string,
    message: string,
    options: { all?: boolean; paths?: readonly string[]; amend?: boolean } = {},
  ): Promise<void> {
    return this._mutex.run(path, async () => {
      const { all = false, paths, amend = false } = options;
      const merging = existsSync(join(path, '.git', 'MERGE_HEAD'));
      if (all) await this._git(path, ['add', '-A']);
      else if (paths?.length) {
        const indexed = new Set(
          (await this._git(path, ['ls-files', '-z', '--', ...paths])).split('\0').filter(Boolean),
        );
        const addable = paths.filter((file) => indexed.has(file) || existsSync(join(path, file)));
        if (addable.length) await this._git(path, ['add', '-A', '--', ...addable]);
      }
      await this._git(path, [
        'commit',
        '-q',
        '-m',
        message,
        ...(amend ? ['--amend'] : []),
        ...(amend && !all && !paths?.length && !merging ? ['--only'] : []),
        ...(paths?.length && !all && !merging ? ['--', ...paths] : []),
      ]);
    });
  }

  fetch(path: string): Promise<void> {
    return this._mutex.run(path, async () => {
      await this._git(path, ['fetch', '--prune', '--quiet'], true);
    });
  }

  /** A merge pull. Resolves with `conflicts` when it stopped on conflicts. */
  mergePull(path: string): Promise<{ conflicts: boolean }> {
    return this._mutex.run(path, async () => {
      try {
        await this._git(path, ['pull', '--no-rebase', '--no-edit', '--quiet'], true);
        return { conflicts: false };
      } catch (error) {
        if (existsSync(join(path, '.git', 'MERGE_HEAD'))) return { conflicts: true };
        throw error;
      }
    });
  }

  /** Pushes the current branch; its first push sets `origin` as its upstream. */
  push(path: string): Promise<void> {
    return this._mutex.run(path, async () => {
      const branch = (await this._git(path, ['symbolic-ref', '--short', 'HEAD'])).trim();
      const upstream = await this._git(path, [
        'for-each-ref',
        '--format=%(upstream:short)',
        `refs/heads/${branch}`,
      ]);
      await this._git(
        path,
        upstream.trim() ? ['push', '--quiet'] : ['push', '--quiet', '-u', 'origin', branch],
        true,
      );
    });
  }

  branches(path: string): Promise<GitBranch[]> {
    return this._mutex.run(path, async () => {
      const output = await this._git(path, [
        'for-each-ref',
        '--format=%(refname)%00%(refname:short)%00%(HEAD)%00%(upstream:short)',
        'refs/heads',
        'refs/remotes',
      ]);
      const branches = output
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\0'))
        .filter(([ref = '']) => !/^refs\/remotes\/.*\/HEAD$/.test(ref))
        .map(([ref = '', name = '', head, upstream]): GitBranch => ({
          name,
          current: head === '*',
          ...(upstream && { upstream }),
          remote: ref.startsWith('refs/remotes/'),
        }));
      if (branches.some((branch) => !branch.remote)) return branches;
      const unborn = await this._git(path, ['symbolic-ref', '--short', 'HEAD']).catch(() => '');
      return unborn.trim()
        ? [{ name: unborn.trim(), current: true, remote: false }, ...branches]
        : branches;
    });
  }

  /** Switches to a local branch; a remote's branch (`origin/x`) becomes a local one tracking it. */
  switchBranch(path: string, name: string): Promise<void> {
    return this._mutex.run(path, async () => {
      const remote =
        (await this._exec(path, ['rev-parse', '--verify', '--quiet', `refs/remotes/${name}`]))
          .exitCode === 0;
      const local = remote ? name.slice(name.indexOf('/') + 1) : name;
      const exists =
        (await this._exec(path, ['rev-parse', '--verify', '--quiet', `refs/heads/${local}`]))
          .exitCode === 0;
      await this._git(
        path,
        remote && !exists
          ? ['switch', '--quiet', '--track', '-c', local, name]
          : ['switch', '--quiet', local],
      );
    });
  }

  createBranch(path: string, name: string, from?: string): Promise<void> {
    return this._run(path, ['switch', '--quiet', '-c', name, ...(from ? [from] : [])]);
  }

  deleteBranch(path: string, name: string, force = false): Promise<void> {
    return this._run(path, ['branch', '--quiet', force ? '-D' : '-d', name]);
  }

  log(path: string, limit = 50, skip = 0, branch?: string): Promise<GitCommit[]> {
    return this._mutex.run(path, async () => {
      const head = await this._git(path, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(
        () => '',
      );
      if (!head.trim()) return [];
      const output = await this._git(path, [
        'log',
        `--max-count=${limit}`,
        `--skip=${skip}`,
        '--format=%H%x00%h%x00%an%x00%at%x00%D%x00%s%x00%b%x1e',
        ...(branch ? [branch, '--'] : []),
      ]);
      return output
        .split('\x1e')
        .map((record) => record.replace(/^\n/, ''))
        .filter(Boolean)
        .map((record): GitCommit => {
          const [hash = '', shortHash = '', author = '', time, refs = '', subject = '', body = ''] =
            record.split('\0');
          return {
            hash,
            shortHash,
            author,
            time: Number(time),
            refs: refs
              .split(', ')
              .map((ref) => ref.replace(/^HEAD -> /, ''))
              .filter((ref) => ref && ref !== 'HEAD'),
            subject,
            ...(body.trim() && { body: body.trim().slice(0, 4000) }),
          };
        });
    });
  }

  /** Commits of the current branch its upstream does not have yet (every commit without one). */
  /** The full message of `HEAD`; empty in a repository without commits. */
  headMessage(path: string): Promise<string> {
    return this._mutex.run(path, async () => {
      const output = await this._git(path, ['log', '-1', '--format=%B', 'HEAD']).catch(() => '');
      return output.trimEnd();
    });
  }

  async outgoing(path: string): Promise<GitCommit[]> {
    const { upstream, ahead } = await this.projectStatus(path);
    if (upstream) return ahead ? this.log(path, Math.min(ahead, 200), 0) : [];
    return this.log(path, 200, 0);
  }

  commitFiles(path: string, hash: string): Promise<{ path: string; change: GitChange }[]> {
    return this._mutex.run(path, async () => {
      const output = await this._git(path, [
        'show',
        '--name-status',
        '--format=',
        '-z',
        '--find-renames',
        hash,
      ]);
      const parts = output.split('\0').filter(Boolean);
      const files: { path: string; change: GitChange }[] = [];
      for (let index = 0; index < parts.length; index++) {
        const code = parts[index]![0];
        if (code === 'R' || code === 'C') {
          files.push({ path: parts[index + 2] ?? '', change: code === 'R' ? 'R' : 'A' });
          index += 2;
        } else {
          files.push({
            path: parts[++index] ?? '',
            change: code === 'A' ? 'A' : code === 'D' ? 'D' : 'M',
          });
        }
      }
      return files;
    });
  }

  /** Text of a file at `HEAD`, in the index (`INDEX`) or before a commit (`<hash>^`). */
  show(path: string, file: string, revision: string): Promise<string | null> {
    return this._mutex.run(path, async () => {
      const spec = revision === 'INDEX' ? `:${file}` : `${revision}:${file}`;
      const result = await this._exec(path, ['show', spec]);
      return result.exitCode === 0 && !result.truncated ? result.stdout : null;
    });
  }

  stashes(path: string): Promise<GitStash[]> {
    return this._mutex.run(path, async () => {
      const output = await this._git(path, ['stash', 'list', '--format=%H%x00%gs']);
      return output
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [hash = '', message = ''] = line.split('\0');
          return { hash, message };
        });
    });
  }

  stash(path: string, message?: string): Promise<void> {
    return this._run(path, [
      'stash',
      'push',
      '--include-untracked',
      '--quiet',
      ...(message ? ['-m', message] : []),
    ]);
  }

  /** Stashes are named by hash: `stash@{n}` moves when another stash is made or dropped. */
  applyStash(path: string, hash: string, pop = false): Promise<void> {
    return this._mutex.run(path, async () => {
      const ref = await this._stashRef(path, hash);
      await this._git(path, ['stash', pop ? 'pop' : 'apply', '--quiet', ref]);
    });
  }

  dropStash(path: string, hash: string): Promise<void> {
    return this._mutex.run(path, async () => {
      await this._git(path, ['stash', 'drop', '--quiet', await this._stashRef(path, hash)]);
    });
  }

  /** `stash@{n}` of the stash with this hash now, inside the repository's lock. */
  private async _stashRef(path: string, hash: string): Promise<string> {
    const hashes = (await this._git(path, ['stash', 'list', '--format=%H'])).split('\n');
    const index = hashes.findIndex((candidate) => candidate && candidate.startsWith(hash));
    if (index < 0) throw new RpcError('NOT_FOUND', 'This stash no longer exists.');
    return `stash@{${index}}`;
  }

  private _run(path: string, args: string[]): Promise<void> {
    return this._mutex.run(path, async () => {
      await this._git(path, args);
    });
  }

  /**
   * Paths after `--` are literal (`levels/[id].ts` is not a glob), except for `stash`, which
   * needs pathspec magic internally and is never given paths.
   * `network`: the command talks to a remote. It is stopped after a while (a remote that never
   * answers must not hold the repository's queue), and ssh never waits for a passphrase or a
   * host confirmation in the terminal the editor was started from.
   */
  private async _exec(
    cwd: string,
    args: string[],
    network = false,
    extraEnv: Record<string, string> = {},
  ) {
    const hosted =
      this._env.mode === 'ONLINE' || (this._trusted ? !(await this._trusted(cwd)) : false);
    const batchSsh =
      network &&
      !process.env.GIT_SSH_COMMAND &&
      !process.env.GIT_SSH &&
      (hosted || !(await this._configured(cwd, 'core.sshCommand')));
    return runProcess(this._env.gitPath, args, {
      cwd,
      env: {
        GIT_TERMINAL_PROMPT: '0',
        GIT_CEILING_DIRECTORIES: dirname(cwd),
        ...(args[0] !== 'stash' && { GIT_LITERAL_PATHSPECS: '1' }),
        GIT_OPTIONAL_LOCKS: '0',
        LC_ALL: 'C',
        ...(batchSsh && { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
        ...(hosted
          ? withGitConfig(extraEnv, this._env.mode === 'ONLINE' ? SERVER_CONFIG : HOSTED_CONFIG)
          : extraEnv),
      },
      ...(network && { signal: AbortSignal.timeout(this._networkTimeoutMs) }),
    }).done;
  }

  private async _configured(cwd: string, key: string): Promise<boolean> {
    const result = await this._exec(cwd, ['config', '--get', key]).catch(() => undefined);
    return result?.exitCode === 0 && result.stdout.trim() !== '';
  }

  private async _git(
    cwd: string,
    args: string[],
    network = false,
    extraEnv?: Record<string, string>,
  ): Promise<string> {
    let result;
    try {
      result = await this._exec(cwd, args, network, extraEnv);
    } catch (error) {
      if (network && (error as { name?: string }).name === 'AbortError') {
        throw new RpcError(
          'TIMEOUT',
          `git ${args[0]} got no answer from the remote in ${Math.round(this._networkTimeoutMs / 1000)} s. ` +
            'If it needs a password or a passphrase, run it once in a terminal.',
        );
      }
      throw error;
    }
    if (result.exitCode !== 0) {
      const stderr = redact(result.stderr || result.stdout).trim();
      const reason = stderr.replace(/^(error|fatal): /gm, '').slice(0, 600);
      throw new RpcError('INTERNAL', reason || `git ${args[0]} failed`, {
        stderr: stderr.slice(0, 2000),
      });
    }
    return result.stdout;
  }
}
