import { GatewayClient, SafeSender, buildInstantPayment } from '@cerebral/sdk';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { accountOf, connect, makeAccount, pay } from './account.ts';
import { CHAIN_ID, FakeChain } from './fake-chain.ts';
import { MemoryRecords } from './memory-records.ts';

vi.setConfig({ testTimeout: 60_000 }); // a sender may wait 5 seconds, which is all that a test gets otherwise

let chain: FakeChain;
let store: MemoryRecords;
beforeEach(() => {
  chain = new FakeChain();
  store = new MemoryRecords();
  vi.stubGlobal('fetch', chain.fetch);
});
afterEach(() => void vi.unstubAllGlobals());

test('a store stays with the network of its first use', async () => {
  expect((await connect(store)).chainId).toBe(CHAIN_ID);
  // The client holds every answer to it.
  expect((await connect(store)).gateway.chainId).toBe(CHAIN_ID);
  store.setItem('chain', 'c2'.repeat(32));
  await expect(connect(store)).rejects.toThrow('serves another network');
});

test('an account has one key, which is made at its first use', () => {
  expect(() => accountOf(store, 'shop')).toThrow('Run start');
  const { address } = makeAccount(store, 'shop');
  expect([accountOf(store, 'shop').address, makeAccount(store, 'shop').address]).toEqual([address, address]);
  expect(makeAccount(store, 'spare').address).not.toBe(address);
});

const people = () => {
  const { address: from, signer } = makeAccount(store, 'ada');
  chain.balances.set(from, 1_000_000n);
  const gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, readRetries: 0 });
  const sender = new SafeSender({ gateway, chainId: CHAIN_ID, from, signer, store, waitMs: 5_000, pollMs: 1, settleMs: 1 });
  const brief = new SafeSender({ gateway, chainId: CHAIN_ID, from, signer, store, waitMs: 40, pollMs: 1, settleMs: 1 });
  const { address: to } = makeAccount(store, 'bob');
  const payBy = (by: SafeSender) => () => pay(by, 'rent', (slot) => buildInstantPayment(CHAIN_ID, { ...slot, to, amount: '5' }));
  // One waits long enough for a busy machine. The other gives up at once, where nothing can go through.
  return { from, to, sender, run: payBy(sender), runBriefly: payBy(brief) };
};
const lose = (when: 'before' | 'after'): void => {
  chain[when] = (path) => {
    if (path === '/v1/submit_tx') throw new Error('lost');
  };
};

test('a payment in doubt is told as one that may still be made, and is not made again', async () => {
  const { from, to, run, runBriefly } = people();
  lose('after');
  chain.auto = false;
  await expect(runBriefly()).rejects.toThrow('may still be made');
  chain.after = () => undefined;
  // It waits for a block that is slow to come, and goes on by itself.
  setTimeout(() => chain.block(), 100);
  const { height } = await runBriefly();
  expect(await run()).toMatchObject({ height });
  expect([chain.balance(to), chain.nonce(from)]).toEqual([5n, 1]);
});

test('a payment whose place another one took is told as not made, and the next run makes it', async () => {
  const { from, to, run, runBriefly } = people();
  lose('before');
  await expect(runBriefly()).rejects.toThrow('may still be made');
  chain.before = () => undefined;
  chain.nonces.set(from, 1); // another program with the same key
  await expect(run()).rejects.toThrow('was not made');
  expect(chain.balance(to)).toBe(0n);
  await run();
  expect(chain.balance(to)).toBe(5n);
});

test('a payment that was replaced is told as replaced and not as made', async () => {
  const { from, to, sender, run, runBriefly } = people();
  lose('before');
  await expect(runBriefly()).rejects.toThrow('may still be made');
  chain.before = () => undefined;
  const { address: spare } = makeAccount(store, 'spare');
  await sender.replace('rent', (slot) => buildInstantPayment(CHAIN_ID, { ...slot, to: spare, amount: '1' }));
  await expect(run()).rejects.toThrow('was replaced');
  expect([chain.balance(to), chain.balance(spare), chain.nonce(from)]).toEqual([0n, 1n, 1]);
});
