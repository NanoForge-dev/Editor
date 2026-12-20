/** Replaces `remove` characters at `index` (in the old text) by `insert`. */
export interface TextHunk {
  readonly index: number;
  readonly remove: number;
  readonly insert: string;
}

/**
 * Past this many line pairs (4 bytes each), the changed part counts as one hunk.
 * shortcut: unsaved edits inside a huge rewrite then end up next to it, use a linear-space diff if
 * large generated files are shared.
 */
const MAX_CELLS = 4_000_000;

const isLowSurrogate = (text: string, index: number) => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** Leaves out what both ends of a hunk have in common, never cutting a surrogate pair. */
const trim = (index: number, removed: string, insert: string): TextHunk => {
  const max = Math.min(removed.length, insert.length);
  let start = 0;
  while (start < max && removed[start] === insert[start]) start++;
  if (start && (isLowSurrogate(removed, start) || isLowSurrogate(insert, start))) start--;
  let end = 0;
  while (end < max - start && removed.at(-1 - end) === insert.at(-1 - end)) end++;
  if (end && isLowSurrogate(removed, removed.length - end)) end--;
  return {
    index: index + start,
    remove: removed.length - start - end,
    insert: insert.slice(start, insert.length - end),
  };
};

/** The changes that turn `before` into `after`, line by line (longest common subsequence), in order. */
export const textHunks = (before: string, after: string): TextHunk[] => {
  const a = before.split(/(?<=\n)/);
  const b = after.split(/(?<=\n)/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  /** At `i * width + j`: longest common subsequence of a[start+i…endA] and b[start+j…endB]. */
  const width = m + 1;
  const common =
    n && m && (n + 1) * width <= MAX_CELLS ? new Uint32Array((n + 1) * width) : undefined;
  if (common) {
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        common[i * width + j] =
          a[start + i] === b[start + j]
            ? common[(i + 1) * width + j + 1]! + 1
            : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  }
  const hunks: TextHunk[] = [];
  let index = a.slice(0, start).reduce((length, line) => length + line.length, 0);
  let removed = '';
  let insert = '';
  const close = () => {
    if (removed || insert) hunks.push(trim(index, removed, insert));
    index += removed.length;
    removed = insert = '';
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const lineA = a[start + i]!;
    const lineB = b[start + j]!;
    if (common && i < n && j < m && lineA === lineB) {
      close();
      index += lineA.length;
      i++;
      j++;
    } else if (
      i < n &&
      (j === m || !common || common[(i + 1) * width + j]! >= common[i * width + j + 1]!)
    ) {
      removed += lineA;
      i++;
    } else {
      insert += lineB;
      j++;
    }
  }
  close();
  return hunks;
};
