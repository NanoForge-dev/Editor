import type { SharedDocument } from '@nanoforge-dev/editor-sdk';

import type { monaco } from '../monaco/monaco';

/**
 * Undo of a model bound to a shared doc (ADR 0008): the doc undoes what was typed in this tab,
 * where Monaco's own would undo the edits of others and the operations too. Every way to undo in
 * Monaco goes through the model.
 *
 * `detach` gives Monaco's undo back once the doc is closed, down to the text of that moment.
 */
export const undoTypingOnly = (
  model: monaco.editor.ITextModel,
  shared: SharedDocument,
): { detach(): void } => {
  const own = {
    undo: model.undo.bind(model),
    redo: model.redo.bind(model),
    canUndo: model.canUndo.bind(model),
    canRedo: model.canRedo.bind(model),
    pushStackElement: model.pushStackElement.bind(model),
  };
  /** Where Monaco ends an undo step: a word, a line break, a paste, the cursor moved. */
  model.pushStackElement = () => {
    own.pushStackElement();
    shared.breakTyping();
  };
  model.undo = () => void shared.undo();
  model.redo = () => void shared.redo();
  model.canUndo = () => shared.canUndo;
  model.canRedo = () => shared.canRedo;
  return {
    detach: () => {
      model.pushStackElement = own.pushStackElement;
      model.pushStackElement();
      const floor = model.getAlternativeVersionId();
      model.canUndo = () => model.getAlternativeVersionId() !== floor && own.canUndo();
      model.undo = () => (model.canUndo() ? own.undo() : undefined);
      model.redo = own.redo;
      model.canRedo = own.canRedo;
    },
  };
};
