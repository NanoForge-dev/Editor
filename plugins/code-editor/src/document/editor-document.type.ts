import type { DocumentBackend } from '@nanoforge-dev/editor-sdk';

import type { Monaco } from '../monaco/monaco';
import type { EditorDocument } from './editor-document';
import type { SharedEditorDocument } from './shared-editor-document';
import type { UnsavedStore } from './unsaved-store';

/**
 * The file changed on disk while the document had unsaved edits (`diskText` null: deleted). With
 * `shared`, the text is the one this browser kept of an earlier session (`diskText`), which the
 * shared one replaced: nothing was merged, the user picks one.
 */
export interface Conflict {
  readonly diskText: string | null;
  readonly diskHash: string | null;
  readonly shared?: boolean;
}

/** A file open in the code editor: on its own, or bound to its shared doc (ADR 0008). */
export type CodeDocument = EditorDocument | SharedEditorDocument;

export interface DocumentHost {
  readonly monaco: Monaco;
  readonly backend: DocumentBackend;
  readonly unsaved: UnsavedStore;
  /** Actions on save (format, organize imports), run before writing. */
  beforeSave(document: CodeDocument): Promise<void>;
  /** A change on disk was merged into a shared document's text. */
  merged?(document: SharedEditorDocument): void;
}
