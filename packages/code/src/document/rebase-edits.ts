import type { TextEdit } from '@nanoforge-dev/editor-history';
import { textHunks } from '@nanoforge-dev/editor-protocol';

/** Lines `[from, to)` of a text replaced by `size` others; an empty range is between two lines. */
interface LineChange {
  readonly from: number;
  readonly to: number;
  readonly size: number;
}

const startsOf = (lines: readonly string[]): number[] => {
  let at = 0;
  return lines.map((line) => (at += line.length + 1) - line.length - 1);
};

/** The line an offset is in. */
const lineAt = (starts: readonly number[], offset: number): number => {
  let low = 0;
  let high = starts.length;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle;
  }
  return low;
};

/** The lines an edit replaces: whole ones only when it starts and ends between two lines. */
const linesOf = (starts: readonly number[], { start, end, text }: TextEdit): LineChange => {
  const from = lineAt(starts, start);
  const last = lineAt(starts, end);
  const whole =
    starts[from] === start && starts[last] === end && (text === '' || text.endsWith('\n'));
  const to = whole ? last : last + 1;
  return { from, to, size: to - from - (last - from) + text.split('\n').length - 1 };
};

/** The lines an edit replaces, once it is made. */
const resultOf = (replaced: readonly string[], at: number, { start, end, text }: TextEdit) => {
  const source = replaced.map((line) => `${line}\n`).join('');
  return source.slice(0, at) + text + source.slice(at + end - start);
};

/**
 * The edit without the lines it leaves as they are: `\nnew` after the end of a line adds a line
 * between two others, and does not change the first one. Kept as it is next to another edit, which
 * it could then overlap, and on the last line, which ends with no line break.
 */
const withoutKeptLines = (
  edit: TextEdit,
  edits: readonly TextEdit[],
  old: readonly string[],
  starts: readonly number[],
): TextEdit => {
  const { from, to } = linesOf(starts, edit);
  if (from === to || to >= old.length) return edit;
  const replaced = old.slice(from, to);
  const result = resultOf(replaced, edit.start - starts[from]!, edit)
    .split('\n')
    .slice(0, -1);
  const max = Math.min(replaced.length, result.length);
  let first = 0;
  while (first < max && replaced[first] === result[first]) first++;
  let last = 0;
  while (last < max - first && replaced.at(-1 - last) === result.at(-1 - last)) last++;
  const alone = () =>
    edits.every((it) => it === edit || it.end < starts[from]! || it.start > starts[to]!);
  if (!(first || last) || !alone()) return edit;
  const text = result.slice(first, result.length - last).map((line) => `${line}\n`);
  return { start: starts[from + first]!, end: starts[to - last]!, text: text.join('') };
};

/** The changed lines between two texts, the first or the last of repeated lines being kept. */
const changesOf = (before: readonly string[], now: readonly string[]): LineChange[] => {
  const starts = startsOf([...before, '']);
  const whole = (lines: readonly string[]) => lines.map((line) => `${line}\n`).join('');
  return textHunks(whole(before), whole(now)).map(({ index, remove, insert }) =>
    linesOf(starts, { start: index, end: index + remove, text: insert }),
  );
};

/**
 * How many lines further `lines` are after the changes; undefined when one touches them. Lines to
 * put back between two others have no text to be found by: both neighbours must be unchanged.
 */
const shiftOf = ({ from, to }: LineChange, changes: readonly LineChange[]): number | undefined => {
  let shift = 0;
  for (const change of changes) {
    const touches =
      from === to ? change.from <= from && from <= change.to : change.from < to && from < change.to;
    if (touches) return undefined;
    if (change.to <= from) shift += change.size - (change.to - change.from);
  }
  return shift;
};

/** How many times each line is there: blank ones and lone brackets, found anywhere, aside. */
const countsOf = (lines: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of lines) if (/\w/.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
};

type Counts = ReadonlyMap<string, number>;

/** Whether a line gained from `a` to `b` was also gained from `before` to `now`. */
const gainsAlike = (a: Counts, b: Counts, before: Counts, now: Counts): boolean =>
  [...b].some(
    ([line, count]) => count > (a.get(line) ?? 0) && (now.get(line) ?? 0) > (before.get(line) ?? 0),
  );

/**
 * Moves edits of `before` to where their lines are in `now`, the same text with other changes.
 * Undefined when their place in `now` is not certain: a change touches their lines (it may be the
 * edit itself, already made by the code editor's own undo), or the lines are repeated and a
 * comparison from the start and one from the end of the texts find them at different places.
 */
export const rebaseEdits = (
  edits: readonly TextEdit[],
  before: string,
  now: string,
): TextEdit[] | undefined => {
  const old = before.split('\n');
  const current = now.split('\n');
  const starts = startsOf(old);
  const currentStarts = startsOf(current);
  const changes = changesOf(old, current);
  const mirrored = changesOf(old.toReversed(), current.toReversed()).map(({ from, to, size }) => ({
    from: old.length - to,
    to: old.length - from,
    size,
  }));
  const counts = countsOf(old);
  const currentCounts = countsOf(current);
  const moved: TextEdit[] = [];
  for (const each of edits) {
    const edit = withoutKeptLines(each, edits, old, starts);
    const lines = linesOf(starts, edit);
    const shift = shiftOf(lines, changes);
    if (shift === undefined || shift !== shiftOf(lines, mirrored)) return undefined;
    /** The edit may be made already, next to its lines or among repeated ones. */
    const replaced = old.slice(lines.from, lines.to);
    const result = resultOf(replaced, edit.start - starts[lines.from]!, edit);
    const from = countsOf(replaced);
    const to = countsOf(result.split('\n'));
    if (gainsAlike(from, to, counts, currentCounts) || gainsAlike(to, from, currentCounts, counts))
      return undefined;
    const by = currentStarts[lines.from + shift]! - starts[lines.from]!;
    /** The line after them is gone, and the line break the edit ends with. */
    if (edit.end + by > now.length) return undefined;
    moved.push({ start: edit.start + by, end: edit.end + by, text: edit.text });
  }
  return moved;
};
