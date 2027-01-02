import { GatewayClient, SafeSender, buildMandateCancel, buildMandateCreate, type TransactionBuilder } from '@cerebral/sdk';
import { beforeEach, expect, test, vi } from 'vitest';
import { makeAccount, type Account } from '../shared/account.ts';
import { CHAIN_ID, FakeChain, FEE } from '../shared/fake-chain.ts';
import { MemoryRecords } from '../shared/memory-records.ts';
import type { Records } from '../shared/store.ts';
import { Collector, lastPeriod, unpaid, type Order } from './collector.ts';

vi.setConfig({ testTimeout: 60_000 }); // a sender may wait 5 seconds, which is all that a test gets otherwise

const PERIOD = 20;
let store: MemoryRecords;
let chain: FakeChain;
let gateway: GatewayClient;
let shop: Account;
let spare: Account;
let said: string[];
/** How long a sender waits, in milliseconds: long where a payment is to go through, so that a busy machine fails no test, and BRIEF where it cannot. */
let patience: number;
const BRIEF = 40;

beforeEach(() => {
  store = new MemoryRecords();
  chain = new FakeChain();
  gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch: chain.fetch, readRetries: 0 });
  shop = makeAccount(store, 'shop');
  spare = makeAccount(store, 'spare');
  chain.balances.set(shop.address, 100_000n);
  said = [];
  patience = 5_000;
});

const senderFor = ({ address, signer }: Account, records: Records = store): SafeSender =>
  new SafeSender({ gateway, chainId: CHAIN_ID, from: address, signer, store: records, waitMs: patience, pollMs: 1, settleMs: 1 });
/** The merchant's program as it is after a start: it knows what the store holds and nothing more. */
const start = (records: Records = store): Collector =>
  new Collector({ net: { gateway, chainId: CHAIN_ID }, store: records, shop: shop.address, sender: senderFor(shop, records), spare: spare.address, say: (line) => said.push(line) });

const send = async (from: Account, name: string, build: TransactionBuilder): Promise<string> => (await senderFor(from).send(name, build)).match({
  committed: ({ txId }) => txId, unknown: () => expect.unreachable(), refused: () => expect.unreachable(), cannotCommit: () => expect.unreachable(), replaced: () => expect.unreachable(),
});
async function customer(name: string, { balance = 1_000_000n, cap = '40000', term = 5 * PERIOD } = {}): Promise<{ account: Account; mandateId: string }> {
  const account = makeAccount(store, name);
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
  expect(unpaid({ ...order, paid: [{ period: 3, amount: '1', txId: '', height: 0 }] }, 145)).toEqual([1, 2]);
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
  store.items.delete(`order:${mandateId}`);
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
  patience = BRIEF;
  chain.after = (path) => {
    if (path === '/v1/submit_tx') throw new Error('the answer was lost');
  };
  expect(await start().collectDue()).toBe(false);
  expect(orderOf('ada')).toMatchObject({ paid: [], inDoubt: true });
  expect((await start().list()).at(-1)).toMatch(/last try: sent and in doubt/);
  expect(chain.pool.size).toBe(1);
  patience = 5_000;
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
  patience = BRIEF;
  expect(await start().collectDue()).toBe(false);
  expect(await start().collectDue()).toBe(false);
  expect(chain.pool.size).toBe(1);
  expect(orderOf('bob')).toMatchObject({ paid: [] });
});

test('while it is in doubt nobody is asked to pay in another way, also after the mandate has ended', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  chain.auto = false;
  patience = BRIEF;
  await start().collectDue();
  await send(ada.account, 'cancel', (slot) => buildMandateCancel(CHAIN_ID, { ...slot, mandateId: ada.mandateId })).catch(() => undefined);
  (chain.mandates.get(ada.mandateId) as { cancelledAt?: number }).cancelledAt = chain.height + 1;
  expect((await start().list()).at(-1)).toMatch(/in doubt/);
});

