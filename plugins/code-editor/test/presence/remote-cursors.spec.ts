import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ObservableValue,
  type Presence,
  type PresenceTab,
  type PresenceUser,
} from '@nanoforge-dev/editor-sdk';

import type { Monaco } from '../../src/monaco/monaco';
import { followRemoteCursors, presenceCss, selectionOf } from '../../src/presence/remote-cursors';

vi.mock('@nanoforge-dev/editor-sdk/ui', () => {
  const palette = ['#c0', '#c1', '#c2', '#c3', '#c4', '#c5', '#c6', '#c7'];
  return {
    PRESENCE_PALETTE: palette,
    PRESENCE_TEXT: '#ffffff',
    presenceColor: (index: number) => palette[index % 8],
  };
});

/** A label's DOM node, as much of it as the code reads and writes. */
interface FakeNode {
  className: string;
  textContent: string;
  style: Record<string, string>;
  attributes: Record<string, string>;
  setAttribute(name: string, value: string): void;
}

class Range {
  constructor(
    readonly startLineNumber: number,
    readonly startColumn: number,
    readonly endLineNumber: number,
    readonly endColumn: number,
  ) {}
}

const monaco = {
  Range,
  editor: {
    ContentWidgetPositionPreference: { ABOVE: 1, BELOW: 2 },
    TrackedRangeStickiness: { NeverGrowsWhenTypingAtEdges: 1 },
  },
} as unknown as Monaco;

/** An editor showing a file of three lines of ten characters. */
const fakeEditor = () => {
  const decorations: unknown[][] = [];
  const widgets = new Map<string, { getDomNode(): FakeNode; getPosition(): unknown }>();
  const model = {
    validatePosition: ({ lineNumber, column }: { lineNumber: number; column: number }) => ({
      lineNumber: Math.min(Math.max(lineNumber, 1), 3),
      column: Math.min(Math.max(column, 1), 11),
    }),
  };
  const editor = {
    getModel: () => model,
    getSelection: () => ({
      selectionStartLineNumber: 2,
      selectionStartColumn: 4,
      positionLineNumber: 1,
      positionColumn: 3,
    }),
    createDecorationsCollection: () => ({
      set: (next: unknown[]) => decorations.push(next),
      clear: () => decorations.push([]),
    }),
    addContentWidget: (widget: { getId(): string }) => widgets.set(widget.getId(), widget as never),
    removeContentWidget: (widget: { getId(): string }) => widgets.delete(widget.getId()),
    layoutContentWidget: () => undefined,
    onDidChangeModel: () => ({ dispose: () => undefined }),
  };
  return { editor: editor as never, decorations, widgets };
};

const tab = (client: number, name: string, extra: Partial<PresenceTab> = {}): PresenceTab => ({
  client,
  user: { id: `user-${name}`, name },
  color: client,
  file: 'main.ts',
  selection: { anchor: { line: 1, column: 1 }, head: { line: 1, column: 5 } },
  entity: null,
  ...extra,
});

describe('remote cursors', () => {
  let users: ObservableValue<readonly PresenceUser[]>;
  let presence: Presence;

  beforeEach(() => {
    vi.stubGlobal('document', {
      createElement: (): FakeNode => ({
        className: '',
        textContent: '',
        style: {},
        attributes: {},
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
      }),
    });
    users = new ObservableValue<readonly PresenceUser[]>([]);
    presence = {
      users,
      tabs: new ObservableValue([]),
      client: new ObservableValue(1),
      update: () => undefined,
    };
  });

  afterEach(() => vi.unstubAllGlobals());

  it('draws the cursor, selection and name of each other tab on the file shown', () => {
    const { editor, decorations, widgets } = fakeEditor();
    users.set([
      { user: { id: 'user-me', name: 'me' }, you: true, tabs: [tab(1, 'me'), tab(4, 'me')] },
      {
        user: { id: 'user-ada', name: 'ada' },
        you: false,
        tabs: [tab(2, 'ada'), tab(3, 'ada', { file: 'other.ts' })],
      },
    ]);
    const follower = followRemoteCursors(editor, monaco, presence, () => 'main.ts');
    expect(decorations.at(-1)).toEqual([
      expect.objectContaining({ options: { className: 'nf-presence-selection-4' } }),
      expect.objectContaining({
        range: new Range(1, 5, 1, 5),
        options: expect.objectContaining({ beforeContentClassName: 'nf-presence-caret-4' }),
      }),
      expect.objectContaining({ options: { className: 'nf-presence-selection-2' } }),
      expect.objectContaining({
        options: expect.objectContaining({ beforeContentClassName: 'nf-presence-caret-2' }),
      }),
    ]);
    const labels = [...widgets.values()].map((widget) => widget.getDomNode());
    expect(labels.map(({ textContent, style }) => [textContent, style.background])).toEqual([
      ['You (another tab)', '#c4'],
      ['ada', '#c2'],
    ]);
    expect(labels[0]!.attributes['aria-hidden']).toBe('true');

    users.set([]);
    expect(decorations.at(-1)).toEqual([]);
    expect(widgets.size).toBe(0);
    follower.dispose();
  });

  it('keeps a position from another text inside this one', () => {
    const { editor, decorations, widgets } = fakeEditor();
    users.set([
      {
        user: { id: 'user-ada', name: 'ada' },
        you: false,
        tabs: [
          tab(2, 'ada', {
            selection: { anchor: { line: 40, column: 1 }, head: { line: 50, column: 99 } },
          }),
        ],
      },
    ]);
    followRemoteCursors(editor, monaco, presence, () => 'main.ts').dispose();
    expect(decorations[0]![1]).toMatchObject({ range: new Range(3, 11, 3, 11) });
    expect(widgets.size).toBe(0);
  });

  it('tells a selection as it began and where the cursor is', () => {
    expect(selectionOf(fakeEditor().editor)).toEqual({
      anchor: { line: 2, column: 4 },
      head: { line: 1, column: 3 },
    });
  });

  it('has a selection and a caret class per color', () => {
    const css = presenceCss();
    for (let index = 0; index < 8; index++) {
      expect(css).toContain(`.nf-presence-selection-${index}{`);
      expect(css).toContain(`.nf-presence-caret-${index}{`);
    }
  });
});
