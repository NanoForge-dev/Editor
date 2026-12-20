import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { UnsavedText } from '@nanoforge-dev/editor-protocol';

/** What is stored of a shared doc: Yjs updates, plus what its file held at the last sync. */
export interface StoredDoc {
  readonly generation: string;
  /** sha1 of the file when the server last read or wrote it: `base` is the doc at that moment. */
  readonly hash: string;
  readonly base: Uint8Array;
  readonly updates: readonly Uint8Array[];
}

/** Where a stored doc is: at a file's path, or with an entry of the project's trash. */
export type DocPlace = 'docs' | 'trash';

/** The state of a doc is there but means nothing: it is lost. A disk that fails is another error. */
export class UnreadableDocError extends Error {
  constructor(path: string, cause?: unknown) {
    super(`The stored doc of ${path} is not readable`, { cause });
    this.name = 'UnreadableDocError';
  }
}

const UNSAVED_ID = /^(\d+)-[0-9a-f]{8}$/;

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

const record = (bytes: Uint8Array): Uint8Array => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
};

/** The records of a file, and whether it ends on a whole one (not cut by a crash). */
const records = (file: Buffer): { list: Uint8Array[]; whole: boolean } => {
  const list: Uint8Array[] = [];
  let offset = 0;
  while (offset + 4 <= file.length) {
    const end = offset + 4 + file.readUInt32LE(offset);
    if (end > file.length) break;
    list.push(file.subarray(offset + 4, end));
    offset = end;
  }
  return { list, whole: offset === file.length };
};

const names = (folder: string): string[] => {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
};

/**
 * The shared docs of one project on disk (`DATA_DIR/collab/<project>`). A doc is one file that
 * grows by an update per edit and is rewritten when its base changes. The folders follow the
 * project's (`d-<folder>/f-<file>`), so a folder's docs move with one rename.
 *
 * Synchronous: an update relayed to others is stored first, and the server exits right after
 * `dispose`.
 */
export class DocStore {
  constructor(private readonly _root: string) {}

  /** The stored doc of a file; `whole: false` when its end was cut and must be written again. */
  read(path: string, place: DocPlace = 'docs'): (StoredDoc & { whole: boolean }) | undefined {
    let file: Buffer;
    try {
      file = readFileSync(this._node(place, path, 'f-'));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const { list, whole } = records(file);
    const [header, base, ...updates] = list;
    if (!header || !base) throw new UnreadableDocError(path);
    try {
      const { generation, hash } = JSON.parse(new TextDecoder().decode(header)) as StoredDoc;
      return { generation, hash, base, updates, whole };
    } catch (error) {
      throw new UnreadableDocError(path, error);
    }
  }

  /** Replaces what is stored (temp file, then rename). Returns its size. */
  write(path: string, { generation, hash, base, updates }: StoredDoc): number {
    const file = this._node('docs', path, 'f-');
    const temp = this._node('docs', path, 't-');
    const header = new TextEncoder().encode(JSON.stringify({ generation, hash }));
    const content = Buffer.concat([header, base, ...updates].map(record));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, content);
    renameSync(temp, file);
    return content.length;
  }

  /** Moves a doc that can't be read out of the way (`b-<file>`), for someone to look at. */
  setAside(path: string): void {
    renameSync(this._node('docs', path, 'f-'), this._node('docs', path, 'b-'));
  }

  /** Adds one update. Returns how much the file grew. */
  append(path: string, update: Uint8Array): number {
    const content = record(update);
    appendFileSync(this._node('docs', path, 'f-'), content);
    return content.length;
  }

  /** Paths of the docs stored at a path or under it. */
  list(path: string, place: DocPlace = 'docs'): string[] {
    const found = existsSync(this._node(place, path, 'f-')) ? [path] : [];
    const walk = (folder: string, rel: string) => {
      for (const name of names(folder)) {
        const child = rel ? `${rel}/${name.slice(2)}` : name.slice(2);
        if (name.startsWith('f-')) found.push(child);
        else if (name.startsWith('d-')) walk(join(folder, name), child);
      }
    };
    walk(path ? this._node(place, path, 'd-') : join(this._root, place), path);
    return found;
  }

  /** Moves what is stored at a path and under it, replacing what is at the other end. */
  move(
    from: { place: DocPlace; path: string },
    to: { place: DocPlace; path: string },
    /** Called once the docs left `from`, before they replace those of `to`. */
    onReplace?: () => void,
  ): void {
    const moving = `moving-${randomBytes(4).toString('hex')}`;
    const kinds = (['f-', 'd-'] as const).filter((kind) =>
      existsSync(this._node(from.place, from.path, kind)),
    );
    for (const kind of kinds)
      renameSync(this._node(from.place, from.path, kind), join(this._root, `${moving}-${kind}`));
    onReplace?.();
    this.remove(to.path, to.place);
    for (const kind of kinds) {
      const target = this._node(to.place, to.path, kind);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(join(this._root, `${moving}-${kind}`), target);
    }
  }

  remove(path: string, place: DocPlace = 'docs'): void {
    for (const kind of ['f-', 'd-'] as const)
      rmSync(this._node(place, path, kind), { recursive: true, force: true });
  }

  /** Removes the docs kept with trash entries that are gone, and the unsaved texts past `ttl`. */
  purge(inTrash: (name: string) => boolean, ttl: number, now = Date.now()): void {
    for (const name of names(join(this._root, 'trash')))
      if (!inTrash(name.slice(2))) this.remove(name.slice(2), 'trash');
    for (const { id, deletedAt } of this.unsaved())
      if (now - deletedAt > ttl) this.removeUnsaved(id);
  }

  /** Keeps the unsaved text of a file that is gone from the disk. */
  keepUnsaved(path: string, text: string, now = Date.now()): void {
    mkdirSync(join(this._root, 'unsaved'), { recursive: true });
    const id = `${now}-${randomBytes(4).toString('hex')}`;
    writeFileSync(this._unsaved(id), JSON.stringify({ path, text }));
  }

  /** The kept texts, the latest first. */
  unsaved(): UnsavedText[] {
    return names(join(this._root, 'unsaved'))
      .map((name) => name.replace(/\.json$/, ''))
      .flatMap((id) => {
        const deletedAt = Number(UNSAVED_ID.exec(id)?.[1]);
        const kept = this.readUnsaved(id);
        return kept ? [{ id, path: kept.path, deletedAt }] : [];
      })
      .sort((a, b) => b.deletedAt - a.deletedAt);
  }

  readUnsaved(id: string): { path: string; text: string } | undefined {
    if (!UNSAVED_ID.test(id)) return undefined;
    try {
      return JSON.parse(readFileSync(this._unsaved(id), 'utf8')) as { path: string; text: string };
    } catch {
      return undefined;
    }
  }

  removeUnsaved(id: string): void {
    if (UNSAVED_ID.test(id)) rmSync(this._unsaved(id), { force: true });
  }

  private _unsaved(id: string): string {
    return join(this._root, 'unsaved', `${id}.json`);
  }

  /**
   * The doc of a file (`f-`), its temp file (`t-`), an unreadable one (`b-`), or the folder holding
   * a folder's docs (`d-`).
   */
  private _node(place: DocPlace, path: string, kind: 'f-' | 't-' | 'b-' | 'd-'): string {
    const segments = path.split('/');
    const name = segments.pop()!;
    return join(this._root, place, ...segments.map((folder) => `d-${folder}`), `${kind}${name}`);
  }
}
