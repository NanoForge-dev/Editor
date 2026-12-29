import { z } from 'zod';

import { defineContract } from '@nanoforge-dev/editor-rpc';

import { Bytes, FileEntry } from '../fs/fs.schema';
import { ProjectPath } from '../path/project-path';
import { ProjectId } from '../project/project.schema';
import {
  CollabDocumentEvent,
  CollabDocumentMessage,
  CollabFiles,
  MAX_OPEN_PATHS,
  OpenElsewhere,
  UnsavedText,
} from './collab.schema';

/**
 * Real-time collaboration (ADR 0008): the shared Yjs docs of a project's text files, held by the
 * server and relayed between the sessions that have the project open.
 *
 * A message the server refuses (too large, too many, not decodable, another generation) ends the
 * stream with an error. The client subscribes again and syncs. UNAVAILABLE comes without a refusal:
 * the server had to load the doc or the project again.
 *
 * A hosted editor (`mode: 'ONLINE'`) refuses the three streams with FORBIDDEN for now: a client
 * there does not subscribe, and opens files as it did before.
 */
export const CollabContract = defineContract('collab', {
  methods: {
    /** Unsaved shared texts that their file, deleted or changed, may not have, the latest first. */
    unsavedTexts: { input: z.object({ project: ProjectId }), output: z.array(UnsavedText) },
    /** Writes such a text back to its path. CONFLICT when a file is there. */
    recoverText: {
      input: z.object({ project: ProjectId, id: z.string().max(64) }),
      output: FileEntry,
    },
    /**
     * The files at these paths, or under them, that other sessions have open: undoing their
     * creation would delete them there.
     */
    openElsewhere: {
      input: z.object({ project: ProjectId, paths: z.array(ProjectPath).max(MAX_OPEN_PATHS) }),
      output: z.array(OpenElsewhere),
    },
  },
  streams: {
    /**
     * Joins the shared doc of a text file, made from the file the first time. The server sends
     * `welcome`; the client answers with `sync` (what it lacks) and, when its own doc is of the
     * same generation, an `update` (what the server lacks).
     */
    document: {
      params: z.object({ project: ProjectId, path: ProjectPath }),
      event: CollabDocumentEvent,
      message: CollabDocumentMessage,
      maxMessageLength: 4 * 1024 * 1024,
    },
    /**
     * Which files are shared and which have unsaved shared text: sent when it subscribes, then
     * after each change, a little later. A client edits a file it does not have open through its
     * shared doc when it is `open`, and marks the `unsaved` ones.
     */
    files: {
      params: z.object({ project: ProjectId }),
      event: CollabFiles,
    },
    /**
     * Presence of the project's sessions: Yjs awareness updates, never stored. A subscription
     * speaks for one Yjs client id, and the server sets the `user` of its state. Its entry goes
     * when the stream ends: set the local state again after a reconnection, or the others ignore
     * it until its next renewal (an entry with the clock they saw leave).
     */
    awareness: {
      params: z.object({ project: ProjectId }),
      event: z.object({ update: Bytes }),
      message: z.object({ update: Bytes }),
      maxMessageLength: 64 * 1024,
    },
  },
});
