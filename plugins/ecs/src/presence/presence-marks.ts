import type { Presence, PresenceUser } from '@nanoforge-dev/editor-sdk';
import { type TreeMark, presenceColor } from '@nanoforge-dev/editor-sdk/ui';

import type { EcsService } from '../service/ecs-service';

/**
 * The marks of each entity of `file` other tabs edit, keyed by name: a pill per tab with its
 * color, its user's initial and name. As JSON, so that a cursor move, which changes no mark, gives
 * the same string and the hierarchy is not built again.
 */
export const entityMarks = (
  users: readonly PresenceUser[],
  own: number,
  file: string | undefined,
): string => {
  const marks = new Map<string, TreeMark[]>();
  for (const { user, you, tabs } of users)
    for (const { client, color, entity } of tabs)
      if (client !== own && entity && entity.file === file)
        marks.set(entity.name, [
          ...(marks.get(entity.name) ?? []),
          {
            text: (you ? 'You' : user.name).charAt(0).toUpperCase(),
            color: presenceColor(color),
            label: you ? 'edited in another of your tabs' : `edited by ${user.name}`,
          },
        ]);
  return JSON.stringify([...marks]);
};

/** Tells the others which entity this tab has selected, in the file that defines it. */
export const tellSelectedEntity = (ecs: EcsService, presence: Presence): (() => void) => {
  const tell = () => {
    const file = ecs.location.get()?.path;
    const name = ecs.selection.get();
    /** A longer name would make the others drop this whole tab (`PresenceState`). */
    presence.update({ entity: file && name && name.length <= 256 ? { file, name } : null });
  };
  const stops = [ecs.location.subscribe(tell), ecs.selection.subscribe(tell)];
  return () => {
    stops.forEach((stop) => stop());
    presence.update({ entity: null });
  };
};
