import type { CollabFiles } from '@nanoforge-dev/editor-protocol';
import type { StreamSink } from '@nanoforge-dev/editor-rpc';

import type { Session } from '../session/session-store';

export type FilesSink = StreamSink<CollabFiles>;

/** How long changes gather before the list is sent: typing changes it at most this often. */
const DELAY_MS = 150;

interface FilesMember {
  readonly session: Session;
  readonly sink: FilesSink;
}

/** Tells a project's sessions which files are shared, and which have unsaved shared text. */
export class SharedFiles {
  private readonly _members = new Set<FilesMember>();
  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _sent = '';

  constructor(
    /** The list as it is now. */
    private readonly _read: () => CollabFiles,
  ) {}

  /** Adds a member and sends it the list. Returns how it leaves. */
  join(session: Session, sink: FilesSink): () => void {
    const member = { session, sink };
    const files = this._read();
    this._members.add(member);
    sink.emit(files);
    /** The newcomer's list may not be the one last sent: the next one goes, even if equal. */
    this._sent = '';
    return () => {
      this._members.delete(member);
    };
  }

  /** The list may have changed: it is sent again a little later, if it did. */
  changed(): void {
    if (!this._members.size || this._timer !== undefined) return;
    this._timer = setTimeout(() => {
      this._timer = undefined;
      if (!this._members.size) return;
      try {
        const files = this._read();
        const key = JSON.stringify(files);
        if (key === this._sent) return;
        this._sent = key;
        for (const { sink } of this._members) sink.emit(files);
      } catch (error) {
        /** Not thrown from a timer, which would end the server: the members subscribe again. */
        this.end(error);
      }
    }, DELAY_MS);
  }

  /** Ends the subscriptions of a session, or of everyone. */
  end(error: unknown, session?: Session): void {
    for (const member of [...this._members]) {
      if (session && member.session !== session) continue;
      this._members.delete(member);
      member.sink.error(error);
    }
  }

  dispose(): void {
    clearTimeout(this._timer);
    this._timer = undefined;
  }
}
