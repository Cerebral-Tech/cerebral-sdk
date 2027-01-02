import { GatewayClient, SafeSender, buildInstantPayment, buildMandateCollect, buildMandateCreate, buildProtectedPayment, buildRefund, type GatewayFetch, type TransactionBuilder } from '@cerebral/sdk';
import { beforeEach, expect, test, vi } from 'vitest';
import { makeAccount, type Account } from '../shared/account.ts';
import { CHAIN_ID, FEE, FakeChain } from '../shared/fake-chain.ts';
import { MemoryRecords } from '../shared/memory-records.ts';
import { agreement, contribute, describe, payOut, readPot, readTerms, type Terms } from './pot.ts';

vi.setConfig({ testTimeout: 60_000 }); // a sender may wait 5 seconds, which is all that a test gets otherwise

const ROUND = 20;
let chain: FakeChain;
let gateway: GatewayClient;
let stores: Record<string, MemoryRecords>;
let terms: Terms;
/** How long a sender waits, in milliseconds: long, so that a busy machine fails no test, and BRIEF where nothing can go through. */
let patience: number;
const BRIEF = 40;

const storeOf = (name: string): MemoryRecords => (stores[name] ??= new MemoryRecords());
const accountFor = (name: string): Account => makeAccount(storeOf(name), 'me');
/** The sender of a program that has just started. It knows what the person's store holds. */
const senderOf = (name: string): SafeSender => {
  const { address, signer } = accountFor(name);
  return new SafeSender({ gateway, chainId: CHAIN_ID, from: address, signer, store: storeOf(name), waitMs: patience, pollMs: 1, settleMs: 1 });
};
const paysIn = (name: string): Promise<string> => contribute(gateway, terms, name, senderOf(name));
const paysOut = (): Promise<string> => payOut(gateway, terms, senderOf('sam'));
const sends = async (from: string, what: string, build: TransactionBuilder): Promise<string> => {
  const outcome = (await senderOf(from).send(what, build)).toJSON() as { outcome: string; txId: string };
  expect(outcome).toMatchObject({ outcome: 'committed' });
  return outcome.txId;
};
const pays = (from: string, to: string, amount: string, what = `${amount} to ${to}`): Promise<string> =>
  sends(from, what, (slot) => buildInstantPayment(CHAIN_ID, { ...slot, to: accountFor(to).address, amount }));
const seen = async (): Promise<string[]> => describe(terms, await readPot(gateway, terms));
/** What each round has: who paid, and whether it is paid out. */
const rounds = async (): Promise<Array<[string, boolean]>> => (await readPot(gateway, terms)).rounds.map(({ paid, paidOut }) => [[...paid.keys()].join(' '), paidOut !== undefined]);
/** Go to the first block of a round. */
const goTo = (round: number): void => chain.block(terms.startsAt + (round - 1) * ROUND - chain.height);

beforeEach(() => {
  chain = new FakeChain();
  gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch: chain.fetch, readRetries: 0 });
  stores = {};
  patience = 5_000;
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
  expect(lines).toContain('other money: 49999 in, from bob: for no round, in block 13');
  expect(lines).toContain(`other money: 50000 in, from ${accountFor('eve').address}, in block 14`);
  expect(lines.at(-1)).toBe("the organiser's account holds 1199999 and must hold 149999: enough");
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
  patience = BRIEF;
  chain.after = (path) => {
    if (path === '/v1/submit_tx') throw new Error('the answer was lost');
  };
  const impatient = async (name: string): Promise<string> => contribute(gateway, terms, name, senderOf(name));
  await expect(impatient('ada')).rejects.toThrow('may still be made (gateway_unreachable). Run the same command again, and pay in no other way.');
  chain.after = () => undefined;
  patience = 5_000;
  chain.block();
  expect(await paysIn('ada')).toMatch(/nothing to pay before/);
  expect(chain.nonce(accountFor('ada').address)).toBe(1);
});

test('only the account that holds the pot pays out, and only a member pays in', async () => {
  await expect(contribute(gateway, terms, 'sam', senderOf('sam'))).rejects.toThrow('sam is no member');
  await expect(contribute(gateway, terms, 'ada', senderOf('bob'))).rejects.toThrow('not the account of ada');
  for (const name of ['ada', 'bob', 'cy']) await paysIn(name);
  await expect(payOut(gateway, terms, senderOf('bob'))).rejects.toThrow('Only the organiser');
  expect(['sam', 'bob'].map((name) => chain.nonce(accountFor(name).address))).toEqual([0, 1]);
  expect(await paysOut()).toMatch(/paid out to ada/);
});