test('a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  // Each time it is sent again a block is made, so that the period has to be long.
  for (const mandate of chain.mandates.values()) Object.assign(mandate, { period: 1_000_000, expiresAt: 5_000_000 });
  patience = 500;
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
  const old = store.getItem(`order:${ada.mandateId}`) as string;
  await start().collectDue();
  // An old copy of the records, put back without what the sender knew.
  store.setItem(`order:${ada.mandateId}`, old);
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
    patience = BRIEF;
    await start(records).collectDue().catch(() => undefined);
    patience = 5_000;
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
  expect(period).toBeGreaterThan(20);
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
      for (let next = after + 1; next < after + 500; next += 1) {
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

/** Take the program to the point where it sends a collection, and kill it there. */
async function killedAtSubmit(): Promise<void> {
  const killed = (): never => {
    throw new Error('killed');
  };
  chain.after = (path) => {
    if (path === '/v1/submit_tx') chain.before = killed;
    if (path === '/v1/submit_tx') killed();
  };
  patience = BRIEF;
  await start().collectDue().catch(() => undefined);
  patience = 5_000;
  chain.before = chain.after = () => undefined;
}
const cancelledAt = (mandateId: string, height: number): void => void ((chain.mandates.get(mandateId) as { cancelledAt?: number }).cancelledAt = height);
/** Go to the last block before period 2 of an order. */
const beforePeriod2 = (name: string): void => chain.block(orderOf(name).createdAt + PERIOD - 1 - chain.height);

test('collected in the first block of a period in which the mandate is cancelled as well: it is found and noted', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  await start().collectDue();
  beforePeriod2('ada');
  await killedAtSubmit();
  cancelledAt(ada.mandateId, chain.height);
  expect(collections(ada.mandateId)).toHaveLength(2);
  await start().list();
  expect(await start().collectDue()).toBe(true);
  expect(paidPeriods('ada')).toEqual([1, 2]);
  const list = await start().list();
  expect(list[0]).toMatch(/^ada: paid 40000, owes 0, mandate cancelled/);
  expect(list[2]).toMatch(/^ {2}period 2: paid/);
});

test('the same, killed after the sender has noted that it is paid', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  await start().collectDue();
  beforePeriod2('ada');
  const failing: Records = {
    getItem: (name) => store.getItem(name),
    all: (prefix) => store.all(prefix),
    setItem: (name, value) => {
      if (name.startsWith('order:') && collections(ada.mandateId).length === 2) throw new Error('killed');
      store.setItem(name, value);
    },
  };
  await expect(start(failing).collectDue()).rejects.toThrow('killed');
  expect(await senderFor(shop).unfinished()).toEqual([]);
  cancelledAt(ada.mandateId, chain.height);
  await start().list();
  await start().collectDue();
  expect(paidPeriods('ada')).toEqual([1, 2]);
});

test('a collection that died with its mandate is given up, and does not hold up the others', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  await start().collectDue();
  beforePeriod2('ada');
  chain.auto = false;
  await killedAtSubmit();
  cancelledAt(ada.mandateId, chain.height + 1);
  chain.block();
  chain.auto = true;
  await start().list();
  chain.block(2);
  expect(await start().collectDue()).toBe(true);
  expect(collections(bob.mandateId)).toHaveLength(2);
  expect(collections(ada.mandateId)).toHaveLength(1);
  expect(await senderFor(shop).unfinished()).toEqual([]);
});

/** Give the watcher a block each time it asks for one, for `most` blocks. */
function blocksCome(most = 1_000): void {
  const end = chain.height + most;
  Object.assign(gateway, {
    async *followBlocks({ after }: { after: number }) {
      for (let next = after + 1; next <= end; next += 1) {
        while (chain.height < next) chain.block();
        yield { height: next };
      }
    },
  });
}

test('watch does not end while a collection is in doubt or somebody was not tried', async () => {
  const [ada, bob] = [await customer('ada', { term: 1_000 }), await customer('bob', { term: 1_000 })];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  blocksCome();
  let lost = 0;
  patience = BRIEF;
  chain.before = (path) => {
    if (path === '/v1/submit_tx' && (lost += 1) < 40) throw new Error('the gateway is away');
  };
  await start().watch(1);
  expect(lost).toBeGreaterThan(40);
  expect([paidPeriods('ada')[0], paidPeriods('bob')[0]]).toEqual([1, 1]);
});

