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

/** What every tab knows of the record that was written last under a name. */
export interface Last {
  /** Its number, 0 for a name that has none. */
  rev: number;
  /** One above the highest nonce at which anything of it may have left the device. An earlier version of the SDK did not note it. */
  below?: number;
}

export interface Revisions {
  get(name: string): Promise<Last>;
  /** Note the last record. A lower number than the one that is there changes nothing. */
  set(name: string, last: Last): Promise<void>;
}

/** How long the database has to answer. A browser that never does would hold every payment up. */
const ANSWER_MS = 3_000;
const DATABASE = 'cerebral-sends';
const TABLE = 'revisions';

/**
 * The revisions of this browser, or undefined where there are no tabs: in Node,
 * which has locks from version 24 on, and in React Native. A browser that has
 * locks and no database lets tabs share a store and tell each other nothing, so
 * there every question fails.
 */
export function revisions(answerMs = ANSWER_MS): Revisions | undefined {
  const world = globalThis as { indexedDB?: IDBFactory; navigator?: { locks?: unknown } };
  const { indexedDB } = world;
  if (world.navigator?.locks === undefined) {
    return undefined;
  }
  if (indexedDB === undefined) {
    const none = async (): Promise<never> => Promise.reject(new Error('this browser has locks and no database'));
    return 'document' in world || 'WorkerGlobalScope' in world ? { get: none, set: none } : undefined;
  }
  /** One transaction of its own connection, so that no tab holds the database from another. */
  const asked = async <T>(mode: IDBTransactionMode, what: (table: IDBObjectStore) => IDBRequest<T>, isLate: () => boolean): Promise<T> => {
    const database = await new Promise<IDBDatabase>((done, fail) => {
      const opening = indexedDB.open(DATABASE, 1);
      opening.onupgradeneeded = () => void opening.result.createObjectStore(TABLE);
      opening.onsuccess = () => {
        if (isLate()) {
          opening.result.close(); // nobody waits for it any more
        } else {
          done(opening.result);
        }
      };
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
  const ask = async <T>(mode: IDBTransactionMode, what: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = new Promise<never>((_, fail) => {
      timer = setTimeout(() => {
        late = true;
        fail(new Error(`the database gave no answer in ${answerMs} ms`));
      }, answerMs);
    });
    try {
      return await Promise.race([asked(mode, what, () => late), end]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    get: async (name) => lastOf(await ask<unknown>('readonly', (table) => table.get(name))),
    set: async (name, last) =>
      void (await ask<unknown>('readwrite', (table) => {
        const before = table.get(name);
        before.onsuccess = () => {
          if (lastOf(before.result).rev <= last.rev) {
            table.put(last, name);
          }
        };
        return before;
      })),
  };
}

/** What the database holds of a name. An earlier version of the SDK kept the number alone. */
function lastOf(kept: unknown): Last {
  if (kept === undefined) {
    return { rev: 0 };
  }
  const { rev, below } = typeof kept === 'number' ? { rev: kept, below: undefined } : ((kept ?? {}) as Partial<Last>);
  const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
  if (rev === undefined || !isCount(rev) || (below !== undefined && !isCount(below))) {
    throw new Error('what the database holds does not read');
  }
  return below === undefined ? { rev } : { rev, below };
}
