import type { IPosition, editor as MonacoEditor } from 'monaco-editor';

import type { Disposable, Presence, PresenceTab } from '@nanoforge-dev/editor-sdk';
import { PRESENCE_PALETTE, PRESENCE_TEXT, presenceColor } from '@nanoforge-dev/editor-sdk/ui';

import type { Monaco } from '../monaco/monaco';

type Selection = NonNullable<PresenceTab['selection']>;

/** What a tab tells of its selection: where it began and where the cursor is. */
export const selectionOf = (editor: MonacoEditor.ICodeEditor): Selection | null => {
  const selection = editor.getSelection();
  return selection
    ? {
        anchor: {
          line: selection.selectionStartLineNumber,
          column: selection.selectionStartColumn,
        },
        head: { line: selection.positionLineNumber, column: selection.positionColumn },
      }
    : null;
};

/** The classes of remote selections and carets, one per palette color. */
export const presenceCss = (): string =>
  '.nf-presence-label{padding:0 4px;border-radius:3px;font-size:11px;line-height:16px;white-space:nowrap;pointer-events:none}\n' +
  PRESENCE_PALETTE.map(
    (color, index) =>
      `.nf-presence-selection-${index}{background:${color}40}` +
      `.nf-presence-caret-${index}{position:absolute;height:100%;border-left:2px solid ${color};box-sizing:border-box}`,
  ).join('\n');

/** Who a remote cursor belongs to: this user's other tabs are told apart from other users. */
const labelOf = (tab: PresenceTab, you: boolean): string =>
  you ? 'You (another tab)' : tab.user.name;

interface Label {
  readonly node: HTMLElement;
  readonly widget: MonacoEditor.IContentWidget;
  position: IPosition;
}

/**
 * Draws the other tabs' cursors and selections on the file an editor shows, each with a label of
 * its user's name in its color. The labels are pictures for assistive tech (the editor's view is
 * not read): the presence list says the same in words. Positions come from each tab's own text.
 * shortcut: until open documents share their text (Editor #231, then #420), another tab's unsaved edits make
 * its line and column point elsewhere here: they are clamped to this text. Use Yjs relative
 * positions on the shared doc once it exists.
 */
export const followRemoteCursors = (
  editor: MonacoEditor.ICodeEditor,
  monaco: Monaco,
  presence: Presence,
  path: () => string | undefined,
): Disposable => {
  const decorations = editor.createDecorationsCollection();
  const labels = new Map<number, Label>();

  const labelFor = (client: number): Label => {
    const existing = labels.get(client);
    if (existing) return existing;
    const node = document.createElement('div');
    node.className = 'nf-presence-label';
    node.setAttribute('aria-hidden', 'true');
    const label: Label = {
      node,
      position: { lineNumber: 1, column: 1 },
      widget: {
        getId: () => `nf.presence.${client}`,
        getDomNode: () => node,
        getPosition: () => ({
          position: label.position,
          preference: [
            monaco.editor.ContentWidgetPositionPreference.ABOVE,
            monaco.editor.ContentWidgetPositionPreference.BELOW,
          ],
        }),
      },
    };
    labels.set(client, label);
    editor.addContentWidget(label.widget);
    return label;
  };

  const draw = () => {
    const model = editor.getModel();
    const file = path();
    const own = presence.client.get();
    const shown = new Set<number>();
    const next: MonacoEditor.IModelDeltaDecoration[] = [];
    if (model && file)
      for (const { you, tabs } of presence.users.get())
        for (const tab of tabs) {
          if (tab.client === own || tab.file !== file || !tab.selection) continue;
          const head = model.validatePosition({
            lineNumber: tab.selection.head.line,
            column: tab.selection.head.column,
          });
          const anchor = model.validatePosition({
            lineNumber: tab.selection.anchor.line,
            column: tab.selection.anchor.column,
          });
          const color = tab.color % PRESENCE_PALETTE.length;
          next.push({
            range: new monaco.Range(anchor.lineNumber, anchor.column, head.lineNumber, head.column),
            options: { className: `nf-presence-selection-${color}` },
          });
          next.push({
            range: new monaco.Range(head.lineNumber, head.column, head.lineNumber, head.column),
            options: {
              beforeContentClassName: `nf-presence-caret-${color}`,
              stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
            },
          });
          const label = labelFor(tab.client);
          label.node.textContent = labelOf(tab, you);
          label.node.style.background = presenceColor(tab.color);
          label.node.style.color = PRESENCE_TEXT;
          label.position = head;
          editor.layoutContentWidget(label.widget);
          shown.add(tab.client);
        }
    decorations.set(next);
    for (const [client, label] of labels)
      if (!shown.has(client)) {
        editor.removeContentWidget(label.widget);
        labels.delete(client);
      }
  };

  const unsubscribe = presence.users.subscribe(draw);
  const model = editor.onDidChangeModel(draw);
  return {
    dispose: () => {
      unsubscribe();
      model.dispose();
      decorations.clear();
      for (const label of labels.values()) editor.removeContentWidget(label.widget);
      labels.clear();
    },
  };
};
