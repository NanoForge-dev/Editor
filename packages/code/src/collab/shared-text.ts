import type { TextEdit } from '@nanoforge-dev/editor-history';

/** One step of a `Y.Text` change (`YTextEvent.delta`). */
interface DeltaStep {
  readonly insert?: unknown;
  readonly retain?: number;
  readonly delete?: number;
}

/**
 * A Yjs text change as edits of the text before it: sorted, never overlapping, a delete and an
 * insert at one spot made one edit.
 */
export const editsOfDelta = (delta: readonly DeltaStep[]): TextEdit[] => {
  const edits: TextEdit[] = [];
  let at = 0;
  for (const step of delta) {
    if (step.retain !== undefined) {
      at += step.retain;
      continue;
    }
    const last = edits.at(-1);
    const joined = last !== undefined && last.end === at;
    if (step.delete !== undefined) {
      if (joined) edits[edits.length - 1] = { ...last, end: at + step.delete };
      else edits.push({ start: at, end: at + step.delete, text: '' });
      at += step.delete;
    } else if (typeof step.insert === 'string') {
      if (joined) edits[edits.length - 1] = { ...last, text: last.text + step.insert };
      else edits.push({ start: at, end: at, text: step.insert });
    }
  }
  return edits;
};

/** sha1 of a text's UTF-8 bytes as hex, like the server's hash of the file. */
export const textSha1 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

/**
 * Where an offset of a text goes once edits of it are applied: an insert at the offset leaves it
 * before the inserted text, so a remote edit at the cursor does not move it.
 */
export const offsetAfter = (offset: number, edits: readonly TextEdit[]): number => {
  let delta = 0;
  for (const edit of edits) {
    if (edit.start >= offset) break;
    if (edit.end > offset) return edit.start + delta;
    delta += edit.text.length - (edit.end - edit.start);
  }
  return offset + delta;
};
