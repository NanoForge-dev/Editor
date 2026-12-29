import { type TextEdit, applyTextEdits } from '@nanoforge-dev/editor-history';
import { textHunks } from '@nanoforge-dev/editor-protocol';

/** Lines `[from, to)` of a text replaced by `lines`. */
interface LineEdit {
  readonly from: number;
  readonly to: number;
  readonly lines: readonly string[];
}

/** Lines `[from, to)` of a text replaced by `size` others; an empty range is between two lines. */
interface LineChange {
  readonly from: number;
  readonly to: number;
  readonly size: number;
}

/** The text of whole lines: the last one of a text counts as ending with a line break too. */
const textOf = (lines: readonly string[]) => lines.map((line) => `${line}\n`).join('');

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

/** The changed lines between two texts, the first or the last of repeated lines being kept. */
const changesOf = (before: readonly string[], now: readonly string[]): LineChange[] => {
  const starts = startsOf([...before, '']);
  return textHunks(textOf(before), textOf(now)).map(({ index, remove, insert }) =>
    linesOf(starts, { start: index, end: index + remove, text: insert }),
  );
};

/** The edits in order, those that touch made one: two at the same place have no order. */
const joined = (edits: readonly TextEdit[]): TextEdit[] => {
  const all: TextEdit[] = [];
  for (const edit of edits.toSorted((a, b) => a.start - b.start)) {
    const previous = all.at(-1);
    if (previous?.end === edit.start)
      all.splice(-1, 1, { ...previous, end: edit.end, text: previous.text + edit.text });
    else all.push(edit);
  }
  return all;
};

/**
 * The edits as the lines they change, in order: `\nnew` after the end of a line adds a line
 * between two others, and does not change the first one. Edits that share a line are one.
 */
const lineEditsOf = (edits: readonly TextEdit[], old: readonly string[]): LineEdit[] => {
  const starts = startsOf([...old, '']);
  const groups: { from: number; to: number; edits: TextEdit[] }[] = [];
  for (const edit of joined(edits)) {
    const { from, to } = linesOf(starts, edit);
    const group = groups.at(-1);
    if (group && from < group.to) {
      group.to = Math.max(group.to, to);
      group.edits.push(edit);
    } else groups.push({ from, to, edits: [edit] });
  }
  return groups.map((group) => {
    const at = starts[group.from]!;
    const replaced = old.slice(group.from, group.to);
    const made = applyTextEdits(
      textOf(replaced),
      group.edits.map(({ start, end, text }) => ({ start: start - at, end: end - at, text })),
    );
    const result = made.text.split('\n').slice(0, -1);
    const max = Math.min(replaced.length, result.length);
    let first = 0;
    while (first < max && replaced[first] === result[first]) first++;
    let last = 0;
    while (last < max - first && replaced.at(-1 - last) === result.at(-1 - last)) last++;
    return {
      from: group.from + first,
      to: group.to - last,
      lines: result.slice(first, result.length - last),
    };
  });
};

/** A line edit of a text as edits of its characters, leaving out what does not change. */
const textEditsOf = (
  { from, to, lines }: LineEdit,
  text: string,
  starts: readonly number[],
): TextEdit[] => {
  /** The last line ends with no line break: the one before the first line goes with them. */
  const toEnd = starts[to]! > text.length;
  const lead = toEnd && from > 0 ? '\n' : '';
  const start = starts[from]! - lead.length;
  const result = toEnd ? (lead + textOf(lines)).slice(0, -1) : textOf(lines);
  return textHunks(text.slice(start, starts[to]), result).map(({ index, remove, insert }) => ({
    start: start + index,
    end: start + index + remove,
    text: insert,
  }));
};

/**
 * How many lines further `lines` are after the changes; undefined when one touches them. Lines to
 * put back between two others have no text to be found by: both neighbours must be unchanged.
 */
const shiftOf = (
  { from, to }: Pick<LineChange, 'from' | 'to'>,
  changes: readonly LineChange[],
): number | undefined => {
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
  const changes = changesOf(old, current);
  const mirrored = changesOf(old.toReversed(), current.toReversed()).map(({ from, to, size }) => ({
    from: old.length - to,
    to: old.length - from,
    size,
  }));
  const counts = countsOf(old);
  const currentCounts = countsOf(current);
  const moved: LineEdit[] = [];
  for (const edit of lineEditsOf(edits, old)) {
    const shift = shiftOf(edit, changes);
    if (shift === undefined || shift !== shiftOf(edit, mirrored)) return undefined;
    /** The edit may be made already, next to its lines or among repeated ones. */
    const from = countsOf(old.slice(edit.from, edit.to));
    const to = countsOf(edit.lines);
    if (gainsAlike(from, to, counts, currentCounts) || gainsAlike(to, from, currentCounts, counts))
      return undefined;
    moved.push({ from: edit.from + shift, to: edit.to + shift, lines: edit.lines });
  }
  /** At the end of the text, an edit takes the line break before it too: one with the edit there. */
  while (moved.at(-1)?.to === current.length && moved.at(-2)?.to === moved.at(-1)!.from) {
    const [previous, last] = moved.splice(-2) as [LineEdit, LineEdit];
    moved.push({ from: previous.from, to: last.to, lines: [...previous.lines, ...last.lines] });
  }
  const starts = startsOf([...current, '']);
  return joined(moved.flatMap((edit) => textEditsOf(edit, now, starts)));
};
