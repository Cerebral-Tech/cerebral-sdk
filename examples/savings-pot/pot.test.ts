import { GatewayClient, SafeSender, buildInstantPayment } from '@cerebral/sdk';
import { beforeEach, expect, test } from 'vitest';
import { makeAccount, type Account } from '../shared/account.ts';
import { CHAIN_ID, FEE, FakeChain } from '../shared/fake-chain.ts';
import { MemoryRecords } from '../shared/memory-records.ts';
import { contribute, describe, payOut, readPot, type Terms } from './pot.ts';

const ROUND = 20;
let chain: FakeChain;
let gateway: GatewayClient;
let stores: Record<string, MemoryRecords>;
let terms: Terms;

const storeOf = (name: string): MemoryRecords => (stores[name] ??= new MemoryRecords());
const accountFor = (name: string): Account => makeAccount(storeOf(name), 'me');
/** The sender of a program that has just started. It knows what the person's store holds. */
const senderOf = (name: string): SafeSender => {
  const { address, signer } = accountFor(name);
  return new SafeSender({ gateway, chainId: CHAIN_ID, from: address, signer, store: storeOf(name), waitMs: 40, pollMs: 1, settleMs: 1 });
};
const paysIn = (name: string): Promise<string> => contribute(gateway, terms, name, senderOf(name));
const paysOut = (): Promise<string> => payOut(gateway, terms, senderOf('sam'));
const pays = async (from: string, to: string, amount: string, what = `${amount} to ${to}`): Promise<void> => {
  const outcome = await senderOf(from).send(what, (slot) => buildInstantPayment(CHAIN_ID, { ...slot, to: accountFor(to).address, amount }));
  expect(outcome.toJSON()).toMatchObject({ outcome: 'committed' });
};
const seen = async (): Promise<string[]> => describe(terms, await readPot(gateway, terms));
/** What each round has: who paid, and whether it is paid out. */
const rounds = async (): Promise<Array<[string, boolean]>> => (await readPot(gateway, terms)).rounds.map(({ paid, paidOut }) => [[...paid.keys()].join(' '), paidOut !== undefined]);
/** Go to the first block of a round. */
const goTo = (round: number): void => chain.block(terms.startsAt + (round - 1) * ROUND - chain.height);

beforeEach(() => {
  chain = new FakeChain();
  gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch: chain.fetch, readRetries: 0 });
  stores = {};
  for (const name of ['sam', 'ada', 'bob', 'cy', 'eve']) chain.balances.set(accountFor(name).address, 1_000_000n);
  terms = {
    chainId: CHAIN_ID, pot: accountFor('sam').address, contribution: '50000', startsAt: chain.height + 1, roundBlocks: ROUND,
    members: ['ada', 'bob', 'cy'].map((name) => ({ name, address: accountFor(name).address })),
  };
});

test('each member pays once in each round, and one is paid out', async () => {
  for (const [i, receiver] of ['ada', 'bob', 'cy'].entries()) {
    if (i > 0) goTo(i + 1);
    expect(await paysOut()).toBe(`round ${i + 1} is not paid out: it waits for ada, bob, cy`);
    for (const name of ['ada', 'bob', 'cy']) expect(await paysIn(name)).toMatch(new RegExp(`^${name} paid 50000 for round ${i + 1} in block \\d+$`));
    expect(await paysIn('ada')).toMatch(i < 2 ? /^ada has nothing to pay before block \d+$/ : /^ada has paid for every round$/);
    expect(await paysOut()).toMatch(new RegExp(`^round ${i + 1}: 150000 paid out to ${receiver} in block \\d+$`));
    expect(await readPot(gateway, terms)).toMatchObject({ mustHold: 0n, other: [] });
  }
  expect(await paysOut()).toBe('every round is paid out');
  for (const name of ['ada', 'bob', 'cy']) expect(chain.balance(accountFor(name).address)).toBe(1_000_000n - 3n * FEE);
  expect(chain.balance(terms.pot)).toBe(1_000_000n - 3n * FEE);
});

test('shows who has paid, who has not, and who is late', async () => {
  await paysIn('ada');
  await paysIn('bob');
  expect(await seen()).toEqual([
    'round 1, for ada: not paid out', '  ada: paid in block 11', '  bob: paid in block 12', '  cy: not paid', "the organiser's account holds 1100000 and must hold 100000: enough",
  ]);
  goTo(2);
  chain.height -= 2; // the next block is still one of round 1
  expect(await seen()).toContain('  cy: not paid');
  chain.block();
  expect((await seen()).slice(3, 8)).toEqual(['  cy: not paid, LATE', 'round 2, for bob: not paid out', '  ada: not paid', '  bob: not paid', '  cy: not paid']);
  await paysIn('cy');
  expect(await seen()).toContain(`  cy: paid in block ${chain.height}, LATE`);
  expect(await rounds()).toEqual([['ada bob cy', false], ['', false], ['', false]]);
});