test('what a member paid too much is still theirs: the account must hold it until it is given back', async () => {
  for (const round of [1, 2, 3]) {
    if (round > 1) goTo(round);
    for (const name of ['ada', 'bob', 'cy']) await paysIn(name);
    await paysOut();
  }
  await pays('ada', 'sam', '50000');
  expect(await readPot(gateway, terms)).toMatchObject({ mustHold: 50_000n, other: [{ what: '50000 in, from ada: for no round' }] });
  await pays('sam', 'ada', '50000');
  expect(await readPot(gateway, terms)).toMatchObject({ mustHold: 0n, other: [{}, { what: '50000 out, to ada: given back' }] });
  await pays('sam', 'ada', '50000', 'once more');
  expect(await readPot(gateway, terms)).toMatchObject({ mustHold: 0n, other: [{}, {}, { what: '50000 out, to ada' }] });
});

test('money given back by a refund is given back', async () => {
  const paid = await pays('ada', 'sam', '60000');
  await sends('sam', 'refund', (slot) => buildRefund(CHAIN_ID, { ...slot, to: accountFor('ada').address, amount: '60000', paymentId: paid }));
  expect(await readPot(gateway, terms)).toMatchObject({ mustHold: 0n, other: [{}, { what: '60000 out, to ada, as a refund: given back' }] });
  expect((await seen()).at(-1)).toMatch(/must hold 0: enough$/);
});

test('a refund that a member pays in is for no round, and the account must hold it', async () => {
  const got = await pays('sam', 'ada', '50000');
  await sends('ada', 'refund', (slot) => buildRefund(CHAIN_ID, { ...slot, to: terms.pot, amount: '50000', paymentId: got }));
  expect(await rounds()).toEqual([['', false], ['', false], ['', false]]);
  expect(await readPot(gateway, terms)).toMatchObject({ mustHold: 50_000n, other: [{}, { what: '50000 in, from ada, as a refund: for no round' }] });
});

test('a payout before all have paid is money that the organiser has advanced', async () => {
  await paysIn('ada');
  await pays('sam', 'ada', '150000');
  expect((await seen()).at(-1)).toBe("the organiser's account holds 899000 and must hold 0, since the organiser has advanced 100000: enough");
  await paysIn('bob');
  await paysIn('cy');
  expect((await seen()).at(-1)).toMatch(/must hold 0: enough$/);
});

test('a protected payment of a member is said to count for nothing', async () => {
  await sends('ada', 'protected', (slot) => buildProtectedPayment(CHAIN_ID, { ...slot, to: terms.pot, amount: '50000', windowBlocks: 5 }));
  expect(await rounds()).toEqual([['', false], ['', false], ['', false]]);
  expect(await seen()).toContain('other money: 50000 in, from ada, as a protected payment: counts for nothing here, in block 11');
});

/** A gateway by which a stranger pays 1 into the pot each time its history is read. */
function withStranger(most: number): { reads: Map<string, number> } {
  const reads = new Map<string, number>();
  const honest = gateway;
  let paid = 0;
  const fetch: GatewayFetch = async (url, init) => {
    const { pathname } = new URL(url);
    reads.set(pathname, (reads.get(pathname) ?? 0) + 1);
    if (pathname.endsWith('/history') && paid < most) {
      paid += 1;
      const mine = gateway;
      gateway = honest;
      await pays('eve', 'sam', '1', `dust ${paid}`);
      gateway = mine;
    }
    return chain.fetch(url, init);
  };
  gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch, readRetries: 0 });
  return { reads };
}

test('a stranger who keeps paying in keeps nobody from looking and paying, and no transaction is read twice', async () => {
  await paysIn('ada');
  await paysIn('bob');
  const { reads } = withStranger(100);
  const lines = await seen();
  expect(lines.at(-2)).toBe('Payments kept coming in while this was read, so the next line may be a few blocks behind.');
  expect(lines).toContain('  bob: paid in block 12');
  for (const [path, times] of reads) if (path.startsWith('/v1/tx/')) expect(times).toBe(1);
  expect(await paysIn('cy')).toMatch(/^cy paid 50000 for round 1/);
  expect(await paysOut()).toMatch(/^round 1: 150000 paid out to ada/);
}, 20_000);

test('a few payments that come while the pot is read are all in what is shown', async () => {
  withStranger(3);
  const pot = await readPot(gateway, terms);
  expect(pot).toMatchObject({ isMoving: false, holds: 1_000_003n });
  expect(pot.other).toHaveLength(3);
});

