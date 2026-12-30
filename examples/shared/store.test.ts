import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { Store } from './store.ts';

test('a store keeps what it was given, for its owner alone and for one program at a time', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cerebral-example-store.'));
  try {
    const file = join(folder, 'data', 'shop.db');
    const first = new Store(file);
    first.setItem('order:bob', '1');
    first.setItem('order:ada', '2');
    first.setItem('order_x', '3');
    first.setItem('order:bob', '4');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(folder, 'data')).mode & 0o777).toBe(0o700);
    expect(() => new Store(file)).toThrow('Another program is using');
    first.close();
    const second = new Store(file);
    expect(second.getItem('order:bob')).toBe('4');
    expect(second.getItem('nothing')).toBeNull();
    expect(second.all('order:')).toEqual(['2', '4']);
    second.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
}, 60_000);
