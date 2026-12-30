import type { Disposable, Logger } from '@nanoforge-dev/editor-kernel';
import type {
  CollabAuthor,
  CollabDocumentEvent,
  CollabDocumentMessage,
  CollabFiles,
  FileChange,
  FileEntry,
  OpenElsewhere,
  UnsavedText,
} from '@nanoforge-dev/editor-protocol';
import { RpcError, type StreamSink } from '@nanoforge-dev/editor-rpc';

import { type ProjectFileSystem, TRASH_DIR } from '../fs/fs-service';
import type { OpenProject } from '../project/project-registry';
import type { Session } from '../session/session-store';
import { authorOf, sendTo } from './author';
import type { DocStore } from './doc-store';
import { PresenceChannel } from './presence-channel';
import { ProjectDocs } from './project-docs';
import type { SharedDoc } from './shared-doc';
import { SharedFiles } from './shared-files';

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

/**
 * The channels of one open project. What touches the files (loading, saving, a change on disk,
 * a rename, a delete) runs one at a time through `_run`; edits apply at once.
 */
export class CollabProject implements Disposable {
  readonly presence = new PresenceChannel();
  readonly files = new SharedFiles(() => this._files());
  private readonly _channels = new Map<string, DocumentChannel>();
  private readonly _docs: ProjectDocs;
  private readonly _watching: Disposable;
  private readonly _timers = new Set<ReturnType<typeof setTimeout>>();
  /** Stored docs with unsaved text, read when first asked for. Those in use are in `_channels`. */
  private _stored: Set<string> | undefined;

  constructor(
    readonly project: OpenProject,
    store: DocStore,
    private readonly _run: <T>(task: () => Promise<T>) => Promise<T>,
    private readonly _filesOf: (session: Session) => ProjectFileSystem,
    private readonly _logger: Logger,
  ) {
    this._watching = project.watcher.onDidChange((changes) => this._onDiskChanges(changes));
    this._docs = new ProjectDocs(project, store, _logger);
  }

