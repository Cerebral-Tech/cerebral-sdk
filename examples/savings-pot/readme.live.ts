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
  await withDevnet({ waitSeconds: 300 }, async ({ gateway, gatewayUrl }) => {
    const readme = new Readme(import.meta.dirname, { CEREBRAL_GATEWAY: gatewayUrl, EXAMPLE_DATA: data });
    try {
      const run = async (heading: string): Promise<void> => t.diagnostic(`${heading}:\n${await readme.run(heading)}`);
      await run('Set up');
      const people = ['sam', 'ada', 'bob', 'cy'].map((name) => {
        const store = new Store(join(data, `${name}.db`));
        const { address } = accountOf(store, 'me');
        store.close();
        return { name, address };
      });
      const nameOf = (address: string): string => people.find((one) => one.address === address)?.name ?? 'other';
      const baseFee = BigInt((await gateway.getChainParams()).ledger.baseFee);
      /** Every payment between the people, the oldest first, read from the account of sam and not through the app. */
      const payments = async (): Promise<string[]> => {
        const found: string[] = [];
        for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(people[0]?.address as string, { limit: 5, ...(cursor === undefined ? {} : { cursor }) }))) {
          for (const item of items) {
            const tx = item.type === 'tx' ? await gateway.getTransaction(item.id) : undefined;
            if (tx?.kind === 'instant_payment') found.push(`${nameOf(tx.signer)} to ${nameOf(tx.fields.to)}: ${tx.fields.amount}`);
          }
        }
        return found.reverse().slice(1); // the first is the faucet's
      };
      const balances = (): Promise<bigint[]> => Promise.all(people.map(async ({ address }) => BigInt((await gateway.getAccount(address)).balance)));

      await run('Agree on the terms');
      deepEqual(await payments(), []);
      deepEqual(readdirSync(data).map((file) => statSync(join(data, file)).mode & 0o777), [0o600, 0o600, 0o600, 0o600]);

      const into = (...names: string[]): string[] => names.map((name) => `${name} to sam: 50000`);
      const expected = [...into('ada', 'bob', 'cy'), 'sam to ada: 150000'];
      await run('Round 1');
      deepEqual(await payments(), expected);
      const [, ada, bob, cy] = await balances();
      deepEqual([ada, bob, cy], [1_100_000n - baseFee, 950_000n - baseFee, 950_000n - baseFee]);

      expected.push(...into('ada', 'bob', 'cy'), 'sam to bob: 150000');
      await run('A late member');
      deepEqual(await payments(), expected);

      expected.push(...into('ada', 'bob', 'cy'), 'sam to other: 1100000', 'other to sam: 1000000', 'sam to cy: 150000');
      await run('What nobody can stop');
      readme.finish();
      deepEqual(await payments(), expected);
      // Each member paid in three times and got it all back once, less the fees.
      const [sam, ...members] = await balances();
      deepEqual(members, Array(3).fill(1_000_000n - 3n * baseFee));
      equal(sam, 900_000n - 4n * baseFee);
    } finally {
      await readme.close();
    }
  });
});