test('watch asks for a collection in doubt again at the next block, also when a period is a month', async () => {
  const [ada, bob] = [await customer('ada', { term: 900_000 }), await customer('bob', { term: 900_000 })];
  for (const mandate of chain.mandates.values()) mandate.period = 100_000;
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  blocksCome(50);
  const began = chain.height;
  let away = true;
  patience = BRIEF;
  chain.before = (path) => {
    if (path === '/v1/submit_tx' && away) throw new Error('the gateway is away');
  };
  chain.after = () => void (away = chain.height < began + 3);
  await start().watch(1);
  for (const { mandateId } of [ada, bob]) {
    expect(collections(mandateId)).toHaveLength(1);
    expect((collections(mandateId)[0] as number) - began).toBeLessThan(10);
  }
});

test('a collection is replaced once, however many runs it takes until a block has the replacement', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  for (const mandate of chain.mandates.values()) Object.assign(mandate, { period: 10_000, expiresAt: 50_000 });
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  chain.holds = 30;
  patience = BRIEF;
  const sent = new Set<string>();
  const { fetch } = chain;
  gateway = new GatewayClient({
    baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, readRetries: 0,
    fetch: (url, init) => {
      if (url.endsWith('/v1/submit_tx')) {
        chain.balances.set(ada.account.address, 5n);
        sent.add(String(init.body));
      }
      return fetch(url, init);
    },
  });
  let runs = 1;
  for (; !(await start().collectDue()); runs += 1) chain.block(4);
  expect(runs).toBeGreaterThan(4);
  expect(sent.size).toBe(3); // ada's collection, its one replacement, and bob's collection
  expect(collections(bob.mandateId)).toHaveLength(1);
  expect(chain.balance(spare.address)).toBe(1n);
});

/** A shop whose first customer spends the money just before the first collection arrives, and a node that holds what no block takes. */
async function spentJustBefore(): Promise<{ ada: string; bob: string }> {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  for (const mandate of chain.mandates.values()) Object.assign(mandate, { period: 1_000_000, expiresAt: 5_000_000 });
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  chain.holds = 15;
  chain.before = (path) => {
    if (path === '/v1/submit_tx') chain.balances.set(ada.account.address, 5n);
  };
  return { ada: ada.mandateId, bob: bob.mandateId };
}
/** Run it again and again while blocks go on. */
async function settles(): Promise<boolean> {
  for (let run = 0; run < 40; run += 1) {
    patience = BRIEF + 5 * run;
    if (await start().collectDue()) return true;
    chain.block(3);
  }
  return false;
}
const senderRecord = (value: string): { payments: Array<{ copies: Array<{ sent: boolean }> }> } => JSON.parse(value);

test('killed after the replacement was signed and before it was noted as sent, it is sent by the next run', async () => {
  const { ada, bob } = await spentJustBefore();
  let isDead = false;
  const alive = (): void => {
    if (isDead) throw new Error('killed');
  };
  const records: Records = {
    getItem: (name) => (alive(), store.getItem(name)),
    all: (prefix) => store.all(prefix),
    setItem: (name, value) => {
      isDead ||= name.startsWith('cerebral-sends') && senderRecord(value).payments.some(({ copies }) => copies.length === 2 && copies.every(({ sent }) => sent));
      alive();
      store.setItem(name, value);
    },
  };
  patience = BRIEF;
  await start(records).collectDue().catch(() => undefined);
  expect(isDead).toBe(true);
  expect(await settles()).toBe(true);
  expect([collections(ada).length, collections(bob).length]).toEqual([0, 1]);
  expect(chain.balance(spare.address)).toBe(1n);
});

