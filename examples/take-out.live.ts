/**
 * Copy an example out of the repository, as the README beside this file says, and run it there
 * against a devnet. CEREBRAL_NODE_CHECKOUT or DEVNET_BIN names the node.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from 'node:assert/strict';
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
      const [copy = ''] = readdirSync(temporary).filter((name) => name.startsWith('tmp.'));
      ok(existsSync(join(temporary, copy, 'debit-orders/data/shop.db')));
    } finally {
      await readme.close();
    }
  });
});
