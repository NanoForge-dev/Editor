import { createToken } from '@nanoforge-dev/editor-kernel';
import type { SessionInfo } from '@nanoforge-dev/editor-protocol';

/**
 * Starts the keys of what the editor keeps in the browser of a user's work (unsaved edits, undo
 * histories): users of a hosted editor share its origin. Empty on a local editor.
 */
export const browserDataPrefix = ({ mode, user }: Pick<SessionInfo, 'mode' | 'user'>): string =>
  mode === 'ONLINE' ? `${user?.id ?? 'anonymous'}\0` : '';

/** The `browserDataPrefix` of the user the page loaded for: it stays when their session expires. */
export const BrowserDataPrefixToken = createToken<string>('project.browserDataPrefix');

/** The databases of `indexed-db-history-store.ts` (app) and `unsaved-store.ts` (code editor). */
const DATABASES = ['nanoforge-history', 'nanoforge-code-editor'];

/** Opens a database only if it exists: its owner creates it, with its stores. */
const openExisting = (name: string): Promise<IDBDatabase | undefined> =>
  new Promise((resolve, reject) => {
    let missing = false;
    const opening = indexedDB.open(name);
    opening.onupgradeneeded = () => {
      missing = true;
      opening.transaction?.abort();
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => (missing ? resolve(undefined) : reject(opening.error));
  });

/** Removes the keys of every other user, and of nobody known, from the databases of users' work. */
export const keepBrowserDataOf = async (prefix: string): Promise<void> => {
  if (typeof indexedDB === 'undefined') return;
  await Promise.all(
    DATABASES.map(async (name) => {
      const db = await openExisting(name);
      if (!db) return;
      try {
        const stores = [...db.objectStoreNames];
        if (!stores.length) return;
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction(stores, 'readwrite');
          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error);
          for (const store of stores) {
            transaction.objectStore(store).delete(IDBKeyRange.upperBound(prefix, true));
            transaction.objectStore(store).delete(IDBKeyRange.lowerBound(`${prefix}\uffff`));
          }
        });
      } finally {
        db.close();
      }
    }),
  );
};
