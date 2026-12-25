import type { Disposable, Observable } from '@nanoforge-dev/editor-kernel';
import type { PresenceUser } from '@nanoforge-dev/editor-project';

/**
 * How long after the users on the project change it is told, comparing with what was told last:
 * a reload or a reconnection shorter than this says nothing, and a screen reader gets one sentence
 * at most this often.
 */
const PRESENCE_SETTLE_MS = 3000;

const list = (names: readonly string[]) =>
  new Intl.ListFormat('en', { type: 'conjunction' }).format(names);

/**
 * Tells who joined or left the project, never what they do there: their moves, files and typing
 * stay quiet. Users are told by their user, not by tab; the signed-in user never.
 */
export const announcePresence = (
  users: Observable<readonly PresenceUser[]>,
  say: (text: string) => void,
  settleMs = PRESENCE_SETTLE_MS,
): Disposable => {
  let told: ReadonlyMap<string, string> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const others = () =>
    new Map(users.get().flatMap(({ user, you }) => (you ? [] : [[user.id, user.name] as const])));
  const tell = () => {
    timer = undefined;
    const now = others();
    const first = !told;
    const before = told ?? new Map<string, string>();
    told = now;
    const joined = [...now].filter(([id]) => !before.has(id)).map(([, name]) => name);
    const left = [...before].filter(([id]) => !now.has(id)).map(([, name]) => name);
    const sentences: string[] = [];
    if (joined.length)
      sentences.push(
        first
          ? `${list(joined)} ${joined.length === 1 ? 'is' : 'are'} on this project.`
          : `${list(joined)} joined the project.`,
      );
    if (left.length) sentences.push(`${list(left)} left the project.`);
    if (sentences.length) say(sentences.join(' '));
  };
  /** Only a change of users starts the wait: a move must not open a window a drop ends in. */
  const changed = () => {
    const now = others();
    return !told || now.size !== told.size || [...now.keys()].some((id) => !told?.has(id));
  };
  const unsubscribe = users.subscribe(() => {
    if (!timer && changed()) timer = setTimeout(tell, settleMs);
  });
  return {
    dispose: () => {
      clearTimeout(timer);
      unsubscribe();
    },
  };
};

/** What a tab shows, in words: the text of its cursor's label, for the presence list. */
export const describeTab = (
  tab: Pick<PresenceUser['tabs'][number], 'file' | 'selection' | 'entity'>,
): string => {
  const parts = [tab.file ?? 'no file open'];
  if (tab.file && tab.selection) parts.push(`line ${tab.selection.head.line}`);
  if (tab.entity) parts.push(`entity ${tab.entity.name} in ${tab.entity.file}`);
  return parts.join(', ');
};
