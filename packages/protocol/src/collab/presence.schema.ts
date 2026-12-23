import { z } from 'zod';

import { ProjectPath } from '../path/project-path';
import { CollabAuthor } from './collab.schema';

/** How many presence colors there are: a tab's `color` is an index into the kit's palette. */
export const PRESENCE_COLORS = 8;

/** A spot in a text, as the code editor counts: lines and columns from 1. */
const TextPosition = z.object({
  line: z.number().int().min(1).max(10_000_000),
  column: z.number().int().min(1).max(10_000_000),
});

/**
 * What a tab tells the others on `collab.awareness`. Never stored. Another client sent it: read
 * it with `safeParse`, and leave out an entry that does not parse.
 */
export const PresenceState = z.object({
  /** Set by the server from the session: anything a client puts here is replaced. */
  user: CollabAuthor,
  /** Index into the presence palette, never a CSS color. */
  color: z
    .number()
    .int()
    .min(0)
    .max(PRESENCE_COLORS - 1),
  /** The file shown in the tab's focused code editor. */
  file: ProjectPath.nullable(),
  /** Its selection there: the cursor is `head`. */
  selection: z.object({ anchor: TextPosition, head: TextPosition }).nullable(),
  /** The entity selected in the ECS editor: its name, in the file that defines it. */
  entity: z.object({ file: ProjectPath, name: z.string().max(256) }).nullable(),
});
export type PresenceState = z.output<typeof PresenceState>;

/** What a tab sets: the server adds `user`. */
export type LocalPresenceState = Omit<PresenceState, 'user'>;
