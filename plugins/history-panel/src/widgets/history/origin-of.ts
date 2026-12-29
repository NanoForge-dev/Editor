import type { CommandOrigin } from '@nanoforge-dev/editor-sdk';

/** Who made a change, as its entry shows it; undefined for the user's own, made in this tab. */
export const originOf = (
  { kind, id, name }: CommandOrigin,
  local: CommandOrigin,
): string | undefined => {
  if (id === local.id && kind === local.kind) return undefined;
  if (id === local.id && kind === 'remote') return 'You, in another tab';
  return name ?? id;
};
