import { afterEach, describe, expect, it } from 'vitest';

import { keepBrowserDataOf } from '../../src/cache/browser-data';

const done = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const open = (name: string, store: string) => {
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(store);
  return done(opening);
};

const keys = (db: IDBDatabase, store: string) =>
  done(db.transaction(store).objectStore(store).getAllKeys());

const DATABASES = [
  ['nanoforge-history', 'contexts'],
  ['nanoforge-code-editor', 'unsaved'],
] as const;

describe('keepBrowserDataOf', () => {
  afterEach(async () => {
    for (const [name] of DATABASES) await done(indexedDB.deleteDatabase(name));
  });

  it.each(DATABASES)('keeps only the keys of one user in %s', async (name, store) => {
    const db = await open(name, store);
    const own = ['ada\0gw-1:a.ts', 'ada\0gw-2:é.ts'];
    const others = ['ad\0gw-1:a.ts', 'adam\0gw-1:a.ts', 'bob\0gw-1:a.ts', 'gw-1:a.ts', '0:a.ts'];
    for (const key of [...own, ...others])
      await done(db.transaction(store, 'readwrite').objectStore(store).put(1, key));
    await keepBrowserDataOf('ada\0');
    expect(await keys(db, store)).toEqual(own);
    db.close();
  });

  it('fails when the removal does', async () => {
    const [name, store] = DATABASES[0];
    const db = await open(name, store);
    db.close();
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (this: IDBObjectStore) {
      this.transaction.abort();
      return undefined as never;
    };
    try {
      await expect(keepBrowserDataOf('ada\0')).rejects.toBeDefined();
    } finally {
      IDBObjectStore.prototype.delete = remove;
    }
  });

  it('leaves a database that does not exist to its owner to create', async () => {
    await keepBrowserDataOf('ada\0');
    for (const [name, store] of DATABASES) {
      const db = await open(name, store);
      expect([...db.objectStoreNames]).toEqual([store]);
      db.close();
    }
  });
});
