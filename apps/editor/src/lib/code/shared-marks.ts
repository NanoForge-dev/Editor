import type { SharedDocuments } from '@nanoforge-dev/editor-code';
import type { Disposable, ExtensionRegistry } from '@nanoforge-dev/editor-kernel';
import { FILE_DECORATIONS } from '@nanoforge-dev/editor-ui';

/**
 * Marks the files with unsaved shared changes in the Files panel (ADR 0008), whoever made them:
 * saving writes those changes too.
 */
export const contributeSharedMarks = (
  extensions: ExtensionRegistry,
  shared: SharedDocuments,
): Disposable =>
  extensions.contribute(
    FILE_DECORATIONS,
    {
      id: 'collab.unsaved',
      changes: shared.files,
      decorate: (path, kind) => {
        const { unsaved } = shared.files.get();
        if (kind === 'file')
          return unsaved.includes(path)
            ? { badge: '●', tone: 'modified', tooltip: 'Unsaved shared changes' }
            : undefined;
        const inside = unsaved.filter((file) => file.startsWith(`${path}/`)).length;
        return inside
          ? {
              badge: '●',
              tone: 'modified',
              tooltip: `${inside} ${inside === 1 ? 'file' : 'files'} with unsaved shared changes inside`,
            }
          : undefined;
      },
    },
    { owner: 'core' },
  );
