import type { PresenceUser } from '@nanoforge-dev/editor-sdk';
import { type TreeMark, presenceColor } from '@nanoforge-dev/editor-sdk/ui';

/**
 * The marks of each file other tabs have open, keyed by path: a pill per tab with its color, its
 * user's initial and name. As JSON, so that a cursor move, which changes no mark, gives the same
 * string and the tree is not built again.
 */
export const presenceMarks = (users: readonly PresenceUser[], own: number): string => {
  const marks = new Map<string, TreeMark[]>();
  for (const { user, you, tabs } of users)
    for (const tab of tabs)
      if (tab.client !== own && tab.file)
        marks.set(tab.file, [
          ...(marks.get(tab.file) ?? []),
          {
            text: (you ? 'You' : user.name).charAt(0).toUpperCase(),
            color: presenceColor(tab.color),
            label: you ? 'open in another of your tabs' : `open by ${user.name}`,
          },
        ]);
  return JSON.stringify([...marks]);
};
