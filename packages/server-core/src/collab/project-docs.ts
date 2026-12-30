import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { Logger } from '@nanoforge-dev/editor-kernel';
import type { FileEntry, UnsavedText } from '@nanoforge-dev/editor-protocol';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import { type ProjectFileSystem, TRASH_DIR, TRASH_TTL_MS } from '../fs/fs-service';
import type { OpenProject } from '../project/project-registry';
import { type DocPlace, type DocStore, UnreadableDocError } from './doc-store';
import { type DiskText, MAX_DOC_BYTES, SharedDoc } from './shared-doc';

interface StoredAt {
  readonly place: DocPlace;
  readonly path: string;
}

/** No file there: nothing is, or a file took the place of one of its folders. */
const isGone = (error: unknown) =>
  RpcError.is(error, 'NOT_FOUND') || (error as NodeJS.ErrnoException).code === 'ENOTDIR';

/** The files of a project next to what is stored of their shared docs. */
export class ProjectDocs {
  constructor(
    private readonly _project: OpenProject,
    private readonly _store: DocStore,
    private readonly _logger: Logger,
  ) {
    this._try(() =>
      _store.purge((name) => existsSync(join(_project.root, TRASH_DIR, name)), TRASH_TTL_MS),
    );
  }

  /** The text of a file: null when its hash is still `known`, undefined when there is no file. */
  async read(path: string, known?: string): Promise<DiskText | null | undefined> {
    let file;
    try {
      file = await this._project.fs.read(path);
    } catch (error) {
      if (isGone(error)) return undefined;
      throw error;
    }
    if (file.hash === known) return null;
    /** Half of a stored doc, so there is room for edits. */
    if (file.content.length > MAX_DOC_BYTES / 2)
      throw new RpcError('PAYLOAD_TOO_LARGE', `${path} is too large to be shared`);
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.content);
      return { text, hash: file.hash };
    } catch {
      throw new RpcError('BAD_REQUEST', `${path} is not a text file`);
    }
  }

  /** The shared doc of a file the project may write. */
  async load(path: string): Promise<SharedDoc> {
    await this._project.fs.assertWritable(path);
    const disk = await this.read(path);
    if (!disk) {
      this.drop(path);
      throw new RpcError('NOT_FOUND', `No such file or directory: ${path}`);
    }
    try {
      return SharedDoc.load(this._store, path, disk);
    } catch (error) {
      if (!(error instanceof UnreadableDocError)) throw error;
      /** Lost state: a new generation, never a merge with what clients still have. */
      this._logger.error(`The stored doc of ${path} was lost, starting a new one`, error);
      this._store.setAside(path);
      return SharedDoc.load(this._store, path, disk);
    }
  }

  /**
   * Follows an entry that moved. The unsaved text it replaces is kept, and so is the one of docs
   * that can't follow.
   */
  move(from: StoredAt, to: StoredAt): void {
    this._try(() => {
      try {
        if (to.place === 'docs') this._keepUnsaved(to);
        this._store.move(from, to);
      } catch (error) {
        this._keepUnsaved(from, to.place === 'docs' ? to.path : from.path);
        this._store.remove(from.path, from.place);
        throw error;
      }
    });
  }

  /** Forgets the docs of files that are gone, keeping their unsaved text. */
  drop(path: string): void {
    this._keepUnsaved({ place: 'docs', path });
    this._store.remove(path);
  }

  /** The unsaved texts of files gone from the disk, looking for them among the docs not in `use`. */
  async unsavedTexts(inUse: (path: string) => boolean): Promise<UnsavedText[]> {
    for (const path of this._store.list('')) {
      if (inUse(path)) continue;
      try {
        if (!(await this._exists(path))) this.drop(path);
      } catch (error) {
        this._logger.error(`Could not look for ${path}`, error);
      }
    }
    return this._store.unsaved();
  }

  /** Paths of the stored docs whose text has changes their file does not have. */
  unsavedPaths(): Set<string> {
    const found = new Set<string>();
    for (const path of this._store.list('')) {
      try {
        const stored = this._store.read(path);
        if (stored && SharedDoc.unsavedText(path, stored) !== undefined) found.add(path);
      } catch (error) {
        this._logger.error(`Could not read the stored doc of ${path}`, error);
      }
    }
    return found;
  }

  /** Writes a kept text back, through the files of the one who asks. */
  async recoverText(id: string, files: ProjectFileSystem): Promise<FileEntry> {
    const kept = this._store.readUnsaved(id);
    if (!kept) throw new RpcError('NOT_FOUND', 'This text is no longer kept');
    const entry = await files.write(kept.path, kept.text, { expectedHash: null });
    this._store.removeUnsaved(id);
    return entry;
  }

  private async _exists(path: string): Promise<boolean> {
    try {
      return (await this._project.fs.stat(path))?.kind === 'file';
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  }

  /** Keeps the unsaved texts stored at a place, as those of the files at `path`. */
  private _keepUnsaved(from: StoredAt, path = from.path): void {
    for (const each of this._store.list(from.path, from.place)) {
      try {
        const stored = this._store.read(each, from.place);
        const text = stored && SharedDoc.unsavedText(each, stored);
        if (text !== undefined) this._store.keepUnsaved(path + each.slice(from.path.length), text);
      } catch (error) {
        if (!(error instanceof UnreadableDocError)) throw error;
        this._logger.error(`The unsaved text of ${each} was lost`, error);
      }
    }
  }

  /** The files already changed: a failure to follow in the store must not fail the change. */
  private _try(follow: () => void): void {
    try {
      follow();
    } catch (error) {
      this._logger.error(`The shared docs of ${this._project.name} could not follow`, error);
    }
  }
}
