import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SendStore } from '@cerebral/sdk';

/**
 * What a program must still know after a crash, in one SQLite file that only
 * its owner can read. `SafeSender` keeps what it signed here (`SendStore`), and
 * the app its own records, so that neither is ever lost without the other.
 *
 * One program has the file at a time. A second one would sign beside the first
 * and pay twice, so it is refused. The system lets go of the file when a
 * program ends, also by `kill -9`.
 */
export class Store implements SendStore {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    this.#db = new DatabaseSync(file);
    try {
      // EXTRA: what was written is on the disk, also after a power cut.
      this.#db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA synchronous = EXTRA; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS items (name TEXT PRIMARY KEY, value TEXT NOT NULL); COMMIT');
    } catch (error) {
      this.#db.close();
      throw String(error).includes('locked') ? new Error(`Another program is using ${file}. Wait until it has ended, or stop it.`) : error;
    }
  }

  getItem(name: string): string | null {
    const row = this.#db.prepare('SELECT value FROM items WHERE name = ?').get(name);
    return row === undefined ? null : String(row['value']);
  }

  setItem(name: string, value: string): void {
    this.#db.prepare('INSERT INTO items VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value').run(name, value);
  }

  /** The values of all items whose name starts with `prefix`, by name. */
  all(prefix: string): string[] {
    const rows = this.#db.prepare('SELECT value FROM items WHERE substr(name, 1, ?) = ? ORDER BY name').all(prefix.length, prefix);
    return rows.map((row) => String(row['value']));
  }

  close(): void {
    this.#db.close();
  }
}

/** What an app needs of a {@link Store}. */
export type Records = Pick<Store, 'getItem' | 'setItem' | 'all'>;