test('a payment counts once, and one that was made twice is for the next round', async () => {
  await paysIn('ada');
  await pays('ada', 'sam', '50000'); // by another app
  expect(await rounds()).toEqual([['ada', false], ['ada', false], ['', false]]);
  await pays('bob', 'sam', '49999');
  await pays('eve', 'sam', '50000');
  expect(await rounds()).toEqual([['ada', false], ['ada', false], ['', false]]);
  const lines = await seen();
  expect(lines).toContain('other money: 49999 in, from bob, in block 13');
  expect(lines).toContain(`other money: 50000 in, from ${accountFor('eve').address}, in block 14`);
  expect(lines.at(-1)).toBe("the organiser's account holds 1199999 and must hold 100000: enough");
});

test('money that the organiser takes is shown, and is no payout', async () => {
  for (const name of ['ada', 'bob', 'cy']) await paysIn(name);
  await pays('sam', 'eve', '150000');
  await pays('sam', 'bob', '150000'); // it is ada's turn
  await pays('sam', 'ada', '149999');
  expect(await rounds()).toEqual([['ada bob cy', false], ['', false], ['', false]]);
  await pays('sam', 'eve', '600000');
  const lines = await seen();
  expect(lines).toContain('other money: 150000 out, to bob, in block 15');
  expect(lines.at(-1)).toBe("the organiser's account holds 96001 and must hold 150000: SHORT BY 53999");
  const sent = chain.nonce(terms.pot);
  expect(await paysOut()).toBe("round 1 is not paid out: that takes 151000 with the fee, and the organiser's account holds 96001");
  expect(chain.nonce(terms.pot)).toBe(sent);
});

test('what was paid before the pot was opened does not count', async () => {
  await pays('ada', 'sam', '50000');
  terms = { ...terms, startsAt: chain.height + 1 };
  expect(await rounds()).toEqual([['', false], ['', false], ['', false]]);
  expect((await readPot(gateway, terms)).mustHold).toBe(0n);
});

test('an answer that is lost is no failure: run again, it is the same payment', async () => {
  chain.auto = false;
  chain.after = (path) => {
    if (path === '/v1/submit_tx') throw new Error('the answer was lost');
  };
  const impatient = async (name: string): Promise<string> => contribute(gateway, terms, name, senderOf(name));
  await expect(impatient('ada')).rejects.toThrow('may still be made (gateway_unreachable). Run the same command again, and pay in no other way.');
  chain.after = () => undefined;
  chain.block();
  expect(await paysIn('ada')).toMatch(/nothing to pay before/);
  expect(chain.nonce(accountFor('ada').address)).toBe(1);
});

test('who lost their records, and not their key, does not pay a round again', async () => {
  for (const name of ['ada', 'bob', 'cy']) await paysIn(name);
  await paysOut();
  stores['ada'] = keepOf(storeOf('ada'));
  stores['sam'] = keepOf(storeOf('sam'));
  expect(await paysIn('ada')).toMatch(/nothing to pay before/);
  expect(await paysOut()).toMatch(/^round 2 is not paid out/);
  expect([chain.nonce(accountFor('ada').address), chain.nonce(terms.pot)]).toEqual([1, 1]);
});

test('killed at any step and started again, each round is paid in once and out once', async () => {
  const kill = async (dies: number, late: boolean, name: string, run: () => Promise<string>): Promise<boolean> => {
    let step = 0;
    const count = (isLate: boolean): void => {
      if (!isLate) step += 1;
      if (step > dies || (step === dies && isLate === late)) throw new Error('killed');
    };
    const store = storeOf(name);
    const { setItem } = store;
    chain.before = () => count(false);
    chain.after = () => count(true);
    store.setItem = (item, value) => {
      count(false);
      setItem(item, value);
      count(true);
    };
    await run().catch(() => undefined);
    chain.before = chain.after = () => undefined;
    store.setItem = setItem;
    return step < dies;
  };
  let pots = 0;
  for (const late of [false, true]) {
    for (let dies = 1, whole = false; !whole; dies += 1) {
      // A new pot of one member and one round each time, and the same people with what their stores hold.
      stores['ada'] = keepOf(storeOf('ada'));
      stores['sam'] = keepOf(storeOf('sam'));
      chain.balances.set(accountFor('ada').address, 1_000_000n);
      chain.balances.set(terms.pot, 1_000_000n);
      terms = { ...terms, startsAt: chain.height + 1, members: [{ name: 'ada', address: accountFor('ada').address }] };
      const paidIn = await kill(dies, late, 'ada', () => paysIn('ada'));
      await paysIn('ada');
      const paidOut = await kill(dies, late, 'sam', paysOut);
      await paysOut();
      pots += 1;
      const where = `killed at step ${dies}, ${late ? 'after' : 'before'} it`;
      expect(chain.nonce(accountFor('ada').address), where).toBe(pots);
      expect(chain.nonce(terms.pot), where).toBe(pots);
      expect(await rounds(), where).toEqual([['ada', true]]);
      whole = paidIn && paidOut;
      expect(dies).toBeLessThan(200);
    }
  }
  expect(pots).toBeGreaterThan(20);
}, 60_000);

/** A store with the person's account and nothing of an earlier pot. */
function keepOf(store: MemoryRecords): MemoryRecords {
  const kept = new MemoryRecords();
  kept.setItem('key:me', store.getItem('key:me') as string);
  return kept;
}
