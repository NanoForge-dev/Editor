import type { CommandOrigin } from '@nanoforge-dev/editor-sdk';

/**
 * Who made a change, as its entry shows it; undefined for the user's own, made in this tab. A guest
 * chooses its name: "by" tells it from the names of plugins, and from "You".
 */
export const originOf = (
  { kind, id, name }: CommandOrigin,
  local: CommandOrigin,
): string | undefined => {
  if (id === local.id && kind === local.kind) return undefined;
  if (id === local.id && kind === 'remote') return 'You, in another tab';
  return kind === 'remote' ? `by ${name ?? id}` : (name ?? id);
};
