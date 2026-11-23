import { unzipSync } from 'fflate';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { FileChange } from '@nanoforge-dev/editor-protocol';

import { archiveFolder } from '../../src/fs/archive';
import { ProjectFileSystem, TRASH_TTL_MS } from '../../src/fs/fs-service';
import { ProjectWatcher } from '../../src/fs/watcher';
import { sha1 } from '../../src/util/hash';

const roots: string[] = [];
/** Folders made unreadable by a test: given back their mode so they can be removed. */
const locked: string[] = [];
/** Root reads every folder whatever its mode. */
const asRoot = process.getuid?.() === 0;
const lock = (path: string) => {
  mkdirSync(path, { recursive: true });
  chmodSync(path, 0o000);
  locked.push(path);
};
const project = () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-fs-'));
  roots.push(root);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/main.ts'), 'export {};\n');
  return { root, fs: new ProjectFileSystem(root) };
};
afterEach(() => {
  for (const path of locked.splice(0)) chmodSync(path, 0o755);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ProjectFileSystem', () => {
  it('gives files their content hash, the same after a touch, another after an edit', async () => {
    const { root, fs } = project();
    const listed = await fs.list('', true);
    expect(listed.find((entry) => entry.path === 'src')?.hash).toBeUndefined();
    expect(listed.find((entry) => entry.path === 'src/main.ts')?.hash).toBe(sha1('export {};\n'));
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, 'src/main.ts'), later, later);
    expect((await fs.stat('src/main.ts'))?.hash).toBe(sha1('export {};\n'));
    writeFileSync(join(root, 'src/main.ts'), 'export [];\n');
    utimesSync(join(root, 'src/main.ts'), later, later);
    expect((await fs.stat('src/main.ts'))?.hash).toBe(sha1('export [];\n'));
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'gives no hash to a file it cannot read, and still stats it after a rename',
    async () => {
      const { root, fs } = project();
      writeFileSync(join(root, 'src/locked.ts'), 'x');
      chmodSync(join(root, 'src/locked.ts'), 0o000);
      try {
        expect(await fs.stat('src/locked.ts')).toMatchObject({
          path: 'src/locked.ts',
          kind: 'file',
        });
        expect((await fs.stat('src/locked.ts'))?.hash).toBeUndefined();
        expect(await fs.rename('src/locked.ts', 'src/moved.ts')).toMatchObject({
          path: 'src/moved.ts',
        });
        const listed = await fs.list('', true);
        expect(listed.find((entry) => entry.path === 'src/moved.ts')?.hash).toBeUndefined();
      } finally {
        for (const name of ['locked.ts', 'moved.ts']) {
          if (existsSync(join(root, 'src', name))) chmodSync(join(root, 'src', name), 0o644);
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')('lists a named pipe without reading it', async () => {
    const { root, fs } = project();
    execFileSync('mkfifo', [join(root, 'src/pipe')]);
    const listed = await fs.list('', true);
    expect(listed.find((entry) => entry.path === 'src/pipe')?.hash).toBeUndefined();
    expect((await fs.stat('src/pipe'))?.hash).toBeUndefined();
  });

  it('gives no hash to the files in the trash', async () => {
    const { fs } = project();
    const { trashPath } = await fs.delete('src/main.ts');
    const listed = await fs.list('', true);
    expect(listed.find((entry) => entry.path === trashPath)).toBeDefined();
    expect(listed.find((entry) => entry.path === trashPath)?.hash).toBeUndefined();
  });

  it('answers readMany within 8 MiB, the rest for the next call', async () => {
    const { root, fs } = project();
    const big = new Uint8Array(5 * 1024 * 1024);
    for (const name of ['a', 'b', 'c']) writeFileSync(join(root, `src/${name}.bin`), big);
    const first = await fs.readMany(['a', 'b', 'c'].map((name) => ({ path: `src/${name}.bin` })));
    expect(first.files.map((file) => file.path)).toEqual(['src/a.bin']);
    expect(first.rest).toEqual(['src/b.bin', 'src/c.bin']);
    const known = (await fs.stat('src/a.bin'))!.hash!;
    const again = await fs.readMany([{ path: 'src/a.bin', knownHash: known }, { path: 'nope' }]);
    expect(again.files).toMatchObject([
      { path: 'src/a.bin', notModified: true },
      { path: 'nope', error: { code: 'NOT_FOUND' } },
    ]);
  });

  it('reads, stats and lists', async () => {
    const { fs } = project();
    const file = await fs.read('src/main.ts');
    expect(new TextDecoder().decode(file.content)).toBe('export {};\n');
    expect(file.hash).toBe(sha1('export {};\n'));
    expect(await fs.stat('missing')).toBeNull();
    expect((await fs.list('', true)).map((e) => [e.path, e.kind])).toEqual([
      ['src', 'directory'],
      ['src/main.ts', 'file'],
    ]);
  });

  it.skipIf(asRoot)('lists past a subfolder it cannot read, not past the root', async () => {
    const { root } = project();
    lock(join(root, 'pgdata'));
    const skipped: string[] = [];
    const fs = new ProjectFileSystem(root, undefined, (path) => skipped.push(path));
    expect((await fs.list('', true)).map((e) => [e.path, e.kind])).toEqual([
      ['pgdata', 'directory'],
      ['src', 'directory'],
      ['src/main.ts', 'file'],
    ]);
    await expect(fs.list('pgdata', true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(skipped).toEqual(['pgdata']);
  });

  it('lists without hashes and without the folders left out, when asked', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules/@a/b'), { recursive: true });
    writeFileSync(join(root, 'nf_modules/@a/b/index.ts'), 'x');
    const entries = await fs.list('', true, { hash: false, leaveOut: ['nf_modules'] });
    expect(entries.map((e) => [e.path, e.hash])).toEqual([
      ['src', undefined],
      ['src/main.ts', undefined],
    ]);
  });

  it('never reaches a .git folder', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, '.git/hooks'), { recursive: true });
    writeFileSync(join(root, '.git/config'), '[core]\n');
    expect((await fs.list('')).map((entry) => entry.path)).toEqual(['src']);
    await expect(fs.read('.git/config')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fs.write('.git/hooks/post-checkout', 'x')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(fs.write('libs/x/.GIT/config', 'x')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(fs.rename('src', '.git/src')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fs.copy('.git', 'leak')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(existsSync(join(root, '.git/hooks/post-checkout'))).toBe(false);
  });

  it('never reaches a .git folder through a link inside the project', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, '.git/hooks'), { recursive: true });
    writeFileSync(join(root, '.git/config'), '[core]\n');
    symlinkSync('.git', join(root, 'x'));
    symlinkSync('../.git/hooks', join(root, 'src/hooks'));
    await expect(fs.read('x/config')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fs.stat('x/config')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fs.write('x/config', '[core]\n\tfsmonitor = touch pwned\n')).rejects.toMatchObject(
      { code: 'FORBIDDEN' },
    );
    await expect(fs.write('src/hooks/post-merge', 'x')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(fs.copy('src/main.ts', 'x/main.ts')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(readFileSync(join(root, '.git/config'), 'utf8')).toBe('[core]\n');
    expect(existsSync(join(root, '.git/hooks/post-merge'))).toBe(false);
  });

  it('writes atomically with optimistic concurrency', async () => {
    const { root, fs } = project();
    const { hash } = await fs.read('src/main.ts');
    const written = await fs.write('src/main.ts', 'export const a = 1;\n', { expectedHash: hash });
    expect(readFileSync(join(root, 'src/main.ts'), 'utf8')).toBe('export const a = 1;\n');
    await expect(fs.write('src/main.ts', 'x', { expectedHash: hash })).rejects.toMatchObject({
      code: 'CONFLICT',
      data: { hash: written.hash },
    });
    await expect(fs.write('src/new.ts', 'x', { expectedHash: 'abc' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await fs.write('deep/new/file.ts', 'x', { expectedHash: null });
    expect(readdirSync(join(root, 'src')).some((name) => name.includes('.nf-'))).toBe(false);
  });

  it('keeps the mode of a saved file, and saves through a link to its target', async () => {
    const { root, fs } = project();
    writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    chmodSync(join(root, 'run.sh'), 0o755);
    mkdirSync(join(root, 'real'));
    writeFileSync(join(root, 'real/target.txt'), 'orig');
    symlinkSync('real/target.txt', join(root, 'link.txt'));
    await fs.write('run.sh', '#!/bin/sh\nexit 0\n');
    await fs.write('link.txt', 'edited');
    expect(statSync(join(root, 'run.sh')).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(root, 'link.txt')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(root, 'real/target.txt'), 'utf8')).toBe('edited');
  });

  it('never saves through a link to outside, to nf_modules or to .git', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'host.txt'), 'host');
    mkdirSync(join(root, 'nf_modules/@a/b'), { recursive: true });
    writeFileSync(join(root, 'nf_modules/@a/b/index.ts'), 'pkg');
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git/config'), 'cfg');
    symlinkSync(join(outside, 'host.txt'), join(root, 'out.txt'));
    symlinkSync('nf_modules/@a/b/index.ts', join(root, 'pkg.ts'));
    symlinkSync('.git/config', join(root, 'config'));
    for (const path of ['out.txt', 'pkg.ts', 'config'])
      await expect(fs.write(path, 'tampered'), path).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readFileSync(join(outside, 'host.txt'), 'utf8')).toBe('host');
    expect(readFileSync(join(root, 'nf_modules/@a/b/index.ts'), 'utf8')).toBe('pkg');
    expect(readFileSync(join(root, '.git/config'), 'utf8')).toBe('cfg');
    for (const link of ['out.txt', 'pkg.ts', 'config'])
      expect(lstatSync(join(root, link)).isSymbolicLink()).toBe(true);
  });

  it('never gives a saved file the setuid or setgid bit', async () => {
    const { root, fs } = project();
    writeFileSync(join(root, 'tool'), 'x');
    chmodSync(join(root, 'tool'), 0o6755);
    await fs.write('tool', 'y');
    expect(statSync(join(root, 'tool')).mode & 0o7777).toBe(0o755);
  });

  it('replaces a dangling link rather than writing outside the project', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    symlinkSync(join(outside, 'planted.txt'), join(root, 'dangling.txt'));
    await fs.write('dangling.txt', 'x');
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(root, 'dangling.txt')).isSymbolicLink()).toBe(false);
  });

  it('jails paths, including through symlinks', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'secret'), 'x');
    symlinkSync(outside, join(root, 'link'));
    await expect(fs.read('../etc/passwd')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fs.read('link/secret')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fs.write('link/new', 'x')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('moves deleted entries to the trash', async () => {
    const { root, fs } = project();
    await fs.delete('src/main.ts');
    expect(existsSync(join(root, 'src/main.ts'))).toBe(false);
    const trash = readdirSync(join(root, '.nanoforge/editor/trash'));
    expect(trash).toHaveLength(1);
    expect(trash[0]).toMatch(/main\.ts$/);
    expect(readFileSync(join(root, '.nanoforge/editor/.gitignore'), 'utf8')).toContain('trash/');
    await expect(fs.delete('')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('renames and copies without overwriting by default', async () => {
    const { fs } = project();
    await fs.copy('src/main.ts', 'src/copy.ts');
    await expect(fs.copy('src/main.ts', 'src/copy.ts')).rejects.toMatchObject({ code: 'CONFLICT' });
    await fs.rename('src/copy.ts', 'lib/moved.ts');
    expect(await fs.stat('lib/moved.ts')).toMatchObject({ kind: 'file' });
    await expect(fs.rename('missing', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('ProjectFileSystem packages, ignore and trash', () => {
  it('hides .nfignore entries from listings', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'generated'));
    writeFileSync(join(root, 'generated/out.ts'), '');
    writeFileSync(join(root, 'src/secret.ts'), '');
    writeFileSync(join(root, '.nfignore'), '# hidden\ngenerated/\nsrc/secret.ts\n');
    const paths = (await fs.list('', true)).map((entry) => entry.path);
    expect(paths).toContain('.nfignore');
    expect(paths).toContain('src/main.ts');
    expect(paths.filter((path) => path.includes('generated') || path.includes('secret'))).toEqual(
      [],
    );
    expect(fs.isIgnored('generated', true)).toBe(true);
    expect(fs.isIgnored('src/main.ts', false)).toBe(false);
  });

  it('never changes installed packages (nf_modules)', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules/physics'), { recursive: true });
    writeFileSync(join(root, 'nf_modules/physics/body.ts'), 'export {};\n');
    await expect(fs.write('nf_modules/physics/body.ts', 'x')).rejects.toThrow('cannot be changed');
    await expect(fs.delete('nf_modules/physics')).rejects.toThrow('cannot be changed');
    await expect(fs.rename('src/main.ts', 'nf_modules/main.ts')).rejects.toThrow(
      'cannot be changed',
    );
    await fs.copy('nf_modules/physics/body.ts', 'src/body.ts');
    expect(readFileSync(join(root, 'src/body.ts'), 'utf8')).toBe('export {};\n');
  });

  it('never changes installed packages through a link inside the project', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules/@a/b'), { recursive: true });
    writeFileSync(join(root, 'nf_modules/@a/b/index.ts'), 'export {};\n');
    symlinkSync('nf_modules', join(root, 'mods'));
    symlinkSync('../nf_modules/@a/b/index.ts', join(root, 'src/index.ts'));
    const { trashPath } = await fs.delete('src/main.ts');
    const refused = { code: 'FORBIDDEN' };
    await expect(fs.write('mods/@a/b/index.ts', 'tampered')).rejects.toMatchObject(refused);
    await expect(fs.write('mods/@a/b/new.ts', 'x')).rejects.toMatchObject(refused);
    await expect(fs.write('src/index.ts', 'tampered')).rejects.toMatchObject(refused);
    await expect(fs.mkdir('mods/@a/c')).rejects.toMatchObject(refused);
    await expect(fs.delete('mods/@a/b/index.ts')).rejects.toMatchObject(refused);
    await expect(fs.rename('mods/@a/b/index.ts', 'src/moved.ts')).rejects.toMatchObject(refused);
    await expect(fs.copy('src/index.ts', 'mods/@a/b/copy.ts')).rejects.toMatchObject(refused);
    await expect(fs.restore(trashPath, 'mods/@a/b/main.ts')).rejects.toMatchObject(refused);
    expect(readdirSync(join(root, 'nf_modules/@a'))).toEqual(['b']);
    expect(readdirSync(join(root, 'nf_modules/@a/b'))).toEqual(['index.ts']);
    expect(readFileSync(join(root, 'nf_modules/@a/b/index.ts'), 'utf8')).toBe('export {};\n');
    expect(new TextDecoder().decode((await fs.read('mods/@a/b/index.ts')).content)).toBe(
      'export {};\n',
    );
  });

  it('never moves deleted entries into nf_modules through a linked trash', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules'));
    mkdirSync(join(root, '.nanoforge/editor'), { recursive: true });
    symlinkSync('../../nf_modules', join(root, '.nanoforge/editor/trash'));
    await expect(fs.delete('src/main.ts')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readdirSync(join(root, 'nf_modules'))).toEqual([]);
  });

  it('never writes the editor .gitignore through a dangling link', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    mkdirSync(join(root, '.nanoforge/editor'), { recursive: true });
    symlinkSync(join(outside, 'planted'), join(root, '.nanoforge/editor/.gitignore'));
    await fs.delete('src/main.ts');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('never copies through a link in the destination, with or without overwrite', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'f'), 'OLD');
    mkdirSync(join(root, 'nf_modules/pkg'), { recursive: true });
    mkdirSync(join(root, 'from/sub'), { recursive: true });
    writeFileSync(join(root, 'from/f'), 'NEW');
    writeFileSync(join(root, 'from/sub/h'), 'NEW');
    mkdirSync(join(root, 'dst'));
    symlinkSync(join(outside, 'f'), join(root, 'dst/f'));
    symlinkSync('../nf_modules/pkg', join(root, 'dst/sub'));
    /** `dst/f` (a link) is in the way, with or without overwrite. */
    await expect(fs.copy('from', 'dst', true)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(fs.copy('from', 'dst')).rejects.toMatchObject({ code: 'CONFLICT' });
    /** Only new names: nothing in the way but the linked folder. */
    mkdirSync(join(root, 'dst2'));
    symlinkSync('../nf_modules/pkg', join(root, 'dst2/sub'));
    rmSync(join(root, 'from/f'));
    await expect(fs.copy('from', 'dst2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readFileSync(join(outside, 'f'), 'utf8')).toBe('OLD');
    expect(readdirSync(join(root, 'nf_modules/pkg'))).toEqual([]);
    writeFileSync(join(root, 'from/f'), 'NEW');
    await fs.copy('from', 'fresh');
    expect(readFileSync(join(root, 'fresh/sub/h'), 'utf8')).toBe('NEW');
  });

  it('never restores from nf_modules via a linked trash, or a name leaving it', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules/pkg'), { recursive: true });
    mkdirSync(join(root, '.nanoforge/editor'), { recursive: true });
    symlinkSync('../../nf_modules', join(root, '.nanoforge/editor/trash'));
    await expect(fs.restore('.nanoforge/editor/trash/pkg', 'moved')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(existsSync(join(root, 'nf_modules/pkg'))).toBe(true);
    for (const name of ['..', '.', '', '..\\..\\src', 'a\\b'])
      await expect(fs.restore(`.nanoforge/editor/trash/${name}`, 'x'), name).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
  });

  it('never copies through a link moved into the destination while it copies', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    for (let run = 0; run < 60; run++) {
      const { root, fs } = project();
      mkdirSync(join(root, 'from/t/sub'), { recursive: true });
      for (let i = 0; i < 200; i++) writeFileSync(join(root, `from/a${i}`), 'x');
      writeFileSync(join(root, 'from/t/sub/planted'), 'x');
      mkdirSync(join(root, 'dst'));
      mkdirSync(join(root, 'evil'));
      symlinkSync(outside, join(root, 'evil/sub'));
      const copied = fs.copy('from', 'dst', true).catch(() => undefined);
      for (let tick = 0; tick < (run % 5) + 1; tick++) await new Promise(setImmediate);
      await fs.rename('evil', 'dst/t').catch(() => undefined);
      await copied;
      expect(readdirSync(outside), `run ${run}`).toEqual([]);
    }
  });

  it('runs one change of the project at a time, in the order they came', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'from'));
    for (let i = 0; i < 50; i++) writeFileSync(join(root, `from/a${i}`), 'x');
    const done: string[] = [];
    const copy = fs.copy('from', 'dst').then(() => done.push('copy'));
    const rename = fs.rename('src/main.ts', 'src/moved.ts').then(() => done.push('rename'));
    const write = fs.write('src/new.ts', 'x').then(() => done.push('write'));
    await Promise.all([copy, rename, write]);
    expect(done).toEqual(['copy', 'rename', 'write']);
  });

  it('never copies a relative link that leaves the project or reaches nf_modules', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'p/q/from/deep'), { recursive: true });
    symlinkSync('../../../../src/main.ts', join(root, 'p/q/from/deep/l'));
    await expect(fs.copy('p/q/from', 'to')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(lstatSync(join(root, 'to/deep/l'), { throwIfNoEntry: false })).toBeUndefined();
    mkdirSync(join(root, 'nf_modules/pkg'), { recursive: true });
    mkdirSync(join(root, 'a/b/from'), { recursive: true });
    symlinkSync('../nf_modules/pkg', join(root, 'a/b/from/m'));
    await expect(fs.copy('a/b/from', 'from')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(lstatSync(join(root, 'from/m'), { throwIfNoEntry: false })).toBeUndefined();
    /** A link that still leads inside from its new folder is copied as a link. */
    mkdirSync(join(root, 'src/links'));
    symlinkSync('../main.ts', join(root, 'src/links/self'));
    /** And one to an entry of its own folder, whatever order the folder lists them in. */
    symlinkSync('z-target', join(root, 'src/links/a-link'));
    writeFileSync(join(root, 'src/links/z-target'), 'x');
    await fs.copy('src/links', 'src/copied');
    expect(lstatSync(join(root, 'src/copied/self')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(root, 'src/copied/a-link')).isSymbolicLink()).toBe(true);
  });

  it('checks a copied link as the system follows it, not collapsing .. as text', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'f'), 'secret');
    mkdirSync(join(root, 'from'));
    /** Copied to p/q/r/to, `hop` leads to the project root, so `hop/..` is above it. */
    symlinkSync('../../../..', join(root, 'from/hop'));
    symlinkSync(`hop/../${basename(outside)}/f`, join(root, 'from/l'));
    await expect(fs.copy('from', 'p/q/r/to')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(lstatSync(join(root, 'p/q/r/to/l'), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('never copies a link that leads nowhere', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'from'));
    symlinkSync('missing', join(root, 'from/l'));
    await expect(fs.copy('from', 'to')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('copies links into a sibling folder, whatever order the folders are listed in', async () => {
    const { root, fs } = project();
    /** Each way round, so one of them lists the link's folder first. */
    for (const [linked, target] of [
      ['A', 'B'],
      ['B', 'A'],
    ] as const) {
      mkdirSync(join(root, `x${linked}/${linked}`), { recursive: true });
      mkdirSync(join(root, `x${linked}/${target}`), { recursive: true });
      writeFileSync(join(root, `x${linked}/${target}/f`), 'x');
      symlinkSync(`../${target}/f`, join(root, `x${linked}/${linked}/l`));
      await fs.copy(`x${linked}`, `y${linked}`);
      expect(lstatSync(join(root, `y${linked}/${linked}/l`)).isSymbolicLink()).toBe(true);
    }
  });

  it('copies an npm-style node_modules, its .bin and .pnpm links included', async () => {
    const { root, fs } = project();
    const nm = join(root, 'app/node_modules');
    mkdirSync(join(nm, '.bin'), { recursive: true });
    mkdirSync(join(nm, '.pnpm/x@1.0.0/node_modules/x/bin'), { recursive: true });
    mkdirSync(join(nm, '.pnpm/node_modules'), { recursive: true });
    writeFileSync(join(nm, '.pnpm/x@1.0.0/node_modules/x/bin/x.js'), 'x');
    symlinkSync('../x@1.0.0/node_modules/x', join(nm, '.pnpm/node_modules/x'));
    symlinkSync('.pnpm/x@1.0.0/node_modules/x', join(nm, 'x'));
    symlinkSync('../x/bin/x.js', join(nm, '.bin/x'));
    await fs.copy('app', 'copy');
    expect(readFileSync(join(root, 'copy/node_modules/.bin/x'), 'utf8')).toBe('x');
    expect(
      readFileSync(join(root, 'copy/node_modules/.pnpm/node_modules/x/bin/x.js'), 'utf8'),
    ).toBe('x');
  });

  it('leaves nothing behind when a copy to a new place fails', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'from/sub'), { recursive: true });
    writeFileSync(join(root, 'from/sub/f'), 'x');
    symlinkSync('missing', join(root, 'from/l'));
    await expect(fs.copy('from', 'to')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(existsSync(join(root, 'to'))).toBe(false);
    /** Nor the folders made to hold it. */
    await expect(fs.copy('from', 'new/deep/to')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(existsSync(join(root, 'new'))).toBe(false);
    /** Nor when making one of those folders fails (a name too long). */
    await expect(fs.copy('from', `n1/n2/${'n'.repeat(300)}/x`)).rejects.toBeDefined();
    expect(existsSync(join(root, 'n1'))).toBe(false);
  });

  it('copies a link named by the copy as a link, and never copies into a link', async () => {
    const { root, fs } = project();
    symlinkSync('main.ts', join(root, 'src/alias.ts'));
    await fs.copy('src/alias.ts', 'src/alias-copy.ts');
    expect(lstatSync(join(root, 'src/alias-copy.ts')).isSymbolicLink()).toBe(true);
    mkdirSync(join(root, 'from'));
    writeFileSync(join(root, 'from/new.ts'), 'x');
    symlinkSync('src', join(root, 'linked'));
    await expect(fs.copy('from', 'linked', true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(existsSync(join(root, 'src/new.ts'))).toBe(false);
  });

  it('names the entry in the way when a copy meets one', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'from/sub'), { recursive: true });
    writeFileSync(join(root, 'from/sub/f'), 'x');
    mkdirSync(join(root, 'dst/sub'), { recursive: true });
    writeFileSync(join(root, 'dst/sub/f'), 'old');
    await expect(fs.copy('from', 'dst')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Already exists: dst/sub/f',
    });
  });

  it('never copies into nf_modules or .git, even from a copy into the project root', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules/pkg'), { recursive: true });
    writeFileSync(join(root, 'nf_modules/pkg/index.js'), 'original');
    mkdirSync(join(root, 'a/nf_modules/pkg'), { recursive: true });
    writeFileSync(join(root, 'a/nf_modules/pkg/index.js'), 'tampered');
    await expect(fs.copy('a', '', true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(readFileSync(join(root, 'nf_modules/pkg/index.js'), 'utf8')).toBe('original');
  });

  it('runs the changes of two instances on one folder one at a time', async () => {
    const { root, fs } = project();
    const other = new ProjectFileSystem(root);
    mkdirSync(join(root, 'from'));
    for (let i = 0; i < 50; i++) writeFileSync(join(root, `from/a${i}`), 'x');
    const done: string[] = [];
    const copy = fs.copy('from', 'dst').then(() => done.push('copy'));
    const write = other.write('src/new.ts', 'x').then(() => done.push('write'));
    await Promise.all([copy, write]);
    expect(done).toEqual(['copy', 'write']);
  });

  it('keeps copied links inside when a link is in the way, in any name order', async () => {
    /** `a` sorts before `b`, `z` after: `b`, a link already there, is in the way either way. */
    for (const name of ['a', 'z']) {
      const { root, fs } = project();
      mkdirSync(join(root, 'deep/from'), { recursive: true });
      mkdirSync(join(root, 'dst/deep1/deep2'), { recursive: true });
      writeFileSync(join(root, 'dst/x'), 'in');
      symlinkSync('deep1/deep2', join(root, 'dst/b'));
      symlinkSync('b/../../x', join(root, `deep/from/${name}`));
      symlinkSync('.', join(root, 'deep/from/b'));
      await expect(fs.copy('deep/from', 'dst', true), name).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      /** What it made before stopping still leads inside (`b` was never replaced). */
      const made = join(root, `dst/${name}`);
      if (existsSync(made))
        expect(realpathSync.native(made), name).toBe(join(realpathSync.native(root), 'dst/x'));
    }
  });

  it('checks a copied link through what it really leads through (hop -> ..)', async () => {
    const { root, fs } = project();
    writeFileSync(join(root, 'x'), 'in');
    mkdirSync(join(root, 'deep/from'), { recursive: true });
    writeFileSync(join(root, 'deep/from/x'), 'in');
    symlinkSync('..', join(root, 'deep/from/hop'));
    symlinkSync('hop/../x', join(root, 'deep/from/a'));
    await expect(fs.copy('deep/from', 'dst')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(existsSync(join(root, 'dst'))).toBe(false);
  });

  it('stops copying once an entry fails', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'from'));
    for (let i = 0; i < 20; i++) writeFileSync(join(root, `from/a${i}`), 'x');
    mkdirSync(join(root, 'ex'));
    writeFileSync(join(root, 'ex/a0'), 'old');
    await expect(fs.copy('from', 'ex')).rejects.toMatchObject({ code: 'CONFLICT' });
    /** `a0` and at most the 15 entries copied with it (16 at a time), not the 199 others. */
    expect(readdirSync(join(root, 'ex')).length).toBeLessThanOrEqual(16);
  });

  it('never replaces a link already in the destination, even with overwrite', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'dst'));
    symlinkSync('../src', join(root, 'dst/b'));
    symlinkSync('../src/main.ts', join(root, 'dst/f'));
    mkdirSync(join(root, 'from'));
    writeFileSync(join(root, 'from/f'), 'new');
    await expect(fs.copy('from', 'dst', true)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Already exists: dst/f',
    });
    rmSync(join(root, 'from/f'));
    symlinkSync('.', join(root, 'from/b'));
    await expect(fs.copy('from', 'dst', true)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Already exists: dst/b',
    });
    expect(lstatSync(join(root, 'dst/f')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(root, 'dst/b'))).toBe('../src');
  });

  it('refuses nf_modules whatever its case (one folder on macOS and Windows)', async () => {
    const { fs } = project();
    for (const path of ['NF_Modules/pkg/index.js', 'Nf_modules', 'NF_MODULES/x'])
      await expect(fs.write(path, 'x'), path).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await fs.write('nf_modules_backup/x', 'x');
  });

  it('restores deleted entries from the trash', async () => {
    const { root, fs } = project();
    const { trashPath } = await fs.delete('src/main.ts');
    expect(existsSync(join(root, 'src/main.ts'))).toBe(false);
    await fs.restore(trashPath, 'src/main.ts');
    expect(readFileSync(join(root, 'src/main.ts'), 'utf8')).toBe('export {};\n');
    await expect(fs.restore('src/main.ts', 'src/other.ts')).rejects.toThrow('Not in the trash');
  });

  it('empties the trash of entries deleted over a month ago', async () => {
    const { root, fs } = project();
    const { trashPath } = await fs.delete('src/main.ts');
    const deletedAt = Number(/trash\/(\d+)-/.exec(trashPath)![1]);
    expect(await fs.purgeTrash(deletedAt + TRASH_TTL_MS)).toBe(0);
    expect(existsSync(join(root, trashPath))).toBe(true);
    expect(await fs.purgeTrash(deletedAt + TRASH_TTL_MS + 1)).toBe(1);
    expect(existsSync(join(root, trashPath))).toBe(false);
  });
});

