import { z } from 'zod';

export const EditorMode = z.enum(['OFFLINE', 'ONLINE']);
export type EditorMode = z.output<typeof EditorMode>;

export const User = z.object({ id: z.string(), name: z.string(), email: z.string().optional() });
export type User = z.output<typeof User>;

export const SessionInfo = z.object({
  mode: EditorMode,
  version: z.string(),
  /** Null when ONLINE and not signed in on the NanoForge website. */
  user: User.nullable(),
  /** ONLINE: where to sign in (the NanoForge projects website sets the auth cookies). */
  loginUrl: z.string().nullable(),
  /**
   * What the services behind the editor offer: `settings` (account settings sync between
   * machines; without it a hosted editor keeps them on its own disk), `registry` (the registry
   * of plugins and packages answers).
   */
  features: z.array(z.enum(['settings', 'registry'])).default([]),
  /**
   * A guest of a local editor shared on the LAN (ADR 0008): it reaches only the shared projects,
   * and its user is null until it joins with a display name (`session.join`).
   */
  guest: z.boolean().default(false),
});
export type SessionInfo = z.output<typeof SessionInfo>;

/** The name a guest of a shared local editor shows to the others: one line of plain text. */
export const DisplayName = z
  .string()
  .trim()
  .min(1, 'Enter a name')
  .max(40, 'At most 40 characters')
  .regex(/^[^\p{Cc}\p{Cf}]+$/u, 'Letters, digits, spaces and punctuation only');
