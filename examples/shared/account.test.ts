import { GatewayClient, SafeSender, buildInstantPayment } from '@cerebral/sdk';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { accountOf, connect, pay } from './account.ts';
import { CHAIN_ID, FakeChain } from './fake-chain.ts';
import { MemoryRecords } from './memory-records.ts';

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
  expect((await connect(store)).chainId).toBe(CHAIN_ID);
  store.setItem('chain', 'c2'.repeat(32));
  await expect(connect(store)).rejects.toThrow('serves another network');
});

test('an account has one key, which is made at its first use', () => {
  const { address } = accountOf(store, 'shop');
  expect(accountOf(store, 'shop').address).toBe(address);
  expect(accountOf(store, 'spare').address).not.toBe(address);
});

test('a payment in doubt is told as one that may still be made, and is not made again', async () => {
  const { address: from, signer } = accountOf(store, 'ada');
  const { address: to } = accountOf(store, 'bob');
  chain.balances.set(from, 1_000_000n);
  const gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, readRetries: 0 });
  const run = () => pay(new SafeSender({ gateway, chainId: CHAIN_ID, from, signer, store, waitMs: 40, pollMs: 1, settleMs: 1 }), 'rent', (slot) => buildInstantPayment(CHAIN_ID, { ...slot, to, amount: '5' }));
  chain.after = (path) => {
    if (path === '/v1/submit_tx') throw new Error('the answer was lost');
  };
  chain.auto = false;
  await expect(run()).rejects.toThrow('may still be made');
  chain.after = () => undefined;
  // It waits for a block that is slow to come, and goes on by itself.
  setTimeout(() => chain.block(), 100);
  const { height } = await run();
  expect(await run()).toMatchObject({ height });
  expect([chain.balance(to), chain.nonce(from)]).toEqual([5n, 1]);
});
