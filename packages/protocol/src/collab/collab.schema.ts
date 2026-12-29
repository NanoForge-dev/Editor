import { z } from 'zod';

import { Bytes } from '../fs/fs.schema';
import { ProjectPath } from '../path/project-path';
import { User } from '../session/session.schema';

/** Name of the `Y.Text` that holds a shared file's text in its `Y.Doc`. */
export const COLLAB_TEXT = 'text';

/** Who made a change, stamped by the server. */
export const CollabAuthor = User.pick({ id: true, name: true });
export type CollabAuthor = z.output<typeof CollabAuthor>;

/**
 * Which life of a shared doc this is. It changes only when the server lost the doc's stored
 * state. Docs of two generations must never merge: the text would be there twice.
 */
const Generation = z.string().max(64);

/** Longest label of an operation. */
export const MAX_OPERATION_LABEL = 200;

/**
 * An operation (`DocumentService.edit`, or its undo), as the others list it in their history: an
 * update without one is typing. The label is the client's: shown as text, never trusted.
 */
export const CollabOperation = z.object({ label: z.string().max(MAX_OPERATION_LABEL) });
export type CollabOperation = z.output<typeof CollabOperation>;

/**
 * What a session sends on `collab.document`, after `welcome`. Every message names the generation
 * of the doc it is about: the server refuses another one.
 */
export const CollabDocumentMessage = z.discriminatedUnion('type', [
  /** Asks for what the client lacks, given its Yjs state vector. Answered by `sync`. */
  z.object({ type: z.literal('sync'), generation: Generation, vector: Bytes }),
  /**
   * A Yjs update: an edit, or all the server lacks (diffed against the `welcome` vector). Plain
   * text of `COLLAB_TEXT` only, on edits the server has: 50,000 separate inserts at most, 4000 of
   * them at one spot.
   */
  z.object({
    type: z.literal('update'),
    generation: Generation,
    update: Bytes,
    operation: CollabOperation.optional(),
  }),
  /**
   * Writes the doc to its file, with the updates sent before this message. Answered by a `saved`
   * or a `save-failed` carrying `request`.
   */
  z.object({
    type: z.literal('save'),
    generation: Generation,
    request: z.number().int().nonnegative(),
  }),
]);
export type CollabDocumentMessage = z.output<typeof CollabDocumentMessage>;

/** What the server sends on `collab.document`. An `author` is null when it was not a session. */
export const CollabDocumentEvent = z.discriminatedUnion('type', [
  /** First event of each connection: the handshake starts (again) from here. */
  z.object({
    type: z.literal('welcome'),
    generation: Generation,
    /** The server's Yjs state vector. */
    vector: Bytes,
    /** sha1 of the file as last read or written by the server. */
    hash: z.string(),
    /** The shared text has changes the file does not have. */
    dirty: z.boolean(),
  }),
  /** Answer to `sync`: the Yjs update the client lacks. */
  z.object({ type: z.literal('sync'), update: Bytes }),
  z.object({
    type: z.literal('update'),
    update: Bytes,
    /** Null for a change made on disk. */
    author: CollabAuthor.nullable(),
    operation: CollabOperation.optional(),
  }),
  /**
   * The file holds the shared text, whose sha1 is `hash`: a doc with another text has unsaved
   * changes. `author` is null when something outside of the editor wrote that very text.
   */
  z.object({
    type: z.literal('saved'),
    hash: z.string(),
    author: CollabAuthor.nullable(),
    /** The `save` this answers, for the session that sent it; null for the others. */
    request: z.number().nullable(),
  }),
  z.object({
    type: z.literal('save-failed'),
    request: z.number(),
    code: z.string(),
    message: z.string(),
  }),
  /** The file changed on disk and that change was merged (the `update` before this event). */
  z.object({ type: z.literal('merged'), hash: z.string() }),
  /**
   * The file is at `path` now. The stream ends: subscribe there. The generation is the same, unless
   * the server could not move its stored doc: the unsaved text is then in `unsavedTexts`.
   */
  z.object({ type: z.literal('moved'), path: ProjectPath, author: CollabAuthor.nullable() }),
  /** The file was deleted, or replaced by another one. The stream ends. */
  z.object({ type: z.literal('deleted'), author: CollabAuthor.nullable() }),
]);
export type CollabDocumentEvent = z.output<typeof CollabDocumentEvent>;

/**
 * The shared files of a project: those a session has open (`open`), and those whose shared text
 * has changes their file does not have (`unsaved`), open or not.
 */
export const CollabFiles = z.object({
  open: z.array(ProjectPath),
  unsaved: z.array(ProjectPath),
});
export type CollabFiles = z.output<typeof CollabFiles>;

/** Most paths asked about at once (`openElsewhere`). */
export const MAX_OPEN_PATHS = 1000;

/** A file other sessions have open, and their users. */
export const OpenElsewhere = z.object({ path: ProjectPath, users: z.array(CollabAuthor) });
export type OpenElsewhere = z.output<typeof OpenElsewhere>;

/**
 * Unsaved shared text of a file that was deleted on disk, or that a save cut by a server stop may
 * not have reached (kept for 30 days).
 */
export const UnsavedText = z.object({
  id: z.string(),
  path: ProjectPath,
  /** When it was kept. */
  deletedAt: z.number(),
});
export type UnsavedText = z.output<typeof UnsavedText>;