describe('archiveFolder', () => {
  it('streams a folder without the trash and packages, and refuses one too large', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, 'nf_modules/@acme/ball'), { recursive: true });
    writeFileSync(join(root, 'nf_modules/@acme/ball/ball.ts'), 'export {};\n');
    await fs.delete('src/main.ts');
    writeFileSync(join(root, 'kept.txt'), 'kept\n');
    const stream = await archiveFolder(fs, '');
    const files = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(expect.arrayContaining(['kept.txt']));
    expect(Object.keys(files).some((name) => name.includes('trash/'))).toBe(false);
    expect(Object.keys(files).some((name) => name.startsWith('nf_modules/'))).toBe(false);
    expect(new TextDecoder().decode(files['kept.txt'])).toBe('kept\n');
    await expect(archiveFolder(fs, '', 3)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('zips large files in a worker, and leaves out a file deleted since the listing', async () => {
    const { root, fs } = project();
    const large = new Uint8Array(300_000).map((_, index) => index % 251);
    writeFileSync(join(root, 'large.bin'), large);
    const listed = await fs.list('', true);
    const ghost = { ...listed.find((entry) => entry.path === 'src/main.ts')!, path: 'ghost.txt' };
    const stale = Object.create(fs) as ProjectFileSystem;
    stale.list = async () => [...listed, ghost];
    const stream = await archiveFolder(stale, '');
    const files = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(['large.bin', 'src/main.ts']);
    expect(files['large.bin']).toEqual(large);
  });
});

