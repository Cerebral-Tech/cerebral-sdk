/**
 * Run the README against a devnet, and hold what it says to the chain. See
 * "Test it" there. CEREBRAL_NODE_CHECKOUT or DEVNET_BIN names the node.
 */

import { deepEqual, equal } from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withDevnet } from '@cerebral/sdk/devnet';
import { accountOf } from '../shared/account.ts';
import { Readme } from '../shared/readme-steps.ts';
import { Store } from '../shared/store.ts';

test('the steps of the README pay each round in once and out once', async (t) => {
  const data = mkdtempSync(join(tmpdir(), 'cerebral-savings-pot.'));
  t.after(() => rmSync(data, { recursive: true }));
  // DEVNET_KEEP=1 leaves the devnet's folder, for its logs.
  await withDevnet({ waitSeconds: 300, keepFolder: process.env['DEVNET_KEEP'] === '1' }, async ({ gateway, gatewayUrl }) => {
    const readme = new Readme(import.meta.dirname, { CEREBRAL_GATEWAY: gatewayUrl, EXAMPLE_DATA: data });
    try {
      const run = async (heading: string): Promise<void> => t.diagnostic(`${heading}:\n${await readme.run(heading)}`);
      await run('Set up');
      /** The address of a person, by the key in their file. */
      const addressOf = (name: string): string => {
        const store = new Store(join(data, `${name}.db`));
        const { address } = accountOf(store, 'me');
        store.close();
        return address;
      };
      const people = new Map(['sam', 'ada', 'bob', 'cy'].map((name) => [addressOf(name), name]));
      const baseFee = BigInt((await gateway.getChainParams()).ledger.baseFee);
      /** Every payment of a person's account, the oldest first, read from the chain and not through the app. */
      const paymentsOf = async (person: string): Promise<string[]> => {
        const found: string[] = [];
        for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(addressOf(person), { limit: 5, ...(cursor === undefined ? {} : { cursor }) }))) {
          for (const item of items) {
            const tx = item.type === 'tx' ? await gateway.getTransaction(item.id) : undefined;
            if (tx?.kind === 'instant_payment') found.push(`${people.get(tx.signer) ?? 'other'} to ${people.get(tx.fields.to) ?? 'other'}: ${tx.fields.amount}`);
          }
        }
        return found.reverse().slice(1); // the first is the faucet's
      };
      const balanceOf = async (person: string): Promise<bigint> => BigInt((await gateway.getAccount(addressOf(person))).balance);

      await run('Agree on the terms');
      deepEqual(await paymentsOf('sam'), []);
      deepEqual(readdirSync(data).map((file) => statSync(join(data, file)).mode & 0o777), [0o600, 0o600, 0o600, 0o600]);

      await run('Pay in and pay out');
      const expected = ['ada to sam: 50000', 'bob to sam: 50000'];
      deepEqual(await paymentsOf('sam'), expected);

      await run('What nobody can stop');
      expected.push('cy to sam: 50000', 'sam to other: 1100000', 'other to sam: 1000000', 'sam to ada: 150000');
      deepEqual(await paymentsOf('sam'), expected);
      deepEqual(await Promise.all(['ada', 'bob', 'cy'].map(balanceOf)), [1_100_000n - baseFee, 950_000n - baseFee, 950_000n - baseFee]);

      await run('A late member');
      readme.finish();
      for (const name of ['kim', 'dan', 'eve']) people.set(addressOf(name), name);
      deepEqual(await paymentsOf('kim'), ['dan to kim: 50000', 'eve to kim: 50000', 'kim to dan: 100000', 'dan to kim: 50000', 'eve to kim: 50000', 'kim to eve: 100000']);
      // Each member paid in twice and got it all back once, less the fees.
      for (const name of ['kim', 'dan', 'eve']) equal(await balanceOf(name), 1_000_000n - 2n * baseFee);
    } finally {
      await readme.close();
    }
  });
});
