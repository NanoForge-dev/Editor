import * as Y from 'yjs';

/** The Yjs items a change inserted and deleted. */
export type SharedChange = Y.UndoManager['undoStack'][number];
export type ItemRanges = SharedChange['insertions'];

/** Where the clock of each client was after a change, in its `meta`. */
const STATE = Symbol('state');

/** Keeps when a change was made: what comes later may stand in its place. */
export const datesChanges = (manager: Y.UndoManager, doc: Y.Doc): void => {
  const date = ({ stackItem }: { stackItem: SharedChange }) =>
    void stackItem.meta.set(
      STATE,
      new Map(
        [...doc.store.clients.keys()].map((client) => [client, Y.getState(doc.store, client)]),
      ),
    );
  manager.on('stack-item-added', date);
  manager.on('stack-item-updated', date);
};

const add = (to: ItemRanges, client: number, clock: number, len: number): void => {
  const ranges = to.clients.get(client);
  if (ranges) ranges.push({ clock, len });
  else to.clients.set(client, [{ clock, len }]);
};

/** Whether some of the clocks are in a set, whose ranges are sorted. */
const touches = (set: ItemRanges, client: number, clock: number, len: number): boolean => {
  const ranges = set.clients.get(client) ?? [];
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ranges[middle]!.clock + ranges[middle]!.len <= clock) low = middle + 1;
    else high = middle;
  }
  return low < ranges.length && ranges[low]!.clock < clock + len;
};

/** What a change inserted and left there: not what it deleted itself. */
const inserted = ({ insertions, deletions }: SharedChange): ItemRanges => {
  const made = Y.createDeleteSet();
  for (const [client, ranges] of insertions.clients)
    for (const range of ranges) {
      const end = range.clock + range.len;
      let { clock } = range;
      for (const gone of deletions.clients.get(client) ?? []) {
        if (gone.clock + gone.len <= clock) continue;
        if (gone.clock >= end) break;
        if (gone.clock > clock) add(made, client, clock, gone.clock - clock);
        clock = gone.clock + gone.len;
      }
      if (clock < end) add(made, client, clock, end - clock);
    }
  return made;
};

/**
 * The text a change inserted, as it is now: in the document, or deleted. An undo brings a text back
 * as a copy, whose pieces are all followed: Yjs itself (13.6) follows the first one only.
 */
const now = (doc: Y.Doc, change: SharedChange): { live: ItemRanges; dead: ItemRanges } => {
  const live = Y.createDeleteSet();
  const dead = Y.createDeleteSet();
  const todo = [...inserted(change).clients].flatMap(([client, ranges]) =>
    ranges.map(({ clock, len }) => ({ client, clock, len })),
  );
  for (let range = todo.pop(); range; range = todo.pop()) {
    const { client, clock, len } = range;
    const item = Y.getItem(doc.store, Y.createID(client, clock)) as Y.Item | Y.GC;
    const from = clock - item.id.clock;
    const length = Math.min(len, item.length - from);
    if (length < len) todo.push({ client, clock: clock + length, len: len - length });
    if (item instanceof Y.Item && item.redone)
      todo.push({ client: item.redone.client, clock: item.redone.clock + from, len: length });
    else add(item.deleted ? dead : live, client, clock, length);
  }
  return { live: Y.mergeDeleteSets([live]), dead: Y.mergeDeleteSets([dead]) };
};

/** Whether some of the text a change inserted was deleted since, by the deletions given. */
export const isDeletedBy = (doc: Y.Doc, change: SharedChange, deletions: ItemRanges): boolean =>
  [...now(doc, change).dead.clients].some(([client, ranges]) =>
    ranges.some(({ clock, len }) => touches(deletions, client, clock, len)),
  );

/**
 * What to revert of a change: the text it inserted that is still there, and the text it deleted,
 * except where all it had put instead is gone and something later stands there. Bringing the old
 * text back would put both in the file: `100` set to `200`, then `300`, would give `100300`.
 */
export const leftOf = (doc: Y.Doc, change: SharedChange): SharedChange => {
  const { live, dead } = now(doc, change);
  const insertions = Y.mergeDeleteSets([change.insertions, live]);
  const { deletions, meta } = change;
  if (!dead.clients.size) return { insertions, deletions, meta };

  const state = (meta as Map<unknown, unknown>).get(STATE) as Map<number, number>;
  const deleted = new Set<Y.Item>();
  doc.transact((transaction) =>
    Y.iterateDeletedStructs(transaction, deletions, (struct) => {
      if (struct instanceof Y.Item) deleted.add(struct);
    }),
  );
  const back = Y.createDeleteSet();
  for (const first of deleted) {
    /** The deleted texts side by side, back together or not at all. */
    const place = [first];
    let replaced = false;
    let hadText = false;
    let hasText = false;
    const look = (side: 'left' | 'right') => {
      for (let item = first[side]; item; item = item[side]) {
        const { client, clock } = item.id;
        if (item.deleted) {
          hadText ||= touches(dead, client, clock, item.length);
          if (deleted.has(item)) place.push(item);
          continue;
        }
        if (touches(live, client, clock, item.length)) return void (hasText = true);
        const then = state.get(client) ?? 0;
        if ((side === 'left' ? clock + item.length - 1 : clock) < then) return;
        replaced = true;
        if (clock < then) return;
      }
    };
    look('left');
    look('right');
    const keep = !replaced || !hadText || hasText;
    for (const item of place) {
      deleted.delete(item);
      if (keep) add(back, item.id.client, item.id.clock, item.length);
    }
  }
  return { insertions, deletions: Y.mergeDeleteSets([back]), meta };
};
