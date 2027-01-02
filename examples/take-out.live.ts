/**
 * Copy an example out of the repository, as the README beside this file says, and run it there
 * against a devnet. CEREBRAL_NODE_CHECKOUT or DEVNET_BIN names the node.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { withDevnet } from '@cerebral/sdk/devnet';
import { Readme } from './shared/readme-steps.ts';

test('an example runs in a folder of its own', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'cerebral-take-out.'));
  t.after(() => rmSync(temporary, { recursive: true }));
  await withDevnet({ waitSeconds: 300 }, async ({ gatewayUrl }) => {
    const readme = new Readme(import.meta.dirname, { CEREBRAL_GATEWAY: gatewayUrl, TMPDIR: temporary });
    try {
      await readme.run('Take an example out');
      readme.finish();
      const [made = ''] = readdirSync(temporary).filter((name) => name.startsWith('tmp.'));
      const copy = join(temporary, made, 'my-shop');
      ok(existsSync(join(copy, 'debit-orders/data/shop.db')));
      // Its tests that need no network run with it.
      match(execFileSync('npm', ['run', 'test:offline'], { cwd: copy, encoding: 'utf8' }), /Tests .*\d+ passed/);
      // Git leaves the keys out.
      execFileSync('git', ['init', '--quiet'], { cwd: copy });
      const seen = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: copy, encoding: 'utf8' });
      match(seen, /debit-orders\/collector\.ts/);
      doesNotMatch(seen, /data\/|node_modules/);
    } finally {
      await readme.close();
    }
  });
});

test('a folder that is there is left as it is', (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'cerebral-take-out.'));
  t.after(() => rmSync(temporary, { recursive: true }));
  const mine = join(temporary, 'mine');
  mkdirSync(join(mine, 'data'), { recursive: true });
  for (const file of ['package.json', 'data/mine', 'mine.test.ts']) writeFileSync(join(mine, file), 'mine');
  const script = join(import.meta.dirname, 'take-out.sh');
  for (const to of [mine, join(temporary, 'no', 'such'), '']) equal(spawnSync(script, ['debit-orders', to]).status, 1);
  for (const file of ['package.json', 'data/mine', 'mine.test.ts']) equal(readFileSync(join(mine, file), 'utf8'), 'mine');
  equal(readdirSync(mine).length, 3);
  equal(existsSync(join(temporary, 'no')), false);
  equal(spawnSync(script, ['../src', join(temporary, 'new')]).status, 2);
  equal(existsSync(join(temporary, 'new')), false);
});