test('a mandate that lets the organiser collect is no danger to the pot and no warning', async () => {
  await sends('eve', 'mandate', (slot) => buildMandateCreate(CHAIN_ID, { ...slot, payee: terms.pot, capPerPeriod: '5', periodBlocks: 5, termBlocks: 50 }));
  expect((await seen()).filter((line) => line.startsWith('WARNING'))).toEqual([]);
});

test('terms from a file are taken only when each value is of its kind', () => {
  const read = (change: object): Terms => readTerms(JSON.stringify({ ...terms, ...change }));
  expect(read({})).toEqual(terms);
  const [ada, bob] = terms.members as [Terms['members'][number], Terms['members'][number]];
  for (const change of [
    { contribution: 50_000 }, { contribution: '050000' }, { contribution: '0' }, { contribution: '-1' }, { roundBlocks: '20' }, { roundBlocks: 0 }, { startsAt: '11' }, { startsAt: 1.5 },
    { pot: 5 }, { pot: 'ab' }, { pot: terms.pot.toUpperCase().replace('00', '0X') }, { chainId: 7 }, { members: [] }, { members: 'ada' }, { members: [{ name: 'ada' }] }, { members: [null] },
    { members: [{ ...ada, name: 'round 1 is for bob' }, bob] }, { members: [ada, { ...bob, name: 'ada' }] }, { members: [ada, { ...ada, name: 'eve' }] }, { members: [ada, { name: 'sam', address: terms.pot }] },
  ]) expect(() => read(change), JSON.stringify(change)).toThrow();
  expect(() => readTerms('null')).toThrow();
  // What nobody agreed on is not kept.
  expect(read({ note: 'x' })).toEqual(terms);
});

test('one payment for two rounds is for no round, and is shown', async () => {
  await pays('ada', 'sam', '100000');
  expect(await rounds()).toEqual([['', false], ['', false], ['', false]]);
  expect(await seen()).toContain('other money: 100000 in, from ada: for no round, in block 11');
});

test('money that leaves by a mandate or a protected payment is shown with its amount and who gets it', async () => {
  const { address: eve } = accountFor('eve');
  for (const name of ['ada', 'bob', 'cy']) await paysIn(name);
  const mandateId = await sends('sam', 'mandate', (slot) => buildMandateCreate(CHAIN_ID, { ...slot, payee: eve, capPerPeriod: '900000', periodBlocks: 10, termBlocks: 1_000 }));
  await sends('eve', 'collect', (slot) => buildMandateCollect(CHAIN_ID, { ...slot, mandateId, amount: '900000' }));
  await sends('sam', 'protected', (slot) => buildProtectedPayment(CHAIN_ID, { ...slot, to: accountFor('bob').address, amount: '70000', windowBlocks: 5 }));
  const lines = await seen();
  expect(lines).toContain(`other money: a mandate that lets ${eve} collect, in block 14`);
  expect(lines).toContain(`other money: 900000 out, to ${eve}, by a mandate, in block 15`);
  expect(lines).toContain('other money: 70000 out, to bob, as a protected payment, in block 16');
  expect(lines.at(-1)).toMatch(/must hold 150000: enough|SHORT BY/);
});

test('a mandate that the organiser signed before the pot was opened is shown while it is in effect', async () => {
  const { address: eve } = accountFor('eve');
  await sends('sam', 'mandate', (slot) => buildMandateCreate(CHAIN_ID, { ...slot, payee: eve, capPerPeriod: '900000', periodBlocks: 10, termBlocks: 30 }));
  terms = { ...terms, startsAt: chain.height + 1 };
  const warning = `WARNING: ${eve} may collect up to 900000 from this account every 10 blocks, until block 41`;
  expect(await seen()).toContain(warning);
  chain.block(40);
  expect(await seen()).not.toContain(warning);
});

test('what was agreed names the account, the terms and the members in their order, so that two copies can be compared', () => {
  const lines = agreement(terms);
  expect(lines).toEqual([
    `the pot is the account ${terms.pot}`,
    '50000 from each member in each round, 3 rounds of 20 blocks from block 11',
    ...['ada', 'bob', 'cy'].map((name, i) => `round ${i + 1} is for ${name}, ${accountFor(name).address}`),
  ]);
  expect(agreement({ ...terms, members: [...terms.members].reverse() })).not.toEqual(lines);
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
    patience = BRIEF;
    await run().catch(() => undefined);
    patience = 5_000;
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
