import { GatewayClient, SafeSender, buildMandateCancel, buildMandateCreate, type TransactionBuilder } from '@cerebral/sdk';
import { beforeEach, expect, test } from 'vitest';
import { accountOf, type Account } from '../shared/account.ts';
import { CHAIN_ID, FakeChain, FEE } from '../shared/fake-chain.ts';
import { MemoryRecords } from '../shared/memory-records.ts';
import type { Records } from '../shared/store.ts';
import { Collector, lastPeriod, unpaid, type Order } from './collector.ts';

const PERIOD = 20;
let store: MemoryRecords;
let chain: FakeChain;
let gateway: GatewayClient;
let shop: Account;
let spare: Account;
let said: string[];

beforeEach(() => {
  store = new MemoryRecords();
  chain = new FakeChain();
  gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch: chain.fetch, readRetries: 0 });
  shop = accountOf(store, 'shop');
  spare = accountOf(store, 'spare');
  chain.balances.set(shop.address, 100_000n);
  said = [];
});

const senderFor = ({ address, signer }: Account, records: Records = store): SafeSender =>
  new SafeSender({ gateway, chainId: CHAIN_ID, from: address, signer, store: records, waitMs: 40, pollMs: 1, settleMs: 1 });
/** The merchant's program as it is after a start: it knows what the store holds and nothing more. */
const start = (records: Records = store): Collector =>
  new Collector({ net: { gateway, chainId: CHAIN_ID }, store: records, shop: shop.address, sender: senderFor(shop, records), spare: spare.address, say: (line) => said.push(line) });

const send = async (from: Account, name: string, build: TransactionBuilder): Promise<string> => (await senderFor(from).send(name, build)).match({
  committed: ({ txId }) => txId, unknown: () => expect.unreachable(), refused: () => expect.unreachable(), cannotCommit: () => expect.unreachable(), replaced: () => expect.unreachable(),
});
async function customer(name: string, { balance = 1_000_000n, cap = '40000', term = 5 * PERIOD } = {}): Promise<{ account: Account; mandateId: string }> {
  const account = accountOf(store, name);
  chain.balances.set(account.address, balance + FEE);
  const mandateId = await send(account, `mandate of ${name}`, (slot) => buildMandateCreate(CHAIN_ID, { ...slot, payee: shop.address, capPerPeriod: cap, periodBlocks: PERIOD, termBlocks: term }));
  return { account, mandateId };
}
const collections = (mandateId: string): number[] => (chain.mandates.get(mandateId)?.collections ?? []).map(({ height }) => height).reverse();
const orderOf = (name: string): Order => start().orders().find((order) => order.customer === name) as Order;
const paidPeriods = (name: string): number[] => orderOf(name).paid.map(({ period }) => period);

test('an instalment is collected once in each period, however often it is asked for', async () => {
  const { mandateId, account } = await customer('ada');
  await start().add('ada', mandateId, '20000');
  for (let period = 1; period <= 3; period += 1) {
    expect(await start().collectDue()).toBe(true);
    expect(await start().collectDue()).toBe(true);
    expect(paidPeriods('ada')).toEqual(Array.from({ length: period }, (_, i) => i + 1));
    chain.block(PERIOD);
  }
  expect(collections(mandateId)).toHaveLength(3);
  expect(chain.balance(account.address)).toBe(1_000_000n - 60_000n);
});

test('a period begins at its first block and ends with the mandate', () => {
  const order = { createdAt: 100, periodBlocks: 20, expiresAt: 160, paid: [] } as unknown as Order;
  expect([100, 119, 120, 139, 140, 159, 160, 500].map((height) => lastPeriod(order, height))).toEqual([1, 1, 2, 2, 3, 3, 3, 3]);
  // Cancelled in the block in which a period would begin: that period is not owed.
  expect(lastPeriod({ ...order, endedAt: 140 }, 500)).toBe(2);
  expect(lastPeriod({ ...order, endedAt: 141 }, 500)).toBe(3);
  expect(unpaid(order, 145)).toEqual([3, 1, 2]);
  expect(unpaid({ ...order, paid: [{ period: 3, txId: '', height: 0 }] }, 145)).toEqual([1, 2]);
});

