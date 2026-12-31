/**
 * Run the README against a devnet, and hold what it says to the chain. See
 * "Test it" there. CEREBRAL_NODE_CHECKOUT or DEVNET_BIN names the node.
 */

import { deepEqual, equal, fail, ok } from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Gateway } from '@cerebral/sdk';
import { withDevnet } from '@cerebral/sdk/devnet';
import { Readme } from '../shared/readme-steps.ts';

test('the steps of the README collect each instalment once', async (t) => {
  const data = mkdtempSync(join(tmpdir(), 'cerebral-debit-orders.'));
  t.after(() => rmSync(data, { recursive: true }));
  // DEVNET_KEEP=1 leaves the devnet's folder, for its logs.
  await withDevnet({ waitSeconds: 300, keepFolder: process.env['DEVNET_KEEP'] === '1' }, async ({ gateway, gatewayUrl }) => {
    const readme = new Readme(import.meta.dirname, { CEREBRAL_GATEWAY: gatewayUrl, EXAMPLE_DATA: data });
    try {
      const run = async (heading: string): Promise<string> => {
        const printed = await readme.run(heading);
        t.diagnostic(`${heading}:\n${printed}`);
        return printed;
      };
      await run('Set up');
      await run('Sign a mandate');
      const printed = await run('Collect');
      const [id = ''] = /[0-9a-f]{64}/.exec(printed) ?? [];
      const collection = await gateway.getTransaction(id);
      const shop = collection.kind === 'unknown' ? fail('not a collection') : collection.signer;
      const mandates = async (): Promise<Gateway.MandateRecord[]> => {
        const ids: string[] = [];
        for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(shop, { cursor }))) {
          ids.push(...items.flatMap((item) => (item.type === 'tx' && item.kind === 'mandate_create' ? [item.id] : [])));
        }
        return Promise.all(ids.reverse().map((one) => gateway.getMandate(one)));
      };
      /** For each mandate, in the order they were signed, the amounts that the chain collected. */
      const collected = async (): Promise<string[][]> => (await mandates()).map(({ collections }) => collections.map(({ amount }) => amount));
      const once = '20000';
      deepEqual(await collected(), [[once]]);
      equal(statSync(join(data, 'shop.db')).mode & 0o777, 0o600);
      await run('A customer without funds');
      deepEqual(await collected(), [[once], [once]]);
      await run('Period after period, and killed in the middle');
      deepEqual(await collected(), [[once], [once], [once, once, once]]);
      await run('A mandate that ends');
      readme.finish();

      const all = await mandates();
      deepEqual(all.map(({ state, collections }) => [state, collections.length]), [['active', 1], ['cancelled', 1], ['expired', 3]]);
      // No collection beyond the cap of its period.
      for (const { capPerPeriod, createdAt, periodBlocks, collections } of all) {
        const inPeriod = new Map<number, bigint>();
        for (const { height, amount } of collections) {
          const period = Math.floor((height - createdAt) / periodBlocks);
          inPeriod.set(period, (inPeriod.get(period) ?? 0n) + BigInt(amount));
        }
        for (const sum of inPeriod.values()) ok(sum <= BigInt(capPerPeriod));
      }
      // The shop sent the five collections and nothing else, and has their money less the fees.
      const { baseFee } = (await gateway.getChainParams()).ledger;
      const { nonce, balance } = await gateway.getAccount(shop);
      deepEqual([nonce, BigInt(balance)], [5, 1_000_000n + 5n * (20_000n - BigInt(baseFee))]);
    } finally {
      await readme.close();
    }
  });
});
