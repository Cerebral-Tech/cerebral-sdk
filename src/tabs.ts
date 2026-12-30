/**
 * What the tabs of a browser tell each other of the store they share. Internal.
 *
 * A lock of the browser lets one tab at a time write, and is no promise that
 * the tab reads what the one before it wrote: `localStorage` reaches another
 * process a moment later, which may be after the lock does (Chromium 145 does
 * so). The browser's database is of one mind for every tab. So a tab puts the
 * number of each record it wrote there, and one that reads a record with a
 * lower number knows that it is not the last.
 */

/** The number of the last record written under a name, for every tab. */
export interface Revisions {
  /** 0 for a name that has none. */
  get(name: string): Promise<number>;
  set(name: string, revision: number): Promise<void>;
}

const DATABASE = 'cerebral-sends';
const TABLE = 'revisions';

/** The revisions of this browser, or undefined where there are no tabs to tell. */
export function revisions(): Revisions | undefined {
  const { indexedDB, navigator } = globalThis as { indexedDB?: IDBFactory; navigator?: { locks?: unknown } };
  if (indexedDB === undefined || navigator?.locks === undefined) {
    return undefined;
  }
  /** One transaction of its own connection, so that no tab holds the database from another. */
  const ask = async <T>(mode: IDBTransactionMode, what: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const database = await new Promise<IDBDatabase>((done, fail) => {
      const opening = indexedDB.open(DATABASE, 1);
      opening.onupgradeneeded = () => void opening.result.createObjectStore(TABLE);
      opening.onsuccess = () => done(opening.result);
      opening.onerror = () => fail(opening.error);
      opening.onblocked = () => fail(new Error('the database is held by another version'));
    });
    try {
      return await new Promise<T>((done, fail) => {
        const transaction = database.transaction(TABLE, mode);
        const request = what(transaction.objectStore(TABLE));
        transaction.oncomplete = () => done(request.result);
        transaction.onabort = () => fail(transaction.error);
        transaction.onerror = () => fail(transaction.error);
      });
    } finally {
      database.close();
    }
  };
  return {
    get: async (name) => {
      const revision: unknown = await ask('readonly', (table) => table.get(name));
      return typeof revision === 'number' ? revision : 0;
    },
    set: async (name, revision) => void (await ask('readwrite', (table) => table.put(revision, name))),
  };
}
