/**
 * Run the README against a devnet, and hold what it says to the chain. See
 * "Test it" there. CEREBRAL_NODE_CHECKOUT or DEVNET_BIN names the node.
 */

import { deepEqual, equal, fail, match, ok } from 'node:assert/strict';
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
  await withDevnet({ waitSeconds: 300 }, async ({ gateway, gatewayUrl }) => {
    const readme = new Readme(import.meta.dirname, { CEREBRAL_GATEWAY: gatewayUrl, EXAMPLE_DATA: data });
    try {
      const run = async (heading: string): Promise<string> => {
        const printed = await readme.run(heading);
        t.diagnostic(`${heading}:\n${printed}`);
        return printed;
      };
      await run('Set up');
      await run('Sign the mandates');
      const shop = await run('Collect').then(async (printed) => {
        const [id = ''] = /[0-9a-f]{64}/.exec(printed) ?? [];
        const collection = await gateway.getTransaction(id);
        return collection.kind === 'unknown' ? fail('not a collection') : collection.signer;
      });
      const mandates = async (): Promise<Gateway.MandateRecord[]> => {
        const ids: string[] = [];
        for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(shop, { cursor }))) {
          ids.push(...items.flatMap((item) => (item.type === 'tx' && item.kind === 'mandate_create' ? [item.id] : [])));
        }
        return Promise.all(ids.reverse().map((id) => gateway.getMandate(id))); // ada's first
      };
      /** For each mandate, the amounts that the chain collected. */
      const collected = async (): Promise<string[][]> => (await mandates()).map(({ collections }) => collections.map(({ amount }) => amount));
      const once = '20000';
      deepEqual(await collected(), [[once], [once]]);
      equal(statSync(join(data, 'shop.db')).mode & 0o777, 0o600);

      const short = await run('A customer without funds');
      match(short, /^bob: period 2 collected/m);
      for (const amounts of await collected()) ok(amounts.length >= 2); // on a slow day period 3 has begun
      await run('Stop it in the middle');
      deepEqual(await collected(), [[once, once, once], [once, once, once]]);
      await run('A mandate that ends');
      readme.finish();

      const all = await mandates();
      deepEqual(all.map(({ state, collections }) => [state, collections.length]), [['expired', 3], ['cancelled', 3]]);
      // No collection beyond the cap of its period, and each instalment of its own transaction.
      for (const { capPerPeriod, createdAt, periodBlocks, collections } of all) {
        const inPeriod = new Map<number, bigint>();
        for (const { height, amount } of collections) {
          const period = Math.floor((height - createdAt) / periodBlocks);
          inPeriod.set(period, (inPeriod.get(period) ?? 0n) + BigInt(amount));
        }
        for (const sum of inPeriod.values()) equal(sum <= BigInt(capPerPeriod), true);
      }
      // The shop sent the six collections and nothing else, and has their money less the fees.
      const { baseFee } = (await gateway.getChainParams()).ledger;
      const { nonce, balance } = await gateway.getAccount(shop);
      deepEqual([nonce, BigInt(balance)], [6, 1_000_000n + 6n * (20_000n - BigInt(baseFee))]);
    } finally {
      await readme.close();
    }
  });
});
