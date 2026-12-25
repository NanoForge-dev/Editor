import type { TextEdit } from '@nanoforge-dev/editor-sdk';

import { type Monaco, type monaco, uriOf } from '../monaco/monaco';

/** The model of a file (Monaco may have created it already, e.g. to peek a definition). */
export const modelFor = (monaco: Monaco, path: string, text: string): monaco.editor.ITextModel => {
  const existing = monaco.editor.getModel(uriOf(path));
  if (!existing) return monaco.editor.createModel(text, undefined, uriOf(path));
  if (existing.getValue() !== text) existing.setValue(text);
  return existing;
};

/** Applies edits of the model's text as one undo step; returns their inverse. */
export const applyToModel = (
  monaco: Monaco,
  model: monaco.editor.ITextModel,
  edits: readonly TextEdit[],
): TextEdit[] => {
  const operations = edits.map((edit) => ({
    range: monaco.Range.fromPositions(
      model.getPositionAt(edit.start),
      model.getPositionAt(edit.end),
    ),
    text: edit.text,
  }));
  let inverse: monaco.editor.IValidEditOperation[] = [];
  model.pushStackElement();
  model.pushEditOperations(null, operations, (operations) => {
    inverse = operations;
    return null;
  });
  model.pushStackElement();
  return inverse.map((operation) => ({
    start: model.getOffsetAt(operation.range.getStartPosition()),
    end: model.getOffsetAt(operation.range.getEndPosition()),
    text: operation.text ?? '',
  }));
};
