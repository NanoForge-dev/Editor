import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { COLLAB_TEXT } from '@nanoforge-dev/editor-protocol';

import { DocStore, UnreadableDocError } from '../../src/collab/doc-store';
import { MAX_DOC_BYTES, SharedDoc } from '../../src/collab/shared-doc';
import { sha1 } from '../../src/util/hash';

let root: string;
let store: DocStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nf-collab-'));
  store = new DocStore(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const disk = (text: string) => ({ text, hash: sha1(text) });
const load = (text: string, path = 'a.ts') => SharedDoc.load(store, path, disk(text));

/** A client's doc, and the update that each of its edits makes. */
const clientOf = (shared: SharedDoc) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, shared.diff(Y.encodeStateVector(doc)));
  const text = doc.getText(COLLAB_TEXT);
  return {
    doc,
    text,
    edit: (change: () => void) => {
      const before = Y.encodeStateVector(doc);
      doc.transact(change);
      return Y.encodeStateAsUpdate(doc, before);
    },
  };
};

describe('SharedDoc', () => {
  it('comes back with its unsaved text and its generation', () => {
    const first = load('one\n');
    const client = clientOf(first);
    first.apply(client.edit(() => client.text.insert(4, 'two\n')));
    const again = load('one\n');
    expect(again.generation).toBe(first.generation);
    expect(again.text).toBe('one\ntwo\n');
    expect(again.dirty).toBe(true);
    rmSync(root, { recursive: true });
    const wiped = load('one\n');
    expect(wiped.generation).not.toBe(first.generation);
    expect(wiped.dirty).toBe(false);
  });

  it('keeps unsaved edits inside text that others deleted, and a disk change next to them', () => {
    const shared = load('a\nb\nc\nd\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.delete(2, 4)));
    shared.apply(client.edit(() => client.text.insert(2, 'typed\n')));
    expect(shared.text).toBe('a\ntyped\nd\n');
    shared.merge(disk('a\nb\nfrom disk\nc\nd\n'));
    expect(shared.text).toContain('typed\n');
    expect(shared.text).toContain('from disk\n');
    expect(shared.text.startsWith('a\n')).toBe(true);
    expect(shared.text.endsWith('d\n')).toBe(true);
    /** The base follows the disk: a second change merges against the first, after a restart too. */
    const again = load('a\nb\nfrom disk 2\nc\nd\n');
    expect(again.text).toContain('from disk 2\n');
    expect(again.text).toContain('typed\n');
  });

  it('is clean, not doubled, when the disk gets the very shared text', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'b\n')));
    expect(shared.merge(disk('a\nb\n'))).toBeUndefined();
    expect(shared.text).toBe('a\nb\n');
    expect(shared.dirty).toBe(false);
  });

  it('keeps edits made while a save was being written unsaved', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'b\n')));
    const { text, saved } = shared.snapshot();
    shared.apply(client.edit(() => client.text.insert(4, 'c\n')));
    saved(sha1(text));
    expect(text).toBe('a\nb\n');
    expect(shared.dirty).toBe(true);
    expect(load('a\nb\n').text).toBe('a\nb\nc\n');
  });

  it('refuses what does not decode or builds on unknown edits, and stays as it was', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    expect(() => shared.apply(new Uint8Array([9, 9, 9, 9]))).toThrow('Not a Yjs update');
    const whole = client.edit(() => client.text.insert(0, 'x'));
    expect(() => shared.apply(whole.subarray(0, -1))).toThrow('Not a Yjs update');
    const next = client.edit(() => client.text.insert(1, 'y'));
    expect(() => shared.apply(next)).toThrow('does not have');
    expect(() => shared.diff(new Uint8Array([200]))).toThrow('Not a Yjs update');
    expect(shared.text).toBe('a\n');
    expect(load('a\n').text).toBe('a\n');
    shared.apply(whole);
    shared.apply(next);
    expect(shared.text).toBe('xya\n');
  });

  it('caps the stored doc, and gives room back when its edits compact', () => {
    const shared = load('');
    const client = clientOf(shared);
    const part = 'x'.repeat(MAX_DOC_BYTES / 4);
    /** Typed then deleted: nothing is left of it once compacted. */
    for (let i = 0; i < 6; i++) {
      shared.apply(client.edit(() => client.text.insert(0, part)));
      shared.apply(client.edit(() => client.text.delete(0, part.length)));
    }
    for (let i = 0; i < 3; i++) shared.apply(client.edit(() => client.text.insert(0, part)));
    const over = client.edit(() => client.text.insert(0, part));
    expect(() => shared.apply(over)).toThrow('too large');
    expect(shared.text).toHaveLength(part.length * 3);
    const file = join(root, 'docs', readdirSync(join(root, 'docs'))[0]!);
    expect(statSync(file).size).toBeLessThanOrEqual(MAX_DOC_BYTES + 1024);
  });

  it('survives a file cut by a crash, and an update it could not store', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'b\n')));
    const cut = new Uint8Array([50, 0, 0, 0, 1, 2]);
    appendFileSync(join(root, 'docs/f-a.ts'), cut);
    const again = load('a\n');
    expect(again.text).toBe('a\nb\n');
    again.apply(client.edit(() => client.text.insert(4, 'c\n')));
    expect(load('a\n').text).toBe('a\nb\nc\n');

    const append = vi.spyOn(store, 'append').mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    expect(() => again.apply(client.edit(() => client.text.insert(6, 'd\n')))).toThrow('ENOSPC');
    append.mockRestore();
    again.apply(client.edit(() => client.text.insert(8, 'e\n')));
    expect(load('a\n').text).toBe('a\nb\nc\nd\ne\n');
  });
});