test('a mandate is taken on only as the chain has it', async () => {
  const { mandateId } = await customer('ada');
  await expect(start().add('ada', mandateId, '40001')).rejects.toThrow('from 1 to 40000');
  await expect(start().add('ada', mandateId, '0')).rejects.toThrow('from 1 to 40000');
  await expect(start().add('ada', 'ab'.repeat(32), '1')).rejects.toMatchObject({ details: { reason: 'mandate_not_found' } });
  const other = new Collector({ net: { gateway, chainId: CHAIN_ID }, store, shop: spare.address, sender: senderFor(spare), spare: shop.address });
  await expect(other.add('ada', mandateId, '20000')).rejects.toThrow('somebody else');
  await start().add('ada', mandateId, '20000');
  await expect(start().add('ada twice', mandateId, '20000')).rejects.toThrow('already');
  await start().collectDue();
  // The records are gone, and the chain still knows.
  store.items.delete('order:ada');
  await expect(start().add('ada', mandateId, '20000')).rejects.toThrow('has been collected from');
});

test('a customer without funds is told, costs nothing, holds nobody up and is tried again', async () => {
  const ada = await customer('ada', { balance: 500n });
  const bob = await customer('bob');
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  await start().collectDue();
  expect(paidPeriods('ada')).toEqual([]);
  expect(said).toContain('ada: period 1 not collected, the account holds 500');
  expect(paidPeriods('bob')).toEqual([1]);
  expect(chain.nonce(shop.address)).toBe(1); // nothing was sent for ada
  expect((await start().list()).join('\n')).toContain('last try: the account holds 500');

  // The money comes in the next period. The cap has room for two, so the one that was missed is collected as well.
  chain.block(PERIOD);
  chain.balances.set(ada.account.address, 1_000_000n);
  await start().collectDue();
  expect(paidPeriods('ada')).toEqual([2, 1]);
  expect(collections(ada.mandateId)).toHaveLength(2);
});

test('no collection goes past what the mandate allows in a period', async () => {
  const ada = await customer('ada', { cap: '30000' });
  await start().add('ada', ada.mandateId, '20000');
  chain.block(PERIOD);
  await start().collectDue(); // periods 1 and 2 are owed, and 30000 has room for one
  expect(paidPeriods('ada')).toEqual([2]);
  expect(said.at(-1)).toMatch(/^ada: period 1 not collected, the mandate allows 10000 more before block \d+$/);
  expect(chain.nonce(shop.address)).toBe(1); // the second was not even sent
});

test('nothing is collected after a cancel or the end of the term, and what was owed stays on the list', async () => {
  const ada = await customer('ada', { balance: 0n, term: PERIOD });
  const bob = await customer('bob');
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  await start().collectDue();
  await send(bob.account, 'cancel', (slot) => buildMandateCancel(CHAIN_ID, { ...slot, mandateId: bob.mandateId }));
  chain.block(2 * PERIOD);
  chain.balances.set(ada.account.address, 1_000_000n);
  await start().collectDue();
  expect(chain.nonce(shop.address)).toBe(1);
  const list = (await start().list()).join('\n');
  expect(list).toMatch(/ada: paid 0, owes 20000, mandate expired at block \d+\n {2}period 1: owed\n {2}the mandate has ended: ask/);
  expect(list).toMatch(/bob: paid 20000, owes 0, mandate cancelled at block \d+\n {2}period 1: paid in block \d+ by [0-9a-f]{64}$/);
});

test('a collection whose answer is lost is in doubt, and is never taken for a failure', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  chain.auto = false;
  chain.after = (path) => {
    if (path === '/v1/submit_tx') throw new Error('the answer was lost');
  };
  expect(await start().collectDue()).toBe(false);
  expect(orderOf('ada')).toMatchObject({ paid: [], inDoubt: true });
  expect((await start().list()).at(-1)).toMatch(/last try: sent and in doubt/);
  expect(chain.pool.size).toBe(1);
  chain.after = () => undefined;
  chain.block();
  expect(await start().collectDue()).toBe(true);
  expect(orderOf('ada')).toMatchObject({ paid: [{ period: 1 }], inDoubt: false });
  expect(collections(ada.mandateId)).toHaveLength(1);
});

test('nothing else is sent while a collection is in doubt', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  chain.auto = false;
  expect(await start().collectDue()).toBe(false);
  expect(await start().collectDue()).toBe(false);
  expect(chain.pool.size).toBe(1);
  expect(orderOf('bob')).toMatchObject({ paid: [] });
});

test('while it is in doubt nobody is asked to pay in another way, also after the mandate has ended', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  chain.auto = false;
  await start().collectDue();
  await send(ada.account, 'cancel', (slot) => buildMandateCancel(CHAIN_ID, { ...slot, mandateId: ada.mandateId })).catch(() => undefined);
  (chain.mandates.get(ada.mandateId) as { cancelledAt?: number }).cancelledAt = chain.height + 1;
  expect((await start().list()).at(-1)).toMatch(/in doubt/);
});

