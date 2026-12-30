import { join } from 'node:path';

import { type Disposable, DisposableStore, type Logger } from '@nanoforge-dev/editor-kernel';
import { RpcError } from '@nanoforge-dev/editor-rpc';

import type { ProjectFileSystem } from '../fs/fs-service';
import type { OpenProject, ProjectRegistry } from '../project/project-registry';
import type { Session, SessionStore } from '../session/session-store';
import { KeyedMutex } from '../util/keyed-mutex';
import { CollabProject, type DocumentSink } from './collab-project';
import { DocStore } from './doc-store';
import type { PresenceSink } from './presence-channel';
import type { FilesSink } from './shared-files';

export interface CollabServiceOptions {
  readonly dataDir: string;
  readonly projects: ProjectRegistry;
  readonly sessions: SessionStore;
  /** The files of a project, as a session may reach them. */
  readonly files: (session: Session, project: OpenProject) => ProjectFileSystem;
  /** False: nobody joins a doc or the presence. File operations still go through. */
  readonly enabled: boolean;
  readonly logger: Logger;
}

/**
 * Real-time collaboration (ADR 0008): the channels of the open projects, by project id. They live
 * in this process; the docs are stored in `DATA_DIR/collab` and outlive it.
 */
export class CollabService implements Disposable {
  private readonly _projects = new Map<string, CollabProject>();
  /** By project id, not per open project: one that opens again waits for the last one's save. */
  private readonly _files = new KeyedMutex();
  private readonly _subscriptions = new DisposableStore();

  constructor(private readonly _options: CollabServiceOptions) {
    const { projects, sessions } = _options;
    this._subscriptions.add(projects.onDidClose((id) => this._close(id)));
    this._subscriptions.add(
      sessions.onDidRevoke((session) => {
        for (const project of this._projects.values()) project.leave(session);
      }),
    );
  }

  /** The channels of a project the session may access, else throws as `ProjectRegistry.get`. */
  of(session: Session, id: string): CollabProject {
    const project = this._options.projects.get(session, id);
    let collab = this._projects.get(id);
    if (!collab) {
      collab = new CollabProject(
        project,
        new DocStore(join(this._options.dataDir, 'collab', id)),
        (task) => this._files.run(id, task),
        (each) => this._options.files(each, project),
        this._options.logger,
      );
      this._projects.set(id, collab);
    }
    return collab;
  }

  joinDocument(
    session: Session,
    { project, path }: { project: string; path: string },
    sink: DocumentSink,
  ): Promise<() => void> {
    const collab = this._shared(session, project);
    return collab.join(session, path, sink, () => {
      if (this.of(session, project) !== collab)
        throw new RpcError('UNAVAILABLE', 'The project was closed and opened again: join again');
    });
  }

  joinPresence(session: Session, project: string, sink: PresenceSink): () => void {
    return this._shared(session, project).presence.join(session, sink);
  }

  watchFiles(session: Session, project: string, sink: FilesSink): () => void {
    return this._shared(session, project).files.join(session, sink);
  }

  dispose(): void {
    this._subscriptions.dispose();
    for (const id of [...this._projects.keys()]) this._close(id);
  }

  /** `of`, where docs are shared. */
  private _shared(session: Session, id: string): CollabProject {
    const collab = this.of(session, id);
    if (!this._options.enabled)
      throw new RpcError('FORBIDDEN', 'Files are shared live in a local editor only');
    return collab;
  }

  private _close(id: string): void {
    this._projects.get(id)?.dispose();
    this._projects.delete(id);
  }
}