describe('DocStore', () => {
  it('tells a doc that cannot be read from a disk that fails', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'unsaved\n')));
    const write = vi.spyOn(store, 'write').mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    let failure: unknown;
    try {
      load('a\nb\n');
    } catch (error) {
      failure = error;
    }
    write.mockRestore();
    expect(failure).toMatchObject({ message: 'ENOSPC' });
    expect(failure).not.toBeInstanceOf(UnreadableDocError);
    expect(load('a\nb\n').text).toContain('unsaved');

    const file = join(root, 'docs/f-a.ts');
    for (const broken of ['', 'not a doc', readFileSync(file).subarray(0, 90)]) {
      writeFileSync(file, broken);
      expect(() => load('a\n')).toThrow(UnreadableDocError);
    }
    store.setAside('a.ts');
    expect(store.list('')).toEqual([]);
    expect(readdirSync(join(root, 'docs'))).toEqual(['b-a.ts']);
  });

  it('moves the docs of a folder, and lists them', () => {
    for (const path of ['src/a.ts', 'src/deep/b.ts', 'src.ts', 'src/d-c/f-d.ts']) load('x', path);
    expect(store.list('src').sort()).toEqual(['src/a.ts', 'src/d-c/f-d.ts', 'src/deep/b.ts']);
    store.move({ place: 'docs', path: 'src' }, { place: 'trash', path: '1-ab-src' });
    expect(store.list('')).toEqual(['src.ts']);
    store.move({ place: 'trash', path: '1-ab-src' }, { place: 'docs', path: 'lib/src' });
    expect(store.list('lib').sort()).toEqual([
      'lib/src/a.ts',
      'lib/src/d-c/f-d.ts',
      'lib/src/deep/b.ts',
    ]);
  });

  it('purges with the trash, and forgets unsaved texts after a while', () => {
    load('x', 'kept.ts');
    load('x', 'gone.ts');
    store.move({ place: 'docs', path: 'kept.ts' }, { place: 'trash', path: '1-kept.ts' });
    store.move({ place: 'docs', path: 'gone.ts' }, { place: 'trash', path: '1-gone.ts' });
    store.keepUnsaved('old.ts', 'old', 1000);
    store.keepUnsaved('new.ts', 'new', 5000);
    store.purge((name) => name === '1-kept.ts', 2000, 6000);
    expect(store.list('', 'trash')).toEqual(['1-kept.ts']);
    expect(store.unsaved().map(({ path }) => path)).toEqual(['new.ts']);
    expect(store.readUnsaved('../../etc/passwd')).toBeUndefined();
  });
});