test('killed at any write of a run that gives a collection up, the next runs settle it', async () => {
  for (const late of [false, true]) {
    for (let dies = 1, isWhole = false; !isWhole; dies += 1) {
      [store, chain, said] = [new MemoryRecords(), new FakeChain(), []];
      gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch: chain.fetch, readRetries: 0 });
      [shop, spare] = [makeAccount(store, 'shop'), makeAccount(store, 'spare')];
      chain.balances.set(shop.address, 100_000n);
      patience = 5_000;
      const { ada, bob } = await spentJustBefore();
      let writes = 0;
      const alive = (): void => {
        if (writes > dies || (writes === dies && late)) throw new Error('killed');
      };
      const records: Records = {
        getItem: (name) => (alive(), store.getItem(name)),
        all: (prefix) => store.all(prefix),
        setItem: (name, value) => {
          writes += 1;
          if (writes > dies || (writes === dies && !late)) throw new Error('killed');
          store.setItem(name, value);
          alive();
        },
      };
      patience = BRIEF;
      await start(records).collectDue().catch(() => undefined);
      isWhole = writes < dies;
      expect(await settles(), `killed at write ${dies}, ${late ? 'after' : 'before'} it`).toBe(true);
      expect([collections(ada).length, collections(bob).length]).toEqual([0, 1]);
      expect(dies).toBeLessThan(60);
    }
  }
});

test('watch goes on when the gateway fails in the block in which a term ends', async () => {
  const ada = await customer('ada', { term: PERIOD });
  await start().add('ada', ada.mandateId, '20000');
  blocksCome(100);
  let failed = 0;
  chain.before = (path) => {
    if (path.startsWith('/v1/mandates/') && chain.height >= orderOf('ada').expiresAt && (failed += 1) < 3) throw new Error('the gateway is away');
  };
  await start().watch(4, 'ada');
  expect(failed).toBe(3);
  expect(orderOf('ada').state).toBe('expired');
});

test('watch tries a customer without funds again within the period', async () => {
  const ada = await customer('ada', { balance: 5n, term: 100_000 });
  (chain.mandates.get(ada.mandateId) as { period: number }).period = 200;
  await start().add('ada', ada.mandateId, '20000');
  blocksCome(300);
  const { createdAt } = orderOf('ada');
  chain.before = () => {
    if (chain.height >= createdAt + 50) chain.balances.set(ada.account.address, 1_000_000n);
    chain.before = chain.height >= createdAt + 50 ? () => undefined : chain.before;
  };
  await start().watch(2, 'ada');
  expect((collections(ada.mandateId)[0] as number) - createdAt).toBeLessThan(80);
  expect(said.filter((line) => line.includes('the account holds 5')).length).toBeLessThan(6);
});

test('each payment keeps its amount', async () => {
  const ada = await customer('ada');
  const order = await start().add('ada', ada.mandateId, '20000');
  await start().collectDue();
  const [name] = [...store.items.keys()].filter((one) => one.startsWith('order:'));
  store.setItem(name as string, JSON.stringify({ ...orderOf('ada'), amount: '30000' }));
  chain.block(PERIOD);
  await start().collectDue();
  expect((await start().list())[0]).toMatch(/^ada: paid 50000, owes 0/);
  expect(order.amount).toBe('20000');
});

test('a customer whose mandate has ended signs a new one, and what was owed under the first stays on the list', async () => {
  const ada = await customer('ada', { term: PERIOD, balance: 10n });
  await start().add('ada', ada.mandateId, '20000');
  await start().collectDue();
  chain.balances.set(ada.account.address, 1_000_000n);
  const sign = (name: string): Promise<string> => send(ada.account, name, (slot) => buildMandateCreate(CHAIN_ID, { ...slot, payee: shop.address, capPerPeriod: '20000', periodBlocks: PERIOD, termBlocks: PERIOD }));
  await expect(start().add('ada', await sign('too early'), '20000')).rejects.toThrow('already');
  chain.block(PERIOD);
  await start().add('ada', await sign('second'), '20000');
  await start().collectDue();
  const list = (await start().list()).filter((line) => line.startsWith('ada'));
  expect(list[0]).toMatch(/^ada: paid 0, owes 20000, mandate expired/);
  expect(list[1]).toMatch(/^ada: paid 20000, owes 0, mandate active/);
});

test('watch goes on when the gateway cannot be reached for a while', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  blocksCome();
  let reads = 0;
  chain.before = (path) => {
    if (path.startsWith('/v1/mandates/') && (reads += 1) < 5) throw new Error('the gateway is away');
  };
  await start().watch(1);
  expect(paidPeriods('ada')[0]).toBe(1);
  expect(said.some((line) => line.startsWith('the gateway did not answer'))).toBe(true);
});

