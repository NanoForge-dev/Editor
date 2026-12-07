import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProjectFileSystem } from '../../src/fs/fs-service';

/** Runs before the walk reads a source folder: where a test moves things outside the file API. */
let beforeRead: ((path: string) => void) | undefined;
/** Runs before the copy looks up where a path really leads. */
let beforeRealpath: ((path: string) => void) | undefined;
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>();
  return {
    ...real,
    readdir: ((path: string, ...rest: unknown[]) => {
      beforeRead?.(String(path));
      return (real.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.readdir,
    realpath: ((path: string, ...rest: unknown[]) => {
      beforeRealpath?.(String(path));
      return (real.realpath as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.realpath,
  };
});

const roots: string[] = [];
afterEach(() => {
  beforeRead = undefined;
  beforeRealpath = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('copy and changes outside the file API', () => {
  it('stops when a folder it copies into is swapped for a link during the copy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-moved-'));
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(root, outside);
    mkdirSync(join(root, 'from/t/sub'), { recursive: true });
    writeFileSync(join(root, 'from/t/sub/f'), 'x');
    mkdirSync(join(root, 'evil'));
    symlinkSync(outside, join(root, 'evil/sub'));
    beforeRead = (path) => {
      if (!path.endsWith(join('from', 't', 'sub'))) return;
      beforeRead = undefined;
      renameSync(join(root, 'dst/t'), join(root, 'moved'));
      renameSync(join(root, 'evil'), join(root, 'dst/t'));
    };
    await expect(new ProjectFileSystem(root).copy('from', 'dst')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('never cleans up through a parent swapped for a link when the copy fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-moved-'));
    const victim = mkdtempSync(join(tmpdir(), 'nf-victim-'));
    roots.push(root, victim);
    mkdirSync(join(victim, 't/keep'), { recursive: true });
    writeFileSync(join(victim, 't/keep/precious'), 'data');
    mkdirSync(join(root, 'from/sub'), { recursive: true });
    writeFileSync(join(root, 'from/sub/f'), 'x');
    mkdirSync(join(root, 'dst'));
    beforeRead = (path) => {
      if (!path.endsWith(join('from', 'sub'))) return;
      beforeRead = undefined;
      renameSync(join(root, 'dst'), join(root, 'dst-moved'));
      symlinkSync(victim, join(root, 'dst'));
    };
    await expect(new ProjectFileSystem(root).copy('from', 'dst/t')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(readFileSync(join(victim, 't/keep/precious'), 'utf8')).toBe('data');
  });

  it('keeps what another writer adds to a folder a failing copy made', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-moved-'));
    roots.push(root);
    mkdirSync(join(root, 'from'));
    writeFileSync(join(root, 'from/f'), 'x');
    symlinkSync('missing', join(root, 'from/l'));
    beforeRead = (path) => {
      if (!path.endsWith('from')) return;
      beforeRead = undefined;
      writeFileSync(join(root, 'new/deep/other.txt'), 'theirs');
    };
    await expect(new ProjectFileSystem(root).copy('from', 'new/deep/to')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(readFileSync(join(root, 'new/deep/other.txt'), 'utf8')).toBe('theirs');
    expect(readdirSync(join(root, 'new/deep'))).toEqual(['other.txt']);
  });

  it('removes every link that leads outside once all are made, not only the first', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nf-moved-'));
    const outside = mkdtempSync(join(tmpdir(), 'nf-outside-'));
    roots.push(root, outside);
    writeFileSync(join(outside, 'x'), 'secret');
    writeFileSync(join(outside, 'y'), 'secret');
    mkdirSync(join(root, 'dst/hop'), { recursive: true });
    writeFileSync(join(root, 'dst/hop/x'), 'in');
    writeFileSync(join(root, 'dst/hop/y'), 'in');
    mkdirSync(join(root, 'from'));
    symlinkSync('hop/x', join(root, 'from/l1'));
    symlinkSync('hop/y', join(root, 'from/l2'));
    /** Once both links are made, `hop` is swapped for a link out of the project. */
    beforeRealpath = (path) => {
      if (!path.endsWith(join('dst', 'l1'))) return;
      beforeRealpath = undefined;
      renameSync(join(root, 'dst/hop'), join(root, 'hop-old'));
      symlinkSync(outside, join(root, 'dst/hop'));
    };
    await expect(new ProjectFileSystem(root).copy('from', 'dst')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(readdirSync(join(root, 'dst')).sort()).toEqual(['hop']);
  });
});
