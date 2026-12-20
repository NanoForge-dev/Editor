import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { Disposable, Logger } from '@nanoforge-dev/editor-kernel';
import type {
  CollabDocumentEvent,
  CollabDocumentMessage,
  FileChange,
  FileEntry,
  UnsavedText,
} from '@nanoforge-dev/editor-protocol';
import { RpcError, type StreamSink } from '@nanoforge-dev/editor-rpc';

import { TRASH_DIR, TRASH_TTL_MS } from '../fs/fs-service';
import type { OpenProject } from '../project/project-registry';
import type { Session } from '../session/session-store';
import { authorOf } from './author';
import { type DocStore, UnreadableDocError } from './doc-store';
import { PresenceChannel } from './presence-channel';
import { type DiskText, MAX_DOC_BYTES, SharedDoc } from './shared-doc';

export type DocumentSink = StreamSink<CollabDocumentEvent, CollabDocumentMessage>;

/** A file missing on disk is looked at again after this long: a tool may be replacing it. */
const MISSING_MS = 500;
/** Times a save merges a change it finds on disk and tries again. */
const SAVE_ATTEMPTS = 3;

interface DocumentMember {
  readonly session: Session;
  readonly sink: DocumentSink;
}

/** A shared doc in use, and who uses it. */
interface DocumentChannel {
  readonly doc: SharedDoc;
  readonly members: Set<DocumentMember>;
  /** Saves asked for and not done: the doc stays until then, even when its last member left. */
  saving: number;
}

const isUnder = (path: string, folder: string) =>
  folder === '' || path === folder || path.startsWith(`${folder}/`);

const trashName = (trashPath: string) => trashPath.slice(TRASH_DIR.length + 1);

/**
 * The channels of one open project. What touches the files (loading, saving, a change on disk,
 * a rename, a delete) runs one at a time through `_run`; edits apply at once.
 */