test('watch for one customer collects from all, and ends with the period of that one', async () => {
  const [ada, bob] = [await customer('ada', { term: 90_000 }), await customer('bob')];
  (chain.mandates.get(ada.mandateId) as { period: number }).period = 10_000;
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  blocksCome(100);
  await start().watch(2, 'bob');
  expect([paidPeriods('ada'), paidPeriods('bob')]).toEqual([[1], [1, 2]]);
  await expect(start().watch(2, 'eve')).rejects.toThrow('no customer eve');
});

/** Leave ada's collection of period 2 behind, sent in the block in which her mandate is cancelled, with only the sender knowing of it. */
async function leftBehind(): Promise<string> {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  await start().collectDue();
  beforePeriod2('ada');
  await killedAtSubmit();
  cancelledAt(ada.mandateId, chain.height);
  await start().list();
  return ada.mandateId;
}

test('watch asks for what an earlier run left before anything else, also when no mandate is in effect any more', async () => {
  await leftBehind();
  blocksCome(20);
  await start().watch(1);
  expect(paidPeriods('ada')).toEqual([1, 2]);
});

test('what the sender still has in doubt is found by its name, also when the order does not say that it was sent', async () => {
  const mandateId = await leftBehind();
  const { sent, ...order } = orderOf('ada');
  expect(sent).toEqual({ period: 2, amount: '20000' });
  store.setItem(`order:${mandateId}`, JSON.stringify(order));
  expect(await start().collectDue()).toBe(true);
  expect(paidPeriods('ada')).toEqual([1, 2]);
});

test('a collection that the node still holds after its mandate has ended is replaced at once', async () => {
  chain.holds = 1_000;
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  chain.auto = false;
  await killedAtSubmit();
  cancelledAt(ada.mandateId, chain.height + 1);
  chain.block();
  patience = BRIEF;
  expect(await start().collectDue()).toBe(false);
  const outcome = await senderFor(shop).resume(`collect ${ada.mandateId} period 1 try 1`);
  expect(outcome.toJSON()).toMatchObject({ outcome: 'unknown', reason: 'duplicate_slot', txIds: [expect.any(String), expect.any(String)] });
});

test('watch ends once the chain says that the mandate has ended, and not a block before', async () => {
  const ada = await customer('ada', { term: 2 * PERIOD });
  await start().add('ada', ada.mandateId, '20000');
  blocksCome(100);
  await start().watch(4, 'ada');
  expect(orderOf('ada')).toMatchObject({ state: 'expired', endedAt: orderOf('ada').expiresAt });
  // `list` reads the chain as it is right after.
  expect((await start().list())[0]).toMatch(/mandate expired at block/);
});

/** Kill the program after it has stored the signed collection and before it has noted that it leaves. */
async function killedBeforeTheNote(): Promise<void> {
  let writes = 0;
  const dies = (): void => {
    if (writes >= 2) throw new Error('killed');
  };
  const records: Records = {
    getItem: (name) => (dies(), store.getItem(name)),
    all: (prefix) => store.all(prefix),
    setItem: (name, value) => {
      if (name.startsWith('cerebral-sends')) writes += 1;
      dies();
      store.setItem(name, value);
    },
  };
  await start(records).collectDue().catch(() => undefined);
}

test('a collection that was signed and never sent leaves no gap, also when the next run is in a later period', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  await killedBeforeTheNote();
  expect(chain.nonce(shop.address)).toBe(0);
  chain.block(PERIOD);
  patience = 500;
  expect(await start().collectDue()).toBe(true);
  expect([paidPeriods('ada'), paidPeriods('bob')]).toEqual([[2, 1], [2, 1]]);
});

test('a sender whose record is damaged stops everything, and is not taken for one that sent nothing', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  chain.balances.set(ada.account.address, 5n); // also when there is nothing to send
  store.setItem(`cerebral-sends:${CHAIN_ID}:${shop.address}`, '{"v":1');
  await expect(start().collectDue()).rejects.toMatchObject({ details: { reason: 'store_unreadable' } });
  chain.balances.set(ada.account.address, 1_000_000n);
  await expect(start().collectDue()).rejects.toMatchObject({ details: { reason: 'store_unreadable' } });
  blocksCome(5);
  await expect(start().watch(1)).rejects.toMatchObject({ details: { reason: 'store_unreadable' } });
  expect(chain.nonce(shop.address)).toBe(0);
});

