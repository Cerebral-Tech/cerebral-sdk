import { readFileSync } from 'node:fs';
import { GatewayClient, SafeSender, buildInstantPayment, buildMandateCreate, buildRefund, type SendOutcome, type TransactionBuilder } from '@cerebral/sdk';
import { beforeEach, expect, test } from 'vitest';
import { accountOf, makeAccount, type Account } from './account.ts';
import { CHAIN_ID, FakeChain } from './fake-chain.ts';
import { MemoryRecords } from './memory-records.ts';

let chain: FakeChain;
let gateway: GatewayClient;
let ada: Account;
let shop: Account;
const senders = new Map<string, SafeSender>();

beforeEach(() => {
  chain = new FakeChain();
  gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1', chainId: CHAIN_ID, fetch: chain.fetch });
  const records = new MemoryRecords();
  ada = makeAccount(records, 'ada');
  shop = makeAccount(records, 'shop');
  expect(accountOf(records, 'ada').address).toBe(ada.address);
  senders.clear();
  for (const one of [ada, shop]) {
    chain.balances.set(one.address, 1_000_000n);
    senders.set(one.address, new SafeSender({ gateway, chainId: CHAIN_ID, from: one.address, signer: one.signer, store: records, pollMs: 1, settleMs: 1 }));
  }
});

const send = (from: Account, name: string, build: TransactionBuilder): Promise<SendOutcome> => (senders.get(from.address) as SafeSender).send(name, build);
const idOf = (outcome: SendOutcome): string =>
  outcome.match({ committed: ({ txId }) => txId, unknown: () => 'unknown', refused: ({ reason }) => reason, cannotCommit: () => 'cannotCommit', replaced: () => 'replaced' });
const pay = (from: Account, name: string, to: Account, amount: string): Promise<string> =>
  send(from, name, (slot) => buildInstantPayment(CHAIN_ID, { ...slot, to: to.address, amount })).then(idOf);
const refund = async (from: Account, name: string, to: Account, amount: string, paymentId: string): Promise<boolean | null> => {
  const id = idOf(await send(from, name, (slot) => buildRefund(CHAIN_ID, { ...slot, to: to.address, amount, paymentId })));
  const tx = await gateway.getTransaction(id);
  return tx.kind === 'refund' ? tx.linked : null;
};

test('the rules that it tells are those of a node, for the kinds that it takes', async () => {
  const contract = readFileSync(new URL('../../contract/openapi.json', import.meta.url), 'utf8');
  const node = JSON.parse(contract).paths['/v1/chain/params'].get.responses['200'].content['application/json'].examples;
  const { ledger } = (Object.values(node)[0] as { value: { ledger: { enabled_kinds: number[]; max_mandate_blocks: number; base_fee: string } } }).value;
  const told = (await gateway.getChainParams()).ledger;
  expect(told.enabledKinds).toEqual([0x01, 0x02, 0x20, 0x21, 0x22]);
  expect(told.enabledKinds.filter((kind) => !ledger.enabled_kinds.includes(kind))).toEqual([]);
  expect(told.maxMandateBlocks).toBe(ledger.max_mandate_blocks);
  expect(told.baseFee).toBe(ledger.base_fee);
});

test('a mandate may last as long as the rules say, and no longer', async () => {
  const month = 2_592_000;
  const { maxMandateBlocks } = (await gateway.getChainParams()).ledger;
  const mandate = (termBlocks: number): TransactionBuilder => (slot) => buildMandateCreate(CHAIN_ID, { ...slot, payee: shop.address, capPerPeriod: '5', periodBlocks: month, termBlocks });
  expect(idOf(await send(ada, 'twelve months', mandate(12 * month)))).toMatch(/^[0-9a-f]{64}$/);
  expect(idOf(await send(ada, 'too long', mandate(maxMandateBlocks + 1)))).toBe('term_out_of_range');
});

test('a refund is linked while it answers a payment to its signer and stays within it', async () => {
  const paid = await pay(ada, 'order', shop, '100');
  const other = await pay(shop, 'other', ada, '100');
  expect(await refund(shop, 'part', ada, '60', paid)).toBe(true);
  expect(await refund(shop, 'too much', ada, '41', paid)).toBe(false);
  expect(await refund(shop, 'the rest', ada, '40', paid)).toBe(true);
  expect(await refund(shop, 'its own payment', ada, '1', other)).toBe(false);
  expect(await refund(shop, 'no payment', ada, '1', 'ab'.repeat(32))).toBe(false);
});
