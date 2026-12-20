import type { PresenceUser } from '@nanoforge-dev/editor-sdk';
import { type TreeMark, presenceColor } from '@nanoforge-dev/editor-sdk/ui';

/** A pill for each other tab that has `file` open: its color, its user's initial and name. */
export const presenceMarks = (
  users: readonly PresenceUser[],
  own: number,
  file: string,
): TreeMark[] =>
  users.flatMap(({ user, you, tabs }) =>
    tabs
      .filter((tab) => tab.client !== own && tab.file === file)
      .map((tab) => ({
        text: (you ? 'You' : user.name).charAt(0).toUpperCase(),
        color: presenceColor(tab.color),
        label: you ? 'open in another of your tabs' : `open by ${user.name}`,
      })),
  );
