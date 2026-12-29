import type { CommandPreview, HistoryCommand } from '@nanoforge-dev/editor-history';
import type { CollabAuthor } from '@nanoforge-dev/editor-protocol';

import { REMOTE_EDIT } from './document-contributions';

/** Someone else's operation, listed in a document's history (`HistoryStack.record`), never undone. */
export const remoteEdit = (
  label: string,
  preview: CommandPreview | undefined,
  author?: CollabAuthor,
): HistoryCommand => ({
  label,
  ...(author && { origin: { kind: 'remote', id: author.id, name: author.name } }),
  ...(preview && { preview }),
  sizeBytes: ((preview?.before.length ?? 0) + (preview?.after.length ?? 0)) * 2,
  do: () => undefined,
  undo: () => undefined,
  serialize: () => ({ type: REMOTE_EDIT, label, data: preview }),
});