  /**
   * Joins the doc of a file and sends `welcome`. `check` runs once the doc is there: the session
   * may have lost the project meanwhile. Returns how it leaves.
   */
  join(session: Session, path: string, sink: DocumentSink, check: () => void): Promise<() => void> {
    return this._run(async () => {
      /** Even when its doc is in use: the one who opened it may reach more files. */
      await this._filesOf(session).assertWritable(path);
      const channel = this._channels.get(path) ?? {
        doc: await this._docs.load(path),
        members: new Set<DocumentMember>(),
        saving: 0,
      };
      check();
      this._channels.set(path, channel);
      const member: DocumentMember = { session, sink };
      const { doc, members } = channel;
      members.add(member);
      this.files.changed();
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
        this.files.changed();
      };
    });
  }

  /** Renames an entry of the project: its docs, and those under it, go along. */
  rename(session: Session, from: string, to: string, overwrite: boolean): Promise<FileEntry> {
    const author = authorOf(session);
    return this._run(async () => {
      const entry = await this._filesOf(session).rename(from, to, overwrite);
      if (from === to) return entry;
      this._docs.move({ place: 'docs', path: from }, { place: 'docs', path: to });
      this._close(to, () => ({ type: 'deleted', author }));
      this._close(from, (path) => ({ type: 'moved', path: to + path.slice(from.length), author }));
      this._storedMoved();
      return entry;
    });
  }

  /** Deletes an entry of the project. Its docs stay with the trash entry, unsaved text included. */
  delete(session: Session, path: string): Promise<{ trashPath: string }> {
    const author = authorOf(session);
    return this._run(async () => {
      const deleted = await this._filesOf(session).delete(path);
      const inTrash = deleted.trashPath.slice(TRASH_DIR.length + 1);
      this._docs.move({ place: 'docs', path }, { place: 'trash', path: inTrash });
      this._close(path, () => ({ type: 'deleted', author }));
      this._storedMoved();
      return deleted;
    });
  }

  /** Brings an entry back from the trash, with its docs. */
  restore(session: Session, trashPath: string, to: string): Promise<FileEntry> {
    return this._run(async () => {
      const entry = await this._filesOf(session).restore(trashPath, to);
      const inTrash = trashPath.slice(TRASH_DIR.length + 1);
      this._docs.move({ place: 'trash', path: inTrash }, { place: 'docs', path: to });
      this._close(to, () => ({ type: 'deleted', author: null }));
      this._storedMoved();
      return entry;
    });
  }

  /** The unsaved texts of files gone from the disk, those gone while nobody had them open too. */
  async unsavedTexts(session: Session): Promise<UnsavedText[]> {
    const texts = await this._run(() =>
      this._docs.unsavedTexts((path) => this._channels.has(path)),
    );
    return texts.filter(({ path }) => !this._filesOf(session).isKeptBack(path));
  }

  recoverText(session: Session, id: string): Promise<FileEntry> {
    return this._run(() => this._docs.recoverText(id, this._filesOf(session)));
  }

  /** The files at `paths`, or under them, that other sessions have open. */
  openElsewhere(session: Session, paths: readonly string[]): OpenElsewhere[] {
    const asked = new Set(paths);
    const isAsked = (path: string): boolean =>
      asked.has(path) ||
      (path !== '' && isAsked(path.slice(0, Math.max(0, path.lastIndexOf('/')))));
    const open: OpenElsewhere[] = [];
    for (const [path, { members }] of this._channels) {
      if (!isAsked(path)) continue;
      const users = new Map<string, CollabAuthor>();
      for (const { session: other } of members)
        if (other !== session && other.user) users.set(other.user.id, authorOf(other));
      if (users.size) open.push({ path, users: [...users.values()] });
    }
    return open;
  }

  /** Ends every subscription of a session that may no longer see the project. */
  leave(session: Session): void {
    const error = new RpcError('FORBIDDEN', 'Your access to this project ended');
    for (const { members } of [...this._channels.values()])
      for (const member of [...members]) if (member.session === session) member.sink.error(error);
    this.presence.end(error, session);
    this.files.end(error, session);
  }

  /** The project closed: everyone leaves. The docs are stored, and come back when it opens. */
  dispose(): void {
    this._watching.dispose();
    for (const timer of this._timers) clearTimeout(timer);
    const error = new RpcError('UNAVAILABLE', `${this.project.name} was closed: open it again`);
    for (const channel of [...this._channels.values()]) this._end(channel, error);
    this.presence.end(error);
    this.files.end(error);
    this.files.dispose();
  }

  private _receive(
    channel: DocumentChannel,
    member: DocumentMember,
    message: CollabDocumentMessage,
  ): void {
    const { doc } = channel;
    const author = authorOf(member.session);
    if (message.generation !== doc.generation)
      throw new RpcError('CONFLICT', 'This is another generation of the shared doc', {
        generation: doc.generation,
      });
    switch (message.type) {
      case 'sync':
        member.sink.emit({ type: 'sync', update: doc.diff(message.vector) });
        return;
      case 'update': {
        const update = this._orReload(channel, () => doc.apply(message.update));
        const { operation } = message;
        if (update)
          this._emit(
            channel,
            { type: 'update', update, author, ...(operation && { operation }) },
            member,
          );
        this.files.changed();
        return;
      }
      case 'save':
        void this._save(channel, member, message.request);
    }
  }

  private _emit(channel: DocumentChannel, event: CollabDocumentEvent, except?: DocumentMember) {
    for (const member of [...channel.members]) if (member !== except) sendTo(member, event);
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
      for (const each of [...channel.members])
        sendTo(each, {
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
      this.files.changed();
    }
  }

  /**
   * Runs a change of a doc. When it breaks the doc, everyone leaves: they join the stored one,
   * and sync what it lacks.
   */
  private _orReload<T>(channel: DocumentChannel, change: () => T): T {
    try {
      return change();
    } catch (error) {
      const { path, broken } = channel.doc;
      if (broken)
        this._end(channel, new RpcError('UNAVAILABLE', `${path} was reloaded: join again`));
      throw error;
    }
  }

  private _end(channel: DocumentChannel, error: RpcError): void {
    const { path } = channel.doc;
    if (this._channels.get(path) === channel) this._channels.delete(path);
    this._flush(channel);
    this._stored = undefined;
    for (const member of [...channel.members]) member.sink.error(error);
    this.files.changed();
  }

  /** Lets go of a doc nobody uses: it is stored, and loads again for the next one. */
  private _release(channel: DocumentChannel): void {
    const { path } = channel.doc;
    if (channel.members.size || channel.saving || this._channels.get(path) !== channel) return;
    this._channels.delete(path);
    this._flush(channel);
    if (channel.doc.dirty) this._stored?.add(path);
    else this._stored?.delete(path);
  }

  /** Tries again to store what could not be, before the doc goes. */
  private _flush({ doc }: DocumentChannel): void {
    try {
      doc.flush();
    } catch (error) {
      this._logger.error(`The shared doc of ${doc.path} could not be stored`, error);
    }
  }

  /** Writes the shared text over the disk version it knows; merges another one first. */
  private async _write(channel: DocumentChannel): Promise<void> {
    const { doc } = channel;
    for (let attempt = 1; ; attempt++) {
      if (this._channels.get(doc.path) !== channel)
        throw new RpcError('NOT_FOUND', `${doc.path} is no longer shared here`);
      if (!doc.dirty) return;
      const { text, saved, failed } = doc.save();
      try {
        await this.project.fs.write(doc.path, text, {
          expectedHash: doc.hash,
          createParents: false,
        });
      } catch (error) {
        this._record(doc, failed);
        if (!RpcError.is(error, 'CONFLICT') || attempt === SAVE_ATTEMPTS) throw error;
        if (!(await this._mergeDisk(channel)))
          throw new RpcError('NOT_FOUND', `${doc.path} was deleted on disk`);
        continue;
      }
      this._record(doc, saved);
      return;
    }
  }

  /** Stores how a save ended. The doc does it with its next change, or when it goes, if it can't. */
  private _record({ path }: SharedDoc, outcome: () => void): void {
    try {
      outcome();
    } catch (error) {
      this._logger.error(`Could not store how the save of ${path} ended`, error);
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
        this._docs.drop(path);
        this._close(path, () => ({ type: 'deleted', author: null }));
        this._storedMoved();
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
      this._end(channel, reason);
    });
  }

  /** Merges the file's text into its doc when it changed. False when there is no file. */
  private async _mergeDisk(channel: DocumentChannel): Promise<boolean> {
    const { doc } = channel;
    const disk = await this._docs.read(doc.path, doc.hash);
    if (!disk) return disk === null;
    const update = this._orReload(channel, () => doc.merge(disk));
    if (update) {
      this._emit(channel, { type: 'update', update, author: null });
      this._emit(channel, { type: 'merged', hash: disk.hash });
    } else this._emit(channel, { type: 'saved', hash: disk.hash, author: null, request: null });
    this.files.changed();
    return true;
  }

  /** The list of shared files, for `files`. */
  private _files(): CollabFiles {
    this._stored ??= this._docs.unsavedPaths();
    const open: string[] = [];
    const unsaved = new Set<string>();
    for (const [path, { doc, members }] of this._channels) {
      if (members.size) open.push(path);
      if (doc.dirty) unsaved.add(path);
    }
    for (const path of this._stored) if (!this._channels.has(path)) unsaved.add(path);
    return { open: open.sort(), unsaved: [...unsaved].sort() };
  }

  /** Stored docs moved, went to the trash or came back: the list is read again. */
  private _storedMoved(): void {
    this._stored = undefined;
    this.files.changed();
  }

  /** Ends the channels at a path and under it, with a last event. */
  private _close(path: string, event: (path: string) => CollabDocumentEvent): void {
    for (const channel of [...this._channels.values()]) {
      if (!isUnder(channel.doc.path, path)) continue;
      this._channels.delete(channel.doc.path);
      this._emit(channel, event(channel.doc.path));
      for (const member of [...channel.members]) member.sink.end();
    }
    this.files.changed();
  }
}
