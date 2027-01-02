import type { Records } from './store.ts';

/** Records that end with the program, for tests. */
export class MemoryRecords implements Records {
  readonly items = new Map<string, string>();
  getItem = (name: string): string | null => this.items.get(name) ?? null;
  setItem = (name: string, value: string): void => void this.items.set(name, value);
  all = (prefix: string): string[] => [...this.items].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, value]) => value);
}