test('a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  // The money goes between the look at the account and the block.
  chain.before = (path) => {
    if (path === '/v1/submit_tx') {
      chain.balances.set(ada.account.address, 5n);
      chain.before = () => undefined;
    }
  };
  expect(await start().collectDue()).toBe(true);
  expect(said).toContain('ada: period 1 not collected, the collection did not go through and was given up');
  expect(chain.balance(spare.address)).toBe(1n);
  expect(paidPeriods('ada')).toEqual([]);
  expect(paidPeriods('bob')).toEqual([1]);
  chain.balances.set(ada.account.address, 1_000_000n);
  await start().collectDue();
  expect(paidPeriods('ada')).toEqual([1]);
  expect(collections(ada.mandateId)).toHaveLength(1);
});

test('a mandate that is cancelled while its collection is on the way is given up too', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  chain.before = (path) => {
    if (path === '/v1/submit_tx') (chain.mandates.get(ada.mandateId) as { cancelledAt?: number }).cancelledAt ??= chain.height;
  };
  expect(await start().collectDue()).toBe(true);
  expect(chain.balance(spare.address)).toBe(1n);
  expect(paidPeriods('ada')).toEqual([]);
});

test('a collection that the records do not know stops everything for that customer', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  const old = store.getItem('order:ada') as string;
  await start().collectDue();
  // An old copy of the records, put back without what the sender knew.
  store.setItem('order:ada', old);
  store.items.delete(`cerebral-sends:${CHAIN_ID}:${shop.address}`);
  await start().collectDue();
  expect(said.at(-1)).toContain('a collection that these records do not know');
  expect(collections(ada.mandateId)).toHaveLength(1);
});

test('killed at any step and started again, it collects each instalment once', async () => {
  let steps = 0;
  /** Run the program, which dies at step `dies`: before it is done or just after. Each request and each write is a step. */
  const runUntil = async (dies: number, late: boolean): Promise<void> => {
    let step = 0;
    const count = (isLate: boolean): void => {
      if (!isLate) step += 1;
      if (step > dies || (step === dies && isLate === late)) throw new Error('killed');
    };
    chain.before = () => count(false);
    chain.after = () => count(true);
    const records: Records = {
      getItem: (name) => store.getItem(name),
      all: (prefix) => store.all(prefix),
      setItem: (name, value) => {
        count(false);
        store.setItem(name, value);
        count(true);
      },
    };
    await start(records).collectDue().catch(() => undefined);
    chain.before = chain.after = () => undefined;
    steps = step;
  };
  const [ada, bob] = [await customer('ada', { balance: 100_000_000n, term: 1_000_000 }), await customer('bob', { balance: 100_000_000n, term: 1_000_000 })];
  chain.balances.set(shop.address, 1_000_000_000n);
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  let period = 1;
  for (const late of [false, true]) {
    for (let dies = 1; ; dies += 1, period += 1) {
      await runUntil(dies, late);
      const whole = steps < dies;
      await start().collectDue();
      for (const { mandateId } of [ada, bob]) expect(collections(mandateId), `killed at step ${dies}, ${late ? 'after' : 'before'} it`).toHaveLength(period);
      expect(paidPeriods('ada').sort((a, b) => a - b)).toEqual(Array.from({ length: period }, (_, i) => i + 1));
      chain.block(PERIOD - 1 - ((chain.height - orderOf('ada').createdAt) % PERIOD) + 1);
      if (whole) break;
      expect(dies).toBeLessThan(200);
    }
    period += 1;
  }
  expect(period).toBeGreaterThan(40);
}, 60_000);

test('watch collects as periods begin, and ends when the last period has been tried', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob', { term: PERIOD + 5 })];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  const collector = start();
  const { height } = chain;
  Object.assign(gateway, {
    async *followBlocks({ after }: { after: number }) {
      expect(after).toBe(height - 1);
      for (let next = after + 1; ; next += 1) {
        while (chain.height < next) chain.block();
        yield { height: next };
      }
    },
  });
  await collector.watch(3);
  expect(paidPeriods('ada')).toEqual([1, 2, 3]);
  expect(paidPeriods('bob')).toEqual([1, 2]);
  const { createdAt } = orderOf('ada');
  // Each in the block after the one that ends the period before it, or the next.
  for (const [i, at] of collections(ada.mandateId).slice(1).entries()) expect(at - (createdAt + (i + 1) * PERIOD)).toBeLessThanOrEqual(2);
});