export class CollabProject implements Disposable {
  readonly presence = new PresenceChannel();
  private readonly _channels = new Map<string, DocumentChannel>();
  private readonly _watching: Disposable;
  private readonly _timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    readonly project: OpenProject,
    private readonly _store: DocStore,
    private readonly _run: <T>(task: () => Promise<T>) => Promise<T>,
    private readonly _logger: Logger,
  ) {
    this._watching = project.watcher.onDidChange((changes) => this._onDiskChanges(changes));
    this._stored(() =>
      _store.purge((name) => existsSync(join(project.root, TRASH_DIR, name)), TRASH_TTL_MS),
    );
  }

  /**
   * Joins the doc of a file and sends `welcome`. `check` runs once the doc is there: the session
   * may have lost the project meanwhile. Returns how it leaves.
   */
  join(session: Session, path: string, sink: DocumentSink, check: () => void): Promise<() => void> {
    return this._run(async () => {
      const channel = this._channels.get(path) ?? (await this._load(path));
      check();
      this._channels.set(path, channel);
      const member: DocumentMember = { session, sink };
      const { doc, members } = channel;
      members.add(member);
      sink.onMessage((message) => this._receive(channel, member, message));
      sink.emit({
        type: 'welcome',
        generation: doc.generation,
        vector: doc.vector,
        hash: doc.hash,
        dirty: doc.dirty,
      });
      return () => {
        members.delete(member);
        this._release(channel);
      };
    });
  }

  /** Renames an entry of the project: its docs, and those under it, go along. */
  rename(session: Session, from: string, to: string, overwrite: boolean): Promise<FileEntry> {
    const author = authorOf(session);
    return this._run(async () => {
      const entry = await this.project.fs.rename(from, to, overwrite);
      if (from === to) return entry;
      this._stored(() =>
        this._store.move({ place: 'docs', path: from }, { place: 'docs', path: to }, () =>
          this._stored(() => this._keepUnsaved(to)),
        ),
      );
      this._close(to, () => ({ type: 'deleted', author }));
      this._close(from, (path) => ({ type: 'moved', path: to + path.slice(from.length), author }));
      return entry;
    });
  }

  /** Deletes an entry of the project. Its docs stay with the trash entry, unsaved text included. */
  delete(session: Session, path: string): Promise<{ trashPath: string }> {
    const author = authorOf(session);
    return this._run(async () => {
      const deleted = await this.project.fs.delete(path);
      this._stored(() =>
        this._store.move(
          { place: 'docs', path },
          { place: 'trash', path: trashName(deleted.trashPath) },
        ),
      );
      this._close(path, () => ({ type: 'deleted', author }));
      return deleted;
    });
  }

  /** Brings an entry back from the trash, with its docs. */
  restore(trashPath: string, to: string): Promise<FileEntry> {
    return this._run(async () => {
      const entry = await this.project.fs.restore(trashPath, to);
      this._stored(() =>
        this._store.move(
          { place: 'trash', path: trashName(trashPath) },
          { place: 'docs', path: to },
          () => this._stored(() => this._keepUnsaved(to)),
        ),
      );
      this._close(to, () => ({ type: 'deleted', author: null }));
      return entry;
    });
  }

  /** The unsaved texts of files gone from the disk, those gone while nobody had them open too. */
  unsavedTexts(): Promise<UnsavedText[]> {
    return this._run(async () => {
      for (const path of this._store.list(''))
        if (!this._channels.has(path) && !(await this.project.fs.stat(path))) this._drop(path);
      return this._store.unsaved();
    });
  }

  recoverText(id: string): Promise<FileEntry> {
    return this._run(async () => {
      const kept = this._store.readUnsaved(id);
      if (!kept) throw new RpcError('NOT_FOUND', 'This text is no longer kept');
      const entry = await this.project.fs.write(kept.path, kept.text, { expectedHash: null });
      this._store.removeUnsaved(id);
      return entry;
    });
  }

  /** Ends every subscription of a session that may no longer see the project. */
  leave(session: Session): void {
    const error = new RpcError('FORBIDDEN', 'Your access to this project ended');
    for (const { members } of [...this._channels.values()])
      for (const member of [...members]) if (member.session === session) member.sink.error(error);
    this.presence.end(error, session);
  }

  /** The project closed: everyone leaves. The docs are stored, and come back when it opens. */
  dispose(): void {
    this._watching.dispose();
    for (const timer of this._timers) clearTimeout(timer);
    const error = new RpcError('UNAVAILABLE', `${this.project.name} was closed: open it again`);
    for (const { members } of [...this._channels.values()])
      for (const member of [...members]) member.sink.error(error);
    this._channels.clear();
    this.presence.end(error);
  }

  private _receive(
    channel: DocumentChannel,
    member: DocumentMember,
    message: CollabDocumentMessage,
  ): void {
    const { doc } = channel;
    if (message.generation !== doc.generation)
      throw new RpcError('CONFLICT', 'This is another generation of the shared doc', {
        generation: doc.generation,
      });
    switch (message.type) {
      case 'sync':
        member.sink.emit({ type: 'sync', update: doc.diff(message.vector) });
        return;
      case 'update': {
        const author = authorOf(member.session);
        const update = doc.apply(message.update);
        if (update) this._emit(channel, { type: 'update', update, author }, member);
        return;
      }
      case 'save':
        void this._save(channel, member, message.request);
    }
  }

  private _emit(channel: DocumentChannel, event: CollabDocumentEvent, except?: DocumentMember) {
    for (const member of channel.members) if (member !== except) member.sink.emit(event);
  }

  private async _save(
    channel: DocumentChannel,
    member: DocumentMember,
    request: number,
  ): Promise<void> {
    const author = authorOf(member.session);
    channel.saving++;
    try {
      await this._run(() => this._write(channel));
      for (const each of channel.members)
        each.sink.emit({
          type: 'saved',
          hash: channel.doc.hash,
          author,
          request: each === member ? request : null,
        });
    } catch (error) {
      if (!RpcError.is(error)) this._logger.error(`Could not save ${channel.doc.path}`, error);
      const { code, message } = RpcError.is(error)
        ? error
        : { code: 'INTERNAL', message: 'The file could not be saved' };
      member.sink.emit({ type: 'save-failed', request, code, message });
    } finally {
      channel.saving--;
      this._release(channel);
    }
  }

  /** Lets go of a doc nobody uses: it is stored, and loads again for the next one. */
  private _release(channel: DocumentChannel): void {
    const { path } = channel.doc;
    if (channel.members.size || channel.saving || this._channels.get(path) !== channel) return;
    this._channels.delete(path);
  }

  /** Writes the shared text over the disk version it knows; merges another one first. */
  private async _write(channel: DocumentChannel): Promise<void> {
    const { doc } = channel;
    for (let attempt = 1; ; attempt++) {
      if (this._channels.get(doc.path) !== channel)
        throw new RpcError('NOT_FOUND', `${doc.path} is no longer shared here`);
      if (!doc.dirty) return;
      const { text, saved } = doc.snapshot();
      try {
        const { hash } = await this.project.fs.write(doc.path, text, {
          expectedHash: doc.hash,
          createParents: false,
        });
        saved(hash);
        return;
      } catch (error) {
        if (!RpcError.is(error, 'CONFLICT') || attempt === SAVE_ATTEMPTS) throw error;
        if (!(await this._mergeDisk(channel)))
          throw new RpcError('NOT_FOUND', `${doc.path} was deleted on disk`);
      }
    }
  }

  private _onDiskChanges(changes: readonly FileChange[]): void {
    for (const channel of this._channels.values())
      if (changes.some((change) => isUnder(channel.doc.path, change.path)))
        this._checkDisk(channel);
  }

  /** Looks at what the file really holds: an event of the server's own write changes nothing. */
  private _checkDisk(channel: DocumentChannel, missing = false): void {
    const { path } = channel.doc;
    this._run(async () => {
      if (this._channels.get(path) !== channel || (await this._mergeDisk(channel))) return;
      if (missing) {
        this._drop(path);
        this._close(path, () => ({ type: 'deleted', author: null }));
        return;
      }
      const timer = setTimeout(() => {
        this._timers.delete(timer);
        this._checkDisk(channel, true);
      }, MISSING_MS);
      this._timers.add(timer);
    }).catch((error: unknown) => {
      if (!RpcError.is(error)) this._logger.error(`Could not read ${path} again`, error);
      const reason = RpcError.is(error) ? error : new RpcError('INTERNAL', `Cannot read ${path}`);
      for (const member of [...channel.members]) member.sink.error(reason);
    });
  }

  /** Merges the file's text into its doc when it changed. False when there is no file. */
  private async _mergeDisk(channel: DocumentChannel): Promise<boolean> {
    const { doc } = channel;
    const disk = await this._read(doc.path, doc.hash);
    if (!disk) return disk === null;
    const update = doc.merge(disk);
    if (update) {
      this._emit(channel, { type: 'update', update, author: null });
      this._emit(channel, { type: 'merged', hash: disk.hash });
    } else this._emit(channel, { type: 'saved', hash: disk.hash, author: null, request: null });
    return true;
  }

  /** The text of a file: null when its hash is still `known`, undefined when there is no file. */
  private async _read(path: string, known?: string): Promise<DiskText | null | undefined> {
    let file;
    try {
      file = await this.project.fs.read(path);
    } catch (error) {
      if (RpcError.is(error, 'NOT_FOUND')) return undefined;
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

  private async _load(path: string): Promise<DocumentChannel> {
    await this.project.fs.assertWritable(path);
    const disk = await this._read(path);
    if (!disk) {
      this._drop(path);
      throw new RpcError('NOT_FOUND', `No such file or directory: ${path}`);
    }
    return { doc: this._loadDoc(path, disk), members: new Set(), saving: 0 };
  }

  private _loadDoc(path: string, disk: DiskText): SharedDoc {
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

  /** Ends the channels at a path and under it, with a last event. */
  private _close(path: string, event: (path: string) => CollabDocumentEvent): void {
    for (const channel of [...this._channels.values()]) {
      if (!isUnder(channel.doc.path, path)) continue;
      this._channels.delete(channel.doc.path);
      this._emit(channel, event(channel.doc.path));
      for (const member of [...channel.members]) member.sink.end();
    }
  }

  /** Forgets the docs of files that are gone, keeping their unsaved text. */
  private _drop(path: string): void {
    this._keepUnsaved(path);
    this._store.remove(path);
  }

  private _keepUnsaved(path: string): void {
    for (const each of this._store.list(path)) {
      try {
        const stored = this._store.read(each);
        const text = stored && SharedDoc.unsavedText(each, stored);
        if (text !== undefined) this._store.keepUnsaved(each, text);
      } catch (error) {
        if (!(error instanceof UnreadableDocError)) throw error;
        this._logger.error(`The unsaved text of ${each} was lost`, error);
      }
    }
  }

  /** The files already changed: a failure to follow in the store must not fail the change. */
  private _stored(follow: () => void): void {
    try {
      follow();
    } catch (error) {
      this._logger.error(`The shared docs of ${this.project.name} could not follow`, error);
    }
  }
}
