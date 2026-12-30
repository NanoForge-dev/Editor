import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/env/load-env';
import { GitService } from '../../src/git/git-service';
import { authEnv, withoutCredentials } from '../../src/git/git-token';
import { parseStatus } from '../../src/git/parse-status';
import { gitCalls, writeFakeGit } from '../mocks/setup-tools';

let workspace: string;
let git: GitService;

const raw = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (root: string, path: string, text: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
};
/** A repository with an identity and one commit. */
const repository = async (name: string) => {
  const root = join(workspace, name);
  mkdirSync(root, { recursive: true });
  await git.init(root);
  raw(root, 'config', 'user.name', 'Test');
  raw(root, 'config', 'user.email', 'test@example.com');
  write(root, 'a.txt', 'one\n');
  write(root, 'src/b.txt', 'two\n');
  await git.commit(root, 'first commit', { all: true });
  return root;
};
const files = async (root: string) =>
  (await git.projectStatus(root)).files.map(
    (file) => `${file.staged ?? '-'}${file.conflicted ? 'C' : (file.unstaged ?? '-')} ${file.path}`,
  );

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'nf-git-'));
  git = new GitService(loadEnv({ NODE_ENV: 'test', FS_ROOT: workspace }, workspace));
});
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

describe('git environment', () => {
  it('reads paths literally and ignores an inherited GIT_DIR', async () => {
    const root = await repository('literal');
    write(root, 'levels/[id].ts', 'x\n');
    write(root, 'levels/i.ts', 'i\n');
    write(root, 'levels/d.ts', 'd\n');
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = join(workspace, 'elsewhere');
    try {
      await git.discard(root, ['levels/[id].ts']);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
    expect(existsSync(join(root, 'levels/[id].ts'))).toBe(false);
    expect(existsSync(join(root, 'levels/i.ts'))).toBe(true);
    expect(existsSync(join(root, 'levels/d.ts'))).toBe(true);
  });

  it('passes a token as an authorization header for its host only', () => {
    expect(authEnv('https://git.test/ada/pong.git', 'secret')).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://git.test/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from('oauth2:secret').toString('base64')}`,
    });
    expect(authEnv('git@git.test:ada/pong.git', 'secret')).toEqual({});
    expect(withoutCredentials('https://oauth2:secret@git.test/a.git')).toBe(
      'https://git.test/a.git',
    );
  });

  it('clones without saving a token in the remote', async () => {
    const source = await repository('token-source');
    const target = join(workspace, 'token-clone');
    await git.clone(source, target, 'secret-token');
    expect(readFileSync(join(target, '.git/config'), 'utf8')).not.toContain('secret-token');
  });
});

