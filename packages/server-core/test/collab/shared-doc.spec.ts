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
import { RpcError } from '@nanoforge-dev/editor-rpc';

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

/** The doc of `a.ts` as stored, base and updates. */
const docOfStore = () => {
  const doc = new Y.Doc();
  const { base, updates } = store.read('a.ts')!;
  for (const update of [base, ...updates]) Y.applyUpdate(doc, update);
  return doc;
};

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

const varUint = (value: number): number[] =>
  value < 128 ? [value] : [(value % 128) + 128, ...varUint(Math.floor(value / 128))];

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
    const { text, saved } = shared.save();
    shared.apply(client.edit(() => client.text.insert(4, 'c\n')));
    /** The server stops right after it wrote the file: its own text is not a change on disk. */
    expect(load('a\nb\n').text).toBe('a\nb\nc\n');
    expect(load('a\nb\n').dirty).toBe(true);
    saved();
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
    /** A part that fits and a part that does not: neither is kept. */
    const other = clientOf(shared);
    const fits = other.edit(() => other.text.insert(0, 'z'));
    expect(() => shared.apply(Y.mergeUpdates([fits, next]))).toThrow('does not have');
    expect(() => shared.diff(new Uint8Array([200]))).toThrow('Not a Yjs update');
    expect(shared.text).toBe('a\n');
    expect(load('a\n').text).toBe('a\n');
    shared.apply(whole);
    shared.apply(next);
    expect(shared.text).toBe('xya\n');
  });

  it('refuses anything but plain text, and the edits of a client that takes the server’s id', () => {
    const shared = load('a\n');
    const edits: ((client: ReturnType<typeof clientOf>) => void)[] = [
      ({ doc }) => doc.getText('hidden').insert(0, 'x'),
      ({ doc }) => doc.getMap('map').set('key', 'x'),
      ({ text }) => text.insertEmbed(1, { image: 'x' }),
      ({ text }) => text.insert(1, 'bold', { bold: true }),
      ({ text }) => text.insertEmbed(0, new Y.Map()),
      ({ doc, text }) => {
        doc.transact(() => {
          /** At one spot: each is placed among the others. */
          for (let i = 0; i < 5000; i++) text.insert(0, 'x');
        });
      },
    ];
    for (const edit of edits) {
      const client = clientOf(shared);
      expect(() => shared.apply(client.edit(() => edit(client)))).toThrow(RpcError);
    }
    const thief = clientOf(shared);
    thief.doc.clientID = (Reflect.get(shared, '_base') as Y.Doc).clientID;
    const stolen = thief.edit(() => thief.text.insert(0, 'x'));
    expect(() => shared.apply(stolen)).toThrow('is the server’s');
    expect(shared.broken).toBe(false);
    expect(shared.text).toBe('a\n');
    expect(Y.encodeStateAsUpdate(docOfStore()).length).toBeLessThan(60);
  });

  it('refuses an edit that names its own future as its place', () => {
    const shared = load('a\n');
    /** One client, clock 0: "x" whose left neighbour is the clock 5 of that same client. */
    const update = new Uint8Array([1, 1, 7, 0, 0x84, 7, 5, 1, 120, 0]);
    expect(() => shared.apply(update)).toThrow('does not have');
    expect(shared.broken).toBe(false);
  });

  it.each([
    /** Clients 7 and 8: each item has the other one as its left neighbour. */
    ['a cycle', [2, 1, 7, 0, 0x84, 8, 0, 1, 120, 1, 8, 0, 0x84, 7, 0, 1, 121, 0]],
    /** Client 7 twice in a row: Yjs reads the second block only, which starts at clock 1. */
    [
      'a client twice',
      [2, 1, 7, 0, 4, 1, 4, 116, 101, 120, 116, 1, 120, 1, 7, 1, 0x84, 7, 0, 1, 121, 0],
    ],
    /** Client 7, then its empty block: Yjs reads none, and client 8 builds on it. */
    [
      'an empty block',
      [3, 1, 7, 0, 4, 1, 4, 116, 101, 120, 116, 1, 120, 0, 7, 0, 1, 8, 0, 0x84, 7, 0, 1, 121, 0],
    ],
  ])('goes back to the stored doc when Yjs takes a part of an update: %s', (_name, bytes) => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'unsaved\n')));
    expect(() => shared.apply(new Uint8Array(bytes))).toThrow(RpcError);
    expect(shared.broken).toBe(false);
    expect(shared.text).toBe('a\nunsaved\n');
    shared.apply(client.edit(() => client.text.insert(0, 'next\n')));
    expect(load('a\n').text).toBe('next\na\nunsaved\n');
  });

  it.each([
    ['inserts nothing', [1, 1, 7, 0, 4, 1, 4, 116, 101, 120, 116, 0, 0]],
    ['deletes nothing', [0, 1, 7, 1, 0, 0]],
    /** A deleted text of 2^53 - 1 characters. */
    [
      'counts past what numbers hold',
      [1, 1, 7, 0, 1, 1, 4, 116, 101, 120, 116, ...Array<number>(7).fill(255), 15, 0],
    ],
  ])('refuses an update that %s, which Yjs could not read back', (_name, bytes) => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'unsaved\n')));
    expect(() => shared.apply(new Uint8Array(bytes))).toThrow('Not a Yjs update');
    expect(() => shared.apply(new Uint8Array([1, 1, 7, 0, 0, 3, 0]))).toThrow('plain text only');
    expect(shared.broken).toBe(false);
    const again = load('a\n');
    expect(again.text).toBe('a\nunsaved\n');
    expect(again.generation).toBe(shared.generation);
    expect(clientOf(again).text.toString()).toBe('a\nunsaved\n');
  });

  it('opens with the text of the file when its own edits come back in another order', () => {
    const shared = load('ab');
    const [server] = Y.decodeStateVector(shared.vector).keys();
    /** An "x" right after and right before the "b": each copy of the doc puts it elsewhere. */
    const id = [...varUint(server!), 1];
    shared.apply(new Uint8Array([1, 1, 7, 0, 0xc4, ...id, ...id, 1, 120, 0]));
    const { text, saved } = shared.save();
    saved();
    const again = load(text);
    expect(again.text).toBe(text);
    expect(again.dirty).toBe(false);
    expect(load(text).text).toBe(text);
  });

  it('takes an edit of every line of a long file at once, and its undo', () => {
    const lines = 20_000;
    const shared = load('line\n'.repeat(lines));
    const client = clientOf(shared);
    const undo = new Y.UndoManager(client.text);
    const indent = client.edit(() => {
      for (let i = lines - 1; i >= 0; i--) client.text.insert(i * 5, '  ');
    });
    shared.apply(indent);
    expect(shared.text).toBe('  line\n'.repeat(lines));
    shared.apply(client.edit(() => void undo.undo()));
    expect(shared.text).toBe('line\n'.repeat(lines));
  });

  it('saves the file when the store fails, and stores it with the next change', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'saved\n')));
    const write = vi.spyOn(store, 'write').mockImplementation(() => {
      throw new Error('ENOSPC');
    });
    const { text, saved } = shared.save();
    expect(text).toBe('a\nsaved\n');
    expect(saved).toThrow('ENOSPC');
    write.mockRestore();
    shared.apply(client.edit(() => client.text.insert(8, 'typed\n')));
    /** The file changes while nobody has it open: the saved text is not there twice. */
    expect(load('a\nsaved\npulled\n').text.match(/saved/g)).toHaveLength(1);
  });

  it.each([
    ['was written', 'a\nsaved\npulled\n', 1],
    ['was not written', 'a\npulled\n', 1],
  ])('finds a save cut by a stop that %s, though the file changed since', (_name, text, count) => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'saved\n')));
    shared.save();
    shared.apply(client.edit(() => client.text.insert(8, 'typed\n')));
    const again = load(text);
    expect(again.text.match(/saved/g)).toHaveLength(count);
    expect(again.text).toContain('typed');
    expect(again.text).toContain('pulled');
  });

  it.each([
    ['comes meanwhile', 'saved\na\npulled\n', 'saved\na\npulled\n'],
    ['is exactly the saved one', 'saved\na\n', 'saved\na\n'],
  ])('forgets a save that failed, when a text like it %s', (_name, text, opened) => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(0, 'saved\n')));
    shared.save().failed();
    expect(store.read('a.ts')!.saving).toBeUndefined();
    shared.apply(client.edit(() => client.text.delete(0, 6)));
    /** What was saved, then undone, comes from somewhere else: it is a change on disk. */
    expect(load(text).text).toBe(opened);
    expect(load(text).dirty).toBe(false);
  });

  it('forgets a save cut by a stop once the file is seen without it', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(0, 'saved\n')));
    shared.save();
    expect(load('a\n').text).toBe('saved\na\n');
    expect(store.read('a.ts')!.saving).toBeUndefined();
  });

  it('keeps aside the text of a cut save when it only guesses that the file got it', () => {
    const body = "call('a');\n".repeat(8);
    const shared = load(body.replaceAll("'", '"'));
    const client = clientOf(shared);
    shared.apply(
      client.edit(() => {
        client.text.delete(0, client.text.length);
        client.text.insert(0, `${body}typed\n`);
      }),
    );
    shared.save();
    expect(store.unsaved()).toEqual([]);
    expect(load(body).text).toBe(body);
    const [kept, ...others] = store.unsaved();
    expect(others).toEqual([]);
    expect(store.readUnsaved(kept!.id)).toEqual({ path: 'a.ts', text: `${body}typed\n` });
    load(body);
    expect(store.unsaved()).toHaveLength(1);
  });

  it('keeps that text once, however often the doc fails to open', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'saved\nlines\n')));
    shared.save();
    const write = vi.spyOn(store, 'write').mockImplementation(() => {
      throw new Error('ENOSPC');
    });
    const pulled = 'a\nsaved\nlines\nz\n';
    for (let i = 0; i < 3; i++) expect(() => load(pulled)).toThrow('ENOSPC');
    write.mockRestore();
    expect(load(pulled).text).toBe(pulled);
    expect(store.unsaved()).toHaveLength(1);
  });

  it('keeps the mark of a save when the doc compacts meanwhile', () => {
    const shared = load('');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(0, 'saved\n')));
    const { text } = shared.save();
    const part = 'x'.repeat(MAX_DOC_BYTES / 2);
    for (let i = 0; i < 3; i++) {
      shared.apply(client.edit(() => client.text.insert(0, part)));
      shared.apply(client.edit(() => client.text.delete(0, part.length)));
    }
    shared.apply(client.edit(() => client.text.insert(6, 'typed\n')));
    expect(load(text).text).toBe('saved\ntyped\n');
  });

  it('lets a client that deletes its refused text come back to a full doc', () => {
    const shared = load('');
    const client = clientOf(shared);
    const size = () => Reflect.get(shared, '_size') as number;
    shared.apply(client.edit(() => client.text.insert(0, 'x'.repeat(MAX_DOC_BYTES - size() - 60))));
    const before = Y.encodeStateVector(client.doc);
    client.text.insert(0, 'y'.repeat(100));
    const all = () => Y.encodeStateAsUpdate(client.doc, before);
    expect(() => shared.apply(all())).toThrow('too large');
    client.text.delete(0, 1100);
    shared.apply(all());
    expect(shared.text).toBe(client.text.toString());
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
    /** A full doc can still shrink. */
    const fill = clientOf(shared);
    const size = () => Reflect.get(shared, '_size') as number;
    const left = MAX_DOC_BYTES - size() - 64;
    shared.apply(fill.edit(() => fill.text.insert(0, 'y'.repeat(left))));
    const full = fill.edit(() => fill.text.insert(0, 'z'.repeat(64)));
    expect(() => shared.apply(full)).toThrow('too large');
    const again = clientOf(shared);
    const scattered = again.edit(() => {
      for (let i = 0; i < 100; i++) again.text.delete(i, 1);
    });
    /** Longer than the room left: it goes past the cap, then gives room back. */
    expect(scattered.length).toBeGreaterThan(MAX_DOC_BYTES - size());
    shared.apply(scattered);
    shared.apply(again.edit(() => again.text.delete(0, left - 100)));
    shared.apply(again.edit(() => again.text.insert(0, part.slice(0, 1000))));
    expect(shared.text).toHaveLength(part.length * 3 + 1000);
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
    const lost = client.edit(() => client.text.insert(6, 'd\n'));
    expect(() => again.apply(lost)).toThrow('ENOSPC');
    append.mockRestore();
    expect(again.broken).toBe(true);
    const reloaded = load('a\n');
    expect(reloaded.text).toBe('a\nb\nc\n');
    reloaded.apply(lost);
    expect(load('a\n').text).toBe('a\nb\nc\nd\n');
  });
});

describe('DocStore', () => {
  it('tells a doc that cannot be read from a disk that fails', () => {
    const shared = load('a\n');
    const client = clientOf(shared);
    shared.apply(client.edit(() => client.text.insert(2, 'unsaved\n')));
    expect(statSync(join(root, 'docs')).mode & 0o077).toBe(0);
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
