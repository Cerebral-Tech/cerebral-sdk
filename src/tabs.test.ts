import { afterEach, describe, expect, it } from 'vitest';
import { revisions } from './tabs.js';

/** As much of a browser's database as the adapter uses, one for every tab. */
function database(answers = true) {
  const kept = new Map<string, unknown>();
  let open = 0;
  const later = (work: () => void): void => void setTimeout(work, 1);
  const table = (transaction: any) => ({
    get: (name: string) => {
      const request: any = {};
      later(() => {
        request.result = kept.get(name);
        transaction.writes = 0;
        request.onsuccess?.();
        if (transaction.writes === 0) transaction.oncomplete();
      });
      return request;
    },
    put: (value: unknown, name: string) => {
      const request: any = {};
      transaction.writes += 1;
      later(() => (kept.set(name, structuredClone(value)), transaction.oncomplete()));
      return request;
    },
  });
  return {
    kept,
    left: () => open,
    open: () => {
      const opening: any = {};
      const one = {
        createObjectStore: () => undefined,
        close: () => (open -= 1),
        transaction: () => {
          const transaction: any = { objectStore: () => table(transaction) };
          return transaction;
        },
      };
      if (answers) later(() => ((open += 1), (opening.result = one), opening.onsuccess()));
      return opening;
    },
  };
}
const world = globalThis as Record<string, unknown>;
const set = (indexedDB: unknown, locks: unknown, document?: unknown): void => {
  world['indexedDB'] = indexedDB;
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
  if (document !== undefined) world['document'] = document;
};

describe('what tabs tell each other', () => {
  afterEach(() => {
    delete world['indexedDB'];
    delete world['document'];
    delete (globalThis.navigator as { locks?: unknown }).locks;
  });

  it('is what the last one wrote, by name, for a tab that starts later', async () => {
    const shared = database();
    set(shared, {}, {});
    expect(await revisions()?.get('a')).toEqual({ rev: 0 });
    await revisions()?.set('a', { rev: 7, below: 3 });
    await revisions()?.set('b', { rev: 1, below: 0 });
    expect(await revisions()?.get('a')).toEqual({ rev: 7, below: 3 });
    expect(await revisions()?.get('b')).toEqual({ rev: 1, below: 0 });
    expect(shared.left()).toBe(0); // no connection stays open
  });

  it('never goes back to a lower number, which a tab writes that comes late', async () => {
    set(database(), {}, {});
    await revisions()?.set('a', { rev: 7, below: 3 });
    await revisions()?.set('a', { rev: 6, below: 2 });
    expect(await revisions()?.get('a')).toEqual({ rev: 7, below: 3 });
    await revisions()?.set('a', { rev: 7, below: 4 });
    expect(await revisions()?.get('a')).toEqual({ rev: 7, below: 4 });
  });

  it('reads what an earlier version kept, a number alone', async () => {
    const shared = database();
    shared.kept.set('a', 9);
    set(shared, {}, {});
    expect(await revisions()?.get('a')).toEqual({ rev: 9 });
    for (const wrong of ['x', null, { rev: -1 }, { rev: 'x' }]) {
      shared.kept.set('a', wrong);
      await expect(revisions()?.get('a')).rejects.toThrow('does not read');
    }
  });

  it('fails when the database gives no answer in time', async () => {
    set(database(false), {}, {});
    await expect(revisions(20)?.get('a')).rejects.toThrow('no answer');
    await expect(revisions(20)?.set('a', { rev: 1, below: 0 })).rejects.toThrow('no answer');
  });

  it('fails in a browser that has locks and no database, and is not asked where there are no tabs', async () => {
    set(undefined, {}, {});
    await expect(revisions()?.get('a')).rejects.toThrow('no database');
    set(undefined, {});
    delete world['document'];
    expect(revisions()).toBeUndefined(); // Node from 24 on has locks
    set(undefined, undefined);
    expect(revisions()).toBeUndefined(); // React Native
  });
});