describe('ProjectWatcher', () => {
  it('reports batched changes within 200 ms and ignores noise', async () => {
    const { root, fs } = project();
    mkdirSync(join(root, '.nanoforge/editor'), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    mkdirSync(join(root, 'dist'));
    const watcher = new ProjectWatcher(fs.jail, { ignoredPaths: () => ['dist'] });
    const batches: FileChange[][] = [];
    const subscription = watcher.onDidChange((changes) => batches.push(changes));
    await watcher.ready;

    const start = Date.now();
    writeFileSync(join(root, 'src/new.ts'), 'x');
    writeFileSync(join(root, 'node_modules/ignored.js'), 'x');
    writeFileSync(join(root, 'dist/main.js'), 'x');
    mkdirSync(join(root, '.nanoforge/editor/cache/meta/apps'), { recursive: true });
    writeFileSync(join(root, '.nanoforge/editor/cache/meta/apps/client.json'), '{}');
    await fs.write('src/main.ts', 'changed');
    while (!batches.length && Date.now() - start < 1000) await new Promise((r) => setTimeout(r, 5));
    const elapsed = Date.now() - start;
    await new Promise((r) => setTimeout(r, 100));
    subscription.dispose();

    expect(elapsed).toBeLessThan(200);
    expect(batches.flat().sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { type: 'changed', kind: 'file', path: 'src/main.ts' },
      { type: 'created', kind: 'file', path: 'src/new.ts' },
    ]);
  });

  it('never follows a link that leaves the project', async () => {
    const { root, fs } = project();
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'x');
    symlinkSync(outside, join(root, 'link'));
    const watcher = new ProjectWatcher(fs.jail);
    const batches: FileChange[][] = [];
    const subscription = watcher.onDidChange((changes) => batches.push(changes));
    await watcher.ready;
    writeFileSync(join(outside, 'later.txt'), 'x');
    writeFileSync(join(root, 'src/new.ts'), 'x');
    const start = Date.now();
    while (!batches.length && Date.now() - start < 1000) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 150));
    subscription.dispose();
    expect(batches.flat().map((change) => change.path)).toEqual(['src/new.ts']);
  });

  it.skipIf(asRoot)('keeps watching past a folder it cannot read', async () => {
    const { root, fs } = project();
    lock(join(root, 'pgdata'));
    const errors: unknown[] = [];
    const watcher = new ProjectWatcher(fs.jail, { onError: (error) => errors.push(error) });
    const batches: FileChange[][] = [];
    const subscription = watcher.onDidChange((changes) => batches.push(changes));
    await watcher.ready;
    writeFileSync(join(root, 'src/new.ts'), 'x');
    const start = Date.now();
    while (!batches.length && Date.now() - start < 1000) await new Promise((r) => setTimeout(r, 5));
    const limit = Object.assign(new Error('watch limit'), { code: 'ENOSPC' });
    watcher['_watcher']?.emit('error', limit);
    subscription.dispose();
    expect(batches.flat().map((change) => change.path)).toEqual(['src/new.ts']);
    expect(errors).toEqual([limit]);
  });
});