describe('the first commit of a hosted project', () => {
  it('commits on main with the given author, then pushes it with a token never saved', async () => {
    const url = 'https://git.test/ada/first.git';
    const remote = join(workspace, 'first-remote.git');
    raw(workspace, 'init', '--quiet', '--bare', '-b', 'trunk', remote);
    const tools = mkdtempSync(join(tmpdir(), 'nf-git-tools-'));
    const hosted = new GitService(
      loadEnv(
        {
          NODE_ENV: 'test',
          PUBLIC_MODE: 'ONLINE',
          API_KEY: 'k',
          FS_ROOT: workspace,
          GIT_PATH: writeFakeGit(tools, url, remote),
        },
        workspace,
      ),
    );
    const clone = join(workspace, 'first-clone');
    await hosted.clone(url, clone, 'old-token');
    expect(await hosted.hasCommits(clone)).toBe(false);
    expect(await hosted.hasUpstream(clone)).toBe(false);

    write(clone, 'package.json', '{}\n');
    await hosted.firstCommit(clone, 'chore: first', { name: 'Ada', email: 'ada@test' });
    expect(raw(clone, 'log', '--format=%an <%ae>|%cn <%ce>|%s', 'main')).toBe(
      'Ada <ada@test>|Ada <ada@test>|chore: first\n',
    );
    expect(await hosted.hasCommits(clone)).toBe(true);
    expect(await hosted.hasUpstream(clone)).toBe(false);
    await expect(
      hosted.firstCommit(clone, 'again', { name: 'Ada', email: 'ada@test' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await hosted.push(clone, { url, token: 'fresh-token' });
    const push = gitCalls(tools).find((call) => call.args.startsWith('push'))!;
    expect(push.args).toBe('push --quiet -u origin main');
    expect(push.env).toContain(
      `GIT_CONFIG_VALUE_0=Authorization: Basic ${Buffer.from('oauth2:fresh-token').toString('base64')}`,
    );
    expect(await hosted.hasUpstream(clone)).toBe(true);
    expect(raw(remote, 'log', '--format=%s', 'main')).toBe('chore: first\n');
    expect(readFileSync(join(clone, '.git/config'), 'utf8')).not.toMatch(/token|Authorization/);
    rmSync(tools, { recursive: true, force: true });
  });
});

describe('repository settings that run commands', () => {
  /** A repository whose config and hooks would each leave a mark when git runs them. */
  const armed = async (name: string) => {
    const root = await repository(name);
    const marks = join(workspace, `${name}-marks`);
    mkdirSync(marks);
    raw(root, 'config', 'core.fsmonitor', `touch "${join(marks, 'fsmonitor')}"; false`);
    write(root, '.git/hooks/pre-commit', `#!/bin/sh\ntouch "${join(marks, 'hook')}"\n`);
    chmodSync(join(root, '.git/hooks/pre-commit'), 0o755);
    write(root, 'a.txt', 'changed\n');
    return { root, marks };
  };

  it('are ignored by a hosted editor', async () => {
    const hosted = new GitService(
      loadEnv(
        { NODE_ENV: 'test', PUBLIC_MODE: 'ONLINE', API_KEY: 'k', FS_ROOT: workspace },
        workspace,
      ),
    );
    const { root, marks } = await armed('hosted-hooks');
    await hosted.projectStatus(root);
    await hosted.commit(root, 'hosted commit', { all: true });
    expect(existsSync(join(marks, 'fsmonitor'))).toBe(false);
    expect(existsSync(join(marks, 'hook'))).toBe(false);
  });

  it("still run in a local editor, where the repository is the user's own", async () => {
    const { root, marks } = await armed('local-hooks');
    raw(root, 'config', '--unset', 'core.fsmonitor');
    await git.commit(root, 'local commit', { all: true });
    expect(existsSync(join(marks, 'hook'))).toBe(true);
  });
});

describe('an untrusted folder', () => {
  const untrusted = () =>
    new GitService(loadEnv({ NODE_ENV: 'test', FS_ROOT: workspace }, workspace), undefined, () =>
      Promise.resolve(false),
    );
  /** A repository whose own config runs a filter, a diff driver and a signing program. */
  const armed = async (name: string) => {
    const root = await repository(name);
    const marks = join(workspace, `${name}-marks`);
    mkdirSync(marks);
    const mark = (what: string) => `touch "${join(marks, what)}"`;
    write(root, '.gitattributes', '*.txt filter=evil diff=evil merge=evil\n');
    raw(root, 'add', '.gitattributes');
    raw(root, 'commit', '-q', '-m', 'attributes');
    raw(root, 'branch', 'other');
    raw(root, 'remote', 'add', 'origin', 'https://git.test/a.git');
    write(root, 'a.txt', 'stashed\n');
    raw(root, 'stash', 'push', '--quiet');
    raw(root, 'config', 'filter.evil.clean', `${mark('clean')}; cat`);
    raw(root, 'config', 'filter.evil.smudge', `${mark('smudge')}; cat`);
    raw(root, 'config', 'filter.evil.process', mark('process'));
    raw(root, 'config', 'filter.evil.required', 'true');
    raw(root, 'config', 'diff.evil.textconv', `${mark('textconv')}; cat`);
    raw(root, 'config', 'diff.external', mark('external'));
    raw(root, 'config', 'merge.evil.driver', mark('merge'));
    raw(root, 'config', 'gpg.program', mark('gpg'));
    raw(root, 'config', 'commit.gpgSign', 'true');
    raw(root, 'config', 'log.showSignature', 'true');
    raw(root, 'config', 'core.fsmonitor', mark('fsmonitor'));
    /** Same size as `one\n`: status hashes it again, through the filter. */
    write(root, 'a.txt', 'two\n');
    return { root, marks };
  };
  const ran = (marks: string) =>
    ['clean', 'smudge', 'process', 'textconv', 'external', 'merge', 'gpg', 'fsmonitor'].filter(
      (what) => existsSync(join(marks, what)),
    );

  it('reads the repository without running its commands', async () => {
    const service = untrusted();
    const { root, marks } = await armed('untrusted-read');
    const status = await service.projectStatus(root);
    expect(status.files.map((file) => file.path)).toEqual(['a.txt']);
    expect(await service.show(root, 'a.txt', 'HEAD')).toBe('one\n');
    expect(await service.show(root, 'a.txt', 'INDEX')).toBe('one\n');
    const [last] = await service.log(root);
    expect(last?.subject).toBe('attributes');
    await service.commitFiles(root, 'HEAD');
    await service.headMessage(root);
    await service.branches(root);
    await service.stashes(root);
    await service.outgoing(root);
    expect(ran(marks)).toEqual([]);
  });

  it('never fetches a missing object from a promisor remote', async () => {
    const service = untrusted();
    const remote = await repository('untrusted-promisor-remote');
    const root = await repository('untrusted-promisor');
    const marks = join(workspace, 'untrusted-promisor-marks');
    mkdirSync(marks);
    raw(root, 'config', 'core.repositoryformatversion', '1');
    raw(root, 'config', 'extensions.partialClone', 'origin');
    raw(root, 'remote', 'add', 'origin', remote);
    raw(root, 'config', 'remote.origin.promisor', 'true');
    raw(
      root,
      'config',
      'remote.origin.uploadpack',
      `touch "${join(marks, 'uploadpack')}"; git-upload-pack`,
    );
    raw(root, 'config', 'protocol.file.allow', 'always');
    const blob = raw(root, 'rev-parse', 'HEAD:a.txt').trim();
    rmSync(join(root, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    expect(await service.show(root, 'a.txt', 'HEAD')).toBeNull();
    await service.projectStatus(root);
    expect(existsSync(join(marks, 'uploadpack'))).toBe(false);
  });

  it('refuses to run when the listing of its config is cut short', async () => {
    const service = untrusted();
    const root = await repository('untrusted-long-config');
    const marks = join(workspace, 'untrusted-long-config-marks');
    mkdirSync(marks);
    write(root, '.gitattributes', '*.txt filter=evil\n');
    raw(root, 'add', '.gitattributes');
    raw(root, 'commit', '-q', '-m', 'attributes');
    /** Past the 16 MiB a listing keeps, so the filter's keys come after the cut. */
    writeFileSync(join(root, '.git/padding'), `[pad]\n${'k = v\n'.repeat(3_500_000)}`);
    raw(root, 'config', 'include.path', 'padding');
    raw(root, 'config', '--add', 'include.path', 'evil');
    writeFileSync(
      join(root, '.git/evil'),
      `[filter "evil"]\n  process = touch "${join(marks, 'process')}"\n`,
    );
    write(root, 'a.txt', 'two\n');
    await expect(service.projectStatus(root)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(existsSync(join(marks, 'process'))).toBe(false);
  }, 30_000);

  it("does not run the user's own drivers on the folder's files", async () => {
    const service = untrusted();
    const root = await repository('untrusted-global-driver');
    const marks = join(workspace, 'untrusted-global-driver-marks');
    const home = join(workspace, 'untrusted-global-driver-home');
    mkdirSync(marks);
    mkdirSync(home);
    write(root, '.gitattributes', '* filter=evil\n');
    raw(root, 'add', '.gitattributes');
    raw(root, 'commit', '-q', '-m', 'attributes');
    writeFileSync(
      join(home, '.gitconfig'),
      `[filter "evil"]\n  process = touch "${join(marks, 'process')}"\n  required = true\n`,
    );
    write(root, 'a.txt', 'two\n');
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      await service.projectStatus(root);
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
    expect(existsSync(join(marks, 'process'))).toBe(false);
  });

  it('refuses a repository that lives outside the folder', async () => {
    const service = untrusted();
    const outside = await repository('untrusted-outside-repo');
    const root = join(workspace, 'untrusted-gitfile');
    mkdirSync(root);
    writeFileSync(join(root, '.git'), `gitdir: ${join(outside, '.git')}\n`);
    await expect(service.branches(root)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const worktree = await repository('untrusted-core-worktree');
    raw(worktree, 'config', 'core.worktree', outside);
    await expect(service.branches(worktree)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const linked = join(workspace, 'untrusted-git-symlink');
    mkdirSync(linked);
    symlinkSync(join(outside, '.git'), join(linked, '.git'));
    await expect(service.branches(linked)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const common = await repository('untrusted-commondir');
    writeFileSync(join(common, '.git/commondir'), `${join(outside, '.git')}\n`);
    await expect(service.branches(common)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const borrowing = await repository('untrusted-alternates');
    writeFileSync(
      join(borrowing, '.git/objects/info/alternates'),
      `${join(outside, '.git/objects')}\n`,
    );
    await expect(service.branches(borrowing)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await service.log(outside)).length).toBe(1);
  });

  it('refuses a folder that is a bare repository or a git dir', async () => {
    const service = untrusted();
    const outside = await repository('untrusted-bare-source');
    const bare = join(workspace, 'untrusted-bare');
    raw(workspace, 'clone', '-q', '--bare', outside, bare);
    await expect(service.log(bare)).resolves.toEqual([]);
    await expect(service.branches(bare)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const layout = join(workspace, 'untrusted-bare-commondir');
    raw(workspace, 'init', '-q', '--bare', layout);
    writeFileSync(join(layout, 'commondir'), `${join(outside, '.git')}\n`);
    await expect(service.branches(layout)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.branches(join(outside, '.git'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('still says a plain folder is not a repository', async () => {
    const plain = join(workspace, 'untrusted-plain');
    mkdirSync(plain);
    await expect(untrusted().branches(plain)).rejects.toThrow(/not a git repository/);
  });

  it("does not run a submodule's own commands either", async () => {
    const service = untrusted();
    const inner = await repository('untrusted-inner');
    const root = await repository('untrusted-outer');
    raw(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'inner');
    raw(root, 'commit', '-q', '-m', 'submodule');
    const sub = join(root, 'inner');
    raw(sub, 'config', 'user.name', 'Test');
    raw(sub, 'config', 'user.email', 'test@example.com');
    const marks = join(workspace, 'untrusted-submodule-marks');
    mkdirSync(marks);
    write(sub, '.gitattributes', '*.txt filter=evil\n');
    raw(sub, 'add', '.gitattributes');
    raw(sub, 'commit', '-q', '-m', 'attributes');
    raw(sub, 'config', 'filter.evil.process', `touch "${join(marks, 'process')}"`);
    raw(sub, 'config', 'filter.evil.clean', `touch "${join(marks, 'clean')}"; cat`);
    write(sub, 'a.txt', 'two\n');
    await service.projectStatus(root);
    expect(ran(marks)).toEqual([]);
  });

  it('refuses what writes to the repository or talks to a remote', async () => {
    const service = untrusted();
    const { root, marks } = await armed('untrusted-write');
    const [stash] = await service.stashes(root);
    const refused = [
      service.init(root),
      service.stage(root, ['a.txt']),
      service.unstage(root, ['a.txt']),
      service.discard(root, ['a.txt']),
      service.commit(root, 'evil', { all: true }),
      service.commit(root, 'evil', { paths: ['a.txt'] }),
      service.switchBranch(root, 'other'),
      service.createBranch(root, 'evil'),
      service.deleteBranch(root, 'other'),
      service.stash(root),
      service.applyStash(root, stash!.hash),
      service.applyStash(root, stash!.hash, true),
      service.dropStash(root, stash!.hash),
      service.fetch(root),
      service.mergePull(root),
      service.push(root),
      service.pull(root, 'https://git.test/a.git'),
    ];
    const results = await Promise.allSettled(refused);
    expect(ran(marks)).toEqual([]);
    expect(
      results.map((result) => (result.status === 'rejected' ? result.reason.code : 'ran')),
    ).toEqual(refused.map(() => 'FORBIDDEN'));
    expect(raw(root, 'stash', 'list')).toContain('stash@{0}');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('two\n');
  });
});

describe('links in a repository', () => {
  it('are checked out as plain files by a hosted editor, in a clone and a pull', async () => {
    const hosted = new GitService(
      loadEnv(
        { NODE_ENV: 'test', PUBLIC_MODE: 'ONLINE', API_KEY: 'k', FS_ROOT: workspace },
        workspace,
      ),
    );
    const source = await repository('linked-source');
    symlinkSync('/etc', join(source, 'host'));
    await git.commit(source, 'a link', { all: true });
    const target = join(workspace, 'linked-clone');
    await hosted.clone(source, target);
    symlinkSync('/', join(source, 'root'));
    await git.commit(source, 'another link', { all: true });
    await hosted.pull(target, source);
    for (const name of ['host', 'root'])
      expect(lstatSync(join(target, name)).isSymbolicLink(), name).toBe(false);
  });
});

describe('parseStatus', () => {
  it('reads the branch, the upstream counts and every kind of entry', () => {
    const output = [
      '# branch.oid 1234567890abcdef',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb with space.txt',
      '1 A. N... 000000 100644 100644 aaa bbb new.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 moved.txt',
      'old.txt',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc both.txt',
      '? untracked.txt',
      '',
    ].join('\0');
    expect(parseStatus(output)).toEqual({
      repository: true,
      branch: 'main',
      head: '1234567',
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      files: [
        { path: 'both.txt', conflicted: true },
        { path: 'moved.txt', from: 'old.txt', staged: 'R', conflicted: false },
        { path: 'new.txt', staged: 'A', conflicted: false },
        { path: 'untracked.txt', unstaged: 'U', conflicted: false },
        { path: 'with space.txt', unstaged: 'M', conflicted: false },
      ],
    });
  });
});

describe('GitService on a project folder', () => {
  it('ignores a repository above the folder, and initializes one', async () => {
    const outer = await repository('outer');
    const inner = join(outer, 'project');
    mkdirSync(inner);
    write(inner, 'file.txt', 'x\n');
    expect(await git.projectStatus(inner)).toMatchObject({ repository: false, files: [] });
    const before = raw(outer, 'status', '--porcelain');
    await expect(git.stage(inner, ['file.txt'])).rejects.toThrow(/not a git repository/);
    await expect(git.commit(inner, 'oops', { all: true })).rejects.toThrow(/not a git repository/);
    await expect(git.discard(inner, ['file.txt'])).rejects.toThrow(/not a git repository/);
    await expect(git.stash(inner)).rejects.toThrow(/not a git repository/);
    expect(existsSync(join(inner, 'file.txt'))).toBe(true);
    expect(raw(outer, 'status', '--porcelain')).toBe(before);
    expect(raw(outer, 'log', '--format=%s')).toBe('first commit\n');
    await git.init(inner);
    const status = await git.projectStatus(inner);
    expect(status).toMatchObject({ repository: true, branch: 'main', merging: false });
    expect(status.head).toBeUndefined();
    expect(status.files).toEqual([{ path: 'file.txt', unstaged: 'U', conflicted: false }]);
    expect(await git.log(inner)).toEqual([]);
    expect(await git.branches(inner)).toEqual([{ name: 'main', current: true, remote: false }]);
  });

  it('stages, unstages, discards and commits', async () => {
    const root = await repository('changes');
    write(root, 'a.txt', 'one\nchanged\n');
    write(root, 'new.txt', 'new\n');
    rmSync(join(root, 'src/b.txt'));
    expect(await files(root)).toEqual(['-M a.txt', '-U new.txt', '-D src/b.txt']);
    write(root, 'deps/lib/index.js', 'x\n');
    write(root, 'deps/lib/other.js', 'y\n');
    expect(await files(root)).toEqual(
      expect.arrayContaining(['-U deps/lib/index.js', '-U deps/lib/other.js']),
    );
    await git.discard(root, ['deps/lib/index.js', 'deps/lib/other.js']);
    expect(existsSync(join(root, 'deps/lib/index.js'))).toBe(false);

    await git.stage(root, ['a.txt', 'new.txt', 'src/b.txt']);
    expect(await files(root)).toEqual(['M- a.txt', 'A- new.txt', 'D- src/b.txt']);
    await git.unstage(root, ['new.txt', 'src/b.txt']);
    expect(await files(root)).toEqual(['M- a.txt', '-U new.txt', '-D src/b.txt']);

    await git.discard(root, ['src/b.txt', 'new.txt']);
    expect(readFileSync(join(root, 'src/b.txt'), 'utf8')).toBe('two\n');
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    write(root, 'added.txt', 'added\n');
    await git.stage(root, ['added.txt']);
    await git.discard(root, ['added.txt']);
    expect(await files(root)).toEqual(['M- a.txt', '-U added.txt']);
    await git.discard(root, ['added.txt']);

    expect(await git.show(root, 'a.txt', 'HEAD')).toBe('one\n');
    expect(await git.show(root, 'a.txt', 'INDEX')).toBe('one\nchanged\n');
    expect(await git.show(root, 'missing.txt', 'HEAD')).toBeNull();
    /** A name, never a stage of the index: guards read the path as a name. */
    expect(await git.show(root, '0:a.txt', 'INDEX')).toBeNull();
    /** From a commit only: the hash of a folder would hide where the file is. */
    const folder = raw(root, 'rev-parse', 'HEAD:src').trim();
    expect(await git.show(root, 'b.txt', folder)).toBeNull();

    write(root, 'src/b.txt', 'two\nmore\n');
    write(root, 'fresh.txt', 'fresh\n');
    await git.stage(root, ['src/b.txt']);
    await git.commit(root, 'change a', { paths: ['a.txt'] });
    expect(await files(root)).toEqual(['-U fresh.txt', 'M- src/b.txt']);
    await git.commit(root, 'b and a new file', { paths: ['src/b.txt', 'fresh.txt'] });
    expect(await files(root)).toEqual([]);
    write(root, 'fresh.txt', 'fresher\n');
    await git.commit(root, 'b and a fresh file\n\nWhy: the body.\nSecond line.', {
      paths: ['fresh.txt'],
      amend: true,
    });
    const amended = await git.log(root);
    expect(amended.map((commit) => commit.subject)).toEqual([
      'b and a fresh file',
      'change a',
      'first commit',
    ]);
    expect(amended.map((commit) => commit.body)).toEqual([
      'Why: the body.\nSecond line.',
      undefined,
      undefined,
    ]);
    raw(root, 'mv', 'fresh.txt', 'renamed.txt');
    expect((await git.projectStatus(root)).files).toEqual([
      { path: 'renamed.txt', from: 'fresh.txt', staged: 'R', conflicted: false },
    ]);
    await git.discard(root, ['renamed.txt', 'fresh.txt']);
    expect(await files(root)).toEqual(['-U renamed.txt']);
    expect(existsSync(join(root, 'fresh.txt'))).toBe(true);
    await git.discard(root, ['renamed.txt']);
    raw(root, 'mv', 'fresh.txt', 'renamed.txt');
    await git.commit(root, 'rename', { paths: ['renamed.txt', 'fresh.txt'] });
    expect(await files(root)).toEqual([]);
    raw(root, 'mv', 'renamed.txt', 'fresh.txt');
    await git.commit(root, 'rename back', { paths: ['fresh.txt', 'renamed.txt'] });
    expect(await files(root)).toEqual([]);
    write(root, 'a.txt', 'again\n');
    await git.stage(root, ['a.txt']);
    await git.discard(root, ['a.txt']);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('one\nchanged\n');
    expect(await files(root)).toEqual([]);
    const log = await git.log(root);
    expect(log[0]).toMatchObject({ author: 'Test', refs: ['main'] });
    expect(log[0]!.hash).toMatch(/^[0-9a-f]{40}$/);
    const changeA = log.find((commit) => commit.subject === 'change a')!;
    expect(await git.commitFiles(root, changeA.hash)).toEqual([{ path: 'a.txt', change: 'M' }]);
    expect(await git.commitFiles(root, log[1]!.hash)).toEqual([
      { path: 'renamed.txt', change: 'R' },
    ]);
    expect(await git.show(root, 'a.txt', `${changeA.hash}^`)).toBe('one\n');
    expect((await git.log(root, 1, log.length - 1)).map((commit) => commit.subject)).toEqual([
      'first commit',
    ]);
    await expect(git.commit(root, 'nothing')).rejects.toThrow(/nothing to commit/);
  });

  it('amends only the message when no file is checked, keeping the index', async () => {
    const root = await repository('amend');
    raw(root, 'commit', '--quiet', '--amend', '-m', 'first commit\n\nWith a body.');
    expect(await git.headMessage(root)).toBe('first commit\n\nWith a body.');
    write(root, 'staged.txt', 'staged\n');
    await git.stage(root, ['staged.txt']);

    await git.commit(root, 'first commit, reworded', { amend: true });
    expect(raw(root, 'log', '-1', '--format=%s').trim()).toBe('first commit, reworded');
    expect(raw(root, 'show', '--name-only', '--format=', 'HEAD')).not.toContain('staged.txt');
    expect(await files(root)).toEqual(['A- staged.txt']);
  });

  it('creates, switches and deletes branches', async () => {
    const root = await repository('branches');
    await git.createBranch(root, 'feature');
    expect(await git.branches(root)).toEqual([
      { name: 'feature', current: true, remote: false },
      { name: 'main', current: false, remote: false },
    ]);
    write(root, 'a.txt', 'feature\n');
    await git.commit(root, 'on feature', { all: true });
    await git.switchBranch(root, 'main');
    expect((await git.projectStatus(root)).branch).toBe('main');
    await git.createBranch(root, 'from-feature', 'feature');
    expect((await git.log(root, 1))[0]!.subject).toBe('on feature');
    await git.switchBranch(root, 'main');
    await git.deleteBranch(root, 'from-feature', true);
    expect((await git.log(root, 50, 0, 'feature')).map((commit) => commit.subject)).toEqual([
      'on feature',
      'first commit',
    ]);
    await expect(git.deleteBranch(root, 'feature')).rejects.toThrow(/not fully merged/);
    await git.deleteBranch(root, 'feature', true);
    expect((await git.branches(root)).map((branch) => branch.name)).toEqual(['main']);
  });

  it('stashes with untracked files, applies, pops and drops', async () => {
    const root = await repository('stash');
    write(root, 'a.txt', 'stashed\n');
    write(root, 'extra.txt', 'extra\n');
    await git.stash(root, 'work in progress');
    expect(await files(root)).toEqual([]);
    const [wip] = await git.stashes(root);
    expect(wip).toEqual({
      hash: expect.stringMatching(/^[0-9a-f]{40}$/),
      message: 'On main: work in progress',
    });
    await git.applyStash(root, wip!.hash);
    expect(await files(root)).toEqual(['-M a.txt', '-U extra.txt']);
    await git.discard(root, ['a.txt', 'extra.txt']);
    /** A newer stash moves it to stash@{1}: its hash still names it. */
    write(root, 'a.txt', 'newer\n');
    await git.stash(root, 'newer');
    await git.applyStash(root, wip!.hash, true);
    expect((await git.stashes(root)).map((stash) => stash.message)).toEqual(['On main: newer']);
    expect(await files(root)).toEqual(['-M a.txt', '-U extra.txt']);
    await git.discard(root, ['a.txt', 'extra.txt']);
    const [newer] = await git.stashes(root);
    await git.dropStash(root, newer!.hash);
    expect(await git.stashes(root)).toEqual([]);
    await expect(git.dropStash(root, newer!.hash)).rejects.toThrow(/no longer exists/);
  });

  it('pushes and pulls with a remote, counts ahead and behind, and reports a conflict', async () => {
    const root = await repository('local');
    const remote = join(workspace, 'remote.git');
    raw(workspace, 'init', '--bare', '-b', 'main', remote);
    raw(root, 'remote', 'add', 'origin', remote);
    expect((await git.outgoing(root)).map((commit) => commit.subject)).toEqual(['first commit']);
    await git.push(root);
    expect(await git.outgoing(root)).toEqual([]);
    expect(await git.projectStatus(root)).toMatchObject({
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
    });

    const other = join(workspace, 'other');
    raw(workspace, 'clone', '--quiet', remote, other);
    raw(other, 'config', 'user.name', 'Other');
    raw(other, 'config', 'user.email', 'other@example.com');
    write(other, 'a.txt', 'theirs\n');
    raw(other, 'commit', '--quiet', '-am', 'their change');
    raw(other, 'push', '--quiet');

    write(root, 'a.txt', 'mine\n');
    await git.commit(root, 'my change', { all: true });
    await git.fetch(root);
    expect(await git.projectStatus(root)).toMatchObject({ ahead: 1, behind: 1 });
    expect((await git.outgoing(root)).map((commit) => commit.subject)).toEqual(['my change']);

    expect(await git.mergePull(root)).toEqual({ conflicts: true });
    const status = await git.projectStatus(root);
    expect(status.merging).toBe(true);
    expect(status.files).toEqual([{ path: 'a.txt', conflicted: true }]);

    write(root, 'a.txt', 'both\n');
    await git.stage(root, ['a.txt']);
    await git.commit(root, 'merge');
    expect(await git.projectStatus(root)).toMatchObject({ merging: false, ahead: 2, behind: 0 });
    await git.push(root);
    expect(await git.projectStatus(root)).toMatchObject({ ahead: 0, behind: 0 });
    expect(await git.mergePull(root)).toEqual({ conflicts: false });

    raw(other, 'switch', '--quiet', '-c', 'topic');
    raw(other, 'push', '--quiet', '-u', 'origin', 'topic');
    await git.fetch(root);
    expect(await git.branches(root)).toEqual([
      { name: 'main', current: true, upstream: 'origin/main', remote: false },
      { name: 'origin/main', current: false, remote: true },
      { name: 'origin/topic', current: false, remote: true },
    ]);
    await git.switchBranch(root, 'origin/topic');
    expect(await git.projectStatus(root)).toMatchObject({
      branch: 'topic',
      upstream: 'origin/topic',
    });
  });

  it('stops a remote that never answers, and the repository stays usable', async () => {
    const root = await repository('hang');
    const ssh = join(workspace, 'slow-ssh.sh');
    writeFileSync(ssh, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    raw(root, 'remote', 'add', 'origin', 'ssh://git@example.invalid/repo.git');
    raw(root, 'config', 'core.sshCommand', ssh);
    const impatient = new GitService(
      loadEnv({ NODE_ENV: 'test', FS_ROOT: workspace }, workspace),
      300,
    );
    const started = Date.now();
    await expect(impatient.push(root)).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(impatient.fetch(root)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await impatient.projectStatus(root)).branch).toBe('main');
  });
});
