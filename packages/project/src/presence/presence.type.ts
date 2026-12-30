import { type Observable, createToken } from '@nanoforge-dev/editor-kernel';
import type {
  CollabAuthor,
  LocalPresenceState,
  PresenceState,
} from '@nanoforge-dev/editor-protocol';

/** A tab on the project: its Yjs client id and what it tells. */
export interface PresenceTab extends PresenceState {
  readonly client: number;
}

/** The tabs of one user, as the presence list shows them. */
export interface PresenceUser {
  readonly user: CollabAuthor;
  /** The signed-in user of this editor (in a local editor, every session of the machine). */
  readonly you: boolean;
  readonly tabs: readonly PresenceTab[];
}

/** What a tab may tell about itself: the server sets the user, and the service the color. */
export type PresenceChange = Partial<Omit<LocalPresenceState, 'color'>>;

/**
 * Who else is on the open project and what they edit (ADR 0008): each tab's entry on
 * `collab.awareness`, never stored. A local editor only: a hosted one has no presence yet.
 */
export interface Presence {
  /** The other tabs, this window's excepted: other users, and this user's other tabs. */
  readonly tabs: Observable<readonly PresenceTab[]>;
  /** Every tab, this one included, by user: the signed-in user first. */
  readonly users: Observable<readonly PresenceUser[]>;
  /** This tab's Yjs client id. It changes when the server turned the old one away. */
  readonly client: Observable<number>;
  /** Tells the others what this tab shows; sent at most every 100 ms. */
  update(change: PresenceChange): void;
}

export const PresenceToken = createToken<Presence>('project.presence');