test('each collection of the chain is compared with the records, and not the newest alone', async () => {
  const ada = await customer('ada');
  await start().add('ada', ada.mandateId, '20000');
  await start().collectDue();
  chain.block(PERIOD);
  await start().collectDue();
  const order = orderOf('ada');
  store.setItem(`order:${ada.mandateId}`, JSON.stringify({ ...order, paid: order.paid.slice(1) }));
  store.items.delete(`cerebral-sends:${CHAIN_ID}:${shop.address}`);
  chain.block(PERIOD);
  await start().collectDue();
  expect(said.at(-1)).toContain('a collection that these records do not know');
  expect(collections(ada.mandateId)).toHaveLength(2);
});

test('a mandate that has ended is not taken on', async () => {
  const [ada, bob] = [await customer('ada', { term: 5 }), await customer('bob')];
  chain.block(5);
  await expect(start().add('ada', ada.mandateId, '20000')).rejects.toThrow('This mandate is expired');
  cancelledAt(bob.mandateId, chain.height);
  await expect(start().add('bob', bob.mandateId, '20000')).rejects.toThrow('This mandate is cancelled');
});

test('a collection that comes to nothing each time is tried three times in a run', async () => {
  const ada = await customer('ada', { term: 90_000 });
  (chain.mandates.get(ada.mandateId) as { period: number }).period = 10_000;
  await start().add('ada', ada.mandateId, '20000');
  // Another program with the shop's key takes each place in the order just before.
  const sent = new Set<string>();
  const { fetch } = chain;
  gateway = new GatewayClient({
    baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, readRetries: 0,
    fetch: (url, init) => {
      if (url.endsWith('/v1/submit_tx') && !sent.has(String(init.body))) {
        sent.add(String(init.body));
        if (sent.size > 20) throw new Error('it never ends');
        chain.nonces.set(shop.address, chain.nonce(shop.address) + 1);
      }
      return fetch(url, init);
    },
  });
  expect(await start().collectDue()).toBe(true);
  expect(sent.size).toBe(3);
  expect(paidPeriods('ada')).toEqual([]);
});

test('what is in doubt under a name that no order explains stops everything', async () => {
  const [ada, bob] = [await customer('ada'), await customer('bob')];
  await start().add('ada', ada.mandateId, '20000');
  await start().add('bob', bob.mandateId, '20000');
  await killedAtSubmit();
  store.items.delete(`order:${ada.mandateId}`);
  await expect(start().collectDue()).rejects.toThrow('The records do not know what');
  expect(collections(bob.mandateId)).toHaveLength(0);
});

/**
 * Random runs: a program that is killed at any request or write, a gateway that
 * lags, answers that are lost, customers who run out of money or cancel. At the
 * end the records and the chain must say the same, and nothing may stand still.
 * COLLECT_RUNS sets how many, 30 when not set.
 */
