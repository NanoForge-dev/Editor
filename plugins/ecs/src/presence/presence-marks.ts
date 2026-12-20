import type { Presence, PresenceUser } from '@nanoforge-dev/editor-sdk';
import { type TreeMark, presenceColor } from '@nanoforge-dev/editor-sdk/ui';

import type { EcsService } from '../service/ecs-service';

/** A pill for each other tab that edits the entity `name` of `file`. */
export const entityMarks = (
  users: readonly PresenceUser[],
  own: number,
  file: string | undefined,
  name: string,
): TreeMark[] =>
  users.flatMap(({ user, you, tabs }) =>
    tabs
      .filter((tab) => tab.client !== own && tab.entity?.file === file && tab.entity?.name === name)
      .map((tab) => ({
        text: (you ? 'You' : user.name).charAt(0).toUpperCase(),
        color: presenceColor(tab.color),
        label: you ? 'edited in another of your tabs' : `edited by ${user.name}`,
      })),
  );

/** Tells the others which entity this tab has selected, in the file that defines it. */
export const tellSelectedEntity = (ecs: EcsService, presence: Presence): (() => void) => {
  const tell = () => {
    const file = ecs.location.get()?.path;
    const name = ecs.selection.get();
    presence.update({ entity: file && name ? { file, name } : null });
  };
  const stops = [ecs.location.subscribe(tell), ecs.selection.subscribe(tell)];
  return () => {
    stops.forEach((stop) => stop());
    presence.update({ entity: null });
  };
};
