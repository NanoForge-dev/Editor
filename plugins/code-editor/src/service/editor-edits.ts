import type { editor as MonacoEditor } from 'monaco-editor';

import { type CodeDiagnostic, type TextEdit, textHunks } from '@nanoforge-dev/editor-sdk';

import type { Monaco } from '../monaco/monaco';

/**
 * The edits turning `before` into `after`, line by line: cursors, folding, and what others type
 * between two changed lines of a shared file stay where they are (one hunk would replace them).
 */
export const textEdits = (before: string, after: string): TextEdit[] =>
  textHunks(before, after).map(({ index, remove, insert }) => ({
    start: index,
    end: index + remove,
    text: insert,
  }));

export const toMarker = (
  monaco: Monaco,
  model: MonacoEditor.ITextModel,
  diagnostic: CodeDiagnostic,
): MonacoEditor.IMarkerData => {
  const offset =
    diagnostic.start >= 0
      ? diagnostic.start
      : model.getOffsetAt({ lineNumber: diagnostic.line ?? 1, column: diagnostic.column ?? 1 });
  const start = model.getPositionAt(offset);
  const end = model.getPositionAt(offset + Math.max(diagnostic.length, 1));
  return {
    startLineNumber: start.lineNumber,
    startColumn: start.column,
    endLineNumber: end.lineNumber,
    endColumn: end.column,
    message: diagnostic.message,
    source: diagnostic.source,
    ...(diagnostic.code !== undefined && { code: String(diagnostic.code) }),
    severity:
      diagnostic.severity === 'error'
        ? monaco.MarkerSeverity.Error
        : diagnostic.severity === 'warning'
          ? monaco.MarkerSeverity.Warning
          : monaco.MarkerSeverity.Info,
  };
};