test('in random runs each instalment is collected once and noted, and the shop never stands still', async () => {
  const bad: string[] = [];
  let collected = 0;
  for (let seed = 1; seed <= Number(process.env['COLLECT_RUNS'] ?? 30); seed += 1) {
    let state = seed * 7_919;
    const random = (below: number): number => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return Math.floor((state / 0x7fffffff) * below) % below;
    };
    [store, chain] = [new MemoryRecords(), new FakeChain()];
    chain.holds = [0, 3, 15][random(3)] as number;
    let [lag, dies, step, isRough] = [0, Infinity, 0, false];
    let [writes, diesAtWrite] = [0, Infinity];
    const live = (): void => {
      if ((step += 1) >= dies || writes >= diesAtWrite) throw new Error('killed');
    };
    const { fetch } = chain;
    const rough: typeof fetch = async (url, init) => {
      live();
      if (isRough && random(6) === 0) chain.block(1 + random(2));
      if (isRough && random(25) === 0) throw new Error('no connection');
      const answer = await fetch(url, init);
      live();
      if (isRough && random(25) === 0) throw new Error('the answer was lost');
      return lag === 0 || url.endsWith('/v1/submit_tx') ? answer : behind(new URL(url).pathname, answer.status, JSON.parse(await answer.text()), chain.height - lag);
    };
    gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, fetch: rough, readRetries: 0 });
    [shop, spare] = [makeAccount(store, 'shop'), makeAccount(store, 'spare')];
    chain.balances.set(shop.address, 10_000_000n);
    patience = 5_000;
    const people = [await customer('ada', { cap: '20000', term: 400 }), await customer('bob', { term: 400 })];
    await start().add('ada', (people[0] as { mandateId: string }).mandateId, '20000');
    await start().add('bob', (people[1] as { mandateId: string }).mandateId, '20000');
    [chain.auto, isRough, patience] = [false, true, 25];
    // Kills come at a step, which is a request or a write, or at a write, so that no write is out of reach.
    const records: Records = {
      getItem: (name) => {
        if (writes >= diesAtWrite) throw new Error('killed');
        return store.getItem(name);
      },
      all: (prefix) => store.all(prefix),
      setItem: (name, value) => {
        live();
        writes += 0.5;
        if (writes >= diesAtWrite) throw new Error('killed');
        store.setItem(name, value);
        writes += 0.5;
        live();
      },
    };
    for (let round = 0; round < 14; round += 1) {
      [lag, step, dies] = [random(4), 0, random(5) === 0 ? 1 + random(60) : Infinity];
      [writes, diesAtWrite] = [0, random(3) === 0 ? 0.5 + random(40) / 2 : Infinity];
      const { account, mandateId } = people[random(2)] as (typeof people)[number];
      if (random(3) === 0) chain.balances.set(account.address, random(2) === 0 ? 1_000_000n : 5n);
      if (random(9) === 0) (chain.mandates.get(mandateId) as { cancelledAt?: number }).cancelledAt ??= chain.height + random(2);
      await (random(4) === 0 ? start(records).list() : start(records).collectDue()).catch(() => undefined);
      chain.block(random(8));
    }
    [lag, dies, diesAtWrite, isRough] = [0, Infinity, Infinity, false];
    for (const { account } of people) chain.balances.set(account.address, 1_000_000n);
    // Blocks go on, and it has more time in each run, so that a busy machine is not taken for a shop that stands still.
    let settled = false;
    for (let run = 0; run < 60 && !settled; run += 1) {
      patience = 25 + 10 * run;
      settled = await start().collectDue();
      chain.block(2);
    }
    if (!settled) bad.push(`${seed}: it stands still`);
    [chain.auto, patience] = [true, 5_000];
    await start().collectDue();
    await start().list();
    for (const order of start().orders()) {
      const onChain = (chain.mandates.get(order.mandateId)?.collections ?? []).map(({ tx_id }) => tx_id).sort();
      collected += onChain.length;
      if (JSON.stringify(onChain) !== JSON.stringify(order.paid.map(({ txId }) => txId).sort())) bad.push(`${seed}: ${order.customer} has ${onChain.length} on the chain and ${order.paid.length} in the records`);
      if (new Set(order.paid.map(({ period }) => period)).size < order.paid.length) bad.push(`${seed}: ${order.customer} has paid a period twice`);
    }
  }
  expect(bad).toEqual([]);
  expect(collected).toBeGreaterThan(0);
}, 900_000);

/** An answer as a gateway gives it whose node is at `height`. */
function behind(path: string, status: number, body: any, height: number) {
  const as = (code: number, said: unknown) => ({ status: code, headers: { get: () => null }, text: async () => JSON.stringify(said) });
  if (path === '/v1/chain/status') body.height = height;
  if (path.startsWith('/v1/tx/') && body.height > height) return as(404, { reason: 'tx_not_found', detail: 'no block holds it' });
  if (path.startsWith('/v1/mandates/') && status === 200) {
    body.collections = body.collections.filter((one: { height: number }) => one.height <= height);
    if (body.end_height !== null && body.end_height > height) [body.state, body.end_height] = ['active', null];
  }
  if (/^\/v1\/accounts\/\w+$/.test(path)) body.nonce -= [...chain.committed.values()].filter((one) => one.signed.tx.signer === body.account && one.height > height).length;
  return as(status, body);
}
