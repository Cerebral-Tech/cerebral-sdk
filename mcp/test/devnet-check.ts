/**
 * Contract tests of the server against a real devnet of cerebral-node: a real
 * MCP client speaks to the built server over stdio, and the server to the
 * devnet's gateway. No CI job runs this: the node is not public.
 *
 * Usage: npm run test:devnet -- [<cerebral-node checkout>]
 *
 * Without an argument the checkout is that of CEREBRAL_NODE_CHECKOUT. DEVNET_BIN
 * names a folder with the built programs, and without it cargo builds them.
 */

import { deepEqual, equal, match, notEqual, ok } from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DomainTag, buildInstantPayment, buildMandateCreate, bytesToHex, encodeSignedTx, encodeTransaction, transactionId, type Transaction } from '@cerebral/sdk';
import { startDevnet, type Devnet, type DevnetAccount } from '@cerebral/sdk/devnet';
import { REVISIONS, connect, type Connected } from './client.ts';

const [checkout = process.env['CEREBRAL_NODE_CHECKOUT']] = process.argv.slice(2);
if (!checkout) {
  console.error('usage: npm run test:devnet -- <cerebral-node checkout>');
  process.exit(2);
}

let devnet: Devnet;
before(async () => {
  devnet = await startDevnet({ checkout });
});
after(() => devnet?.stop());

/** Sign as the holder of the key does, in this test and never in the server. */
async function signed({ signer }: DevnetAccount, tx: Transaction): Promise<{ raw: string; id: string }> {
  const { signature } = await signer.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });
  return { raw: bytesToHex(encodeSignedTx({ tx, signature })), id: `tx:${transactionId(tx)}` };
}
/** Look a transaction up until a block holds it. */
async function inBlock({ call }: Connected, id: string): Promise<any> {
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((done) => setTimeout(done, 500))) {
    const found = await call('get_transaction', { id });
    if (found.state === 'in_block') return found;
    equal(found.state, 'not_in_a_block');
  }
  throw new Error(`no block holds ${id}`);
}
/** Start the server for the devnet, do `work` and end it. */
async function served(env: Record<string, string>, revision: (typeof REVISIONS)[number], work: (server: Connected) => Promise<void>): Promise<void> {
  const server = await connect({ CEREBRAL_GATEWAY_URL: devnet.gatewayUrl, ...env }, revision);
  try {
    await work(server);
  } finally {
    await server.client.close();
  }
}

for (const revision of REVISIONS) {
  test(`status, account, submit, lookup and history over revision ${revision}`, async (t) => {
    await served({ CEREBRAL_CHAIN_ID: devnet.chainId, CEREBRAL_MCP_SUBMIT: 'on' }, revision, async (server) => {
      const { call } = server;
      const [payer, payee] = devnet.accounts;

      const status = await call('get_chain_status');
      equal(status.chainId, devnet.chainId);
      ok(status.height > 0);
      equal(status.submitting, true);

      const before = await call('get_account', { account: payer.address });
      const earlier = await call('get_account', { account: payee.address });
      equal(before.exists, true);
      equal(typeof before.balance, 'string');

      const payment = await signed(payer, buildInstantPayment(devnet.chainId, { from: payer.address, to: payee.address, amount: '1234', nonce: BigInt(before.nonce) }));
      equal((await call('get_transaction', { id: payment.id })).state, 'not_in_a_block');
      const sent = await call('submit_signed_transaction', { signedTransaction: payment.raw });
      deepEqual([sent.isError, sent.id, sent.kind, sent.signer, sent.nonce], [false, payment.id, 'instant_payment', payer.address, before.nonce]);
      ok(['waits', 'in_block'].includes(sent.state), JSON.stringify(sent));

      const { transaction } = await inBlock(server, payment.id);
      deepEqual([transaction.kind, transaction.signer, transaction.fields], ['instant_payment', payer.address, { to: payee.address, amount: '1234' }]);

      // A client that tries again gives the same bytes, and the payee is paid once.
      const again = await call('submit_signed_transaction', { signedTransaction: payment.raw });
      deepEqual([again.state, again.height], ['in_block', transaction.height]);
      const now = await call('get_account', { account: payee.address });
      equal(BigInt(now.balance), BigInt(earlier.balance) + 1234n);
      equal(BigInt((await call('get_account', { account: payer.address })).balance), BigInt(before.balance) - 1234n - BigInt(transaction.fee));

      const { nonce } = await call('get_account', { account: payer.address });
      const mandate = await signed(payer, buildMandateCreate(devnet.chainId, { from: payer.address, payee: payee.address, capPerPeriod: '50', periodBlocks: 10, termBlocks: 100, nonce: BigInt(nonce) }));
      await call('submit_signed_transaction', { signedTransaction: mandate.raw });
      equal((await inBlock(server, mandate.id)).transaction.fields.capPerPeriod, '50');

      const first = await call('get_account_history', { account: payer.address, limit: 1 });
      deepEqual(first.items.map(({ id, kind }: any) => [id, kind]), [[mandate.id, 'mandate_create']]);
      const second = await call('get_account_history', { account: payer.address, limit: 1, cursor: first.nextCursor });
      deepEqual(second.items.map(({ id, kind }: any) => [id, kind]), [[payment.id, 'instant_payment']]);
      t.diagnostic(`paid by ${payment.id} in block ${transaction.height}`);
      t.diagnostic(`the server's log:\n${server.log().trimEnd()}`);
    });
  });
}

test('a refusal of the node is unknown and not a failure, with its reason', async () => {
  await served({ CEREBRAL_MCP_SUBMIT: 'on' }, '2026-07-28', async ({ call }) => {
    const [payer, payee] = devnet.accounts;
    const { nonce, balance } = await call('get_account', { account: payer.address });
    const pay = (at: number, amount: string) => signed(payer, buildInstantPayment(devnet.chainId, { from: payer.address, to: payee.address, amount, nonce: BigInt(at) }));
    const tooMuch = await call('submit_signed_transaction', { signedTransaction: (await pay(nonce, `${balance}0`)).raw });
    deepEqual([tooMuch.isError, tooMuch.state, tooMuch.reason], [false, 'unknown', 'insufficient_balance']);
    const old = await call('submit_signed_transaction', { signedTransaction: (await pay(0, '7')).raw });
    deepEqual([old.state, old.reason], ['unknown', 'nonce_too_low']);
    match(old.notKnown, /does not mean that it failed/);
  });
});

test('bytes for another chain, or for a server that is switched off, are not sent', async () => {
  const [payer, payee] = devnet.accounts;
  const other = 'd2'.repeat(32);
  notEqual(other, devnet.chainId);
  const waiting = async (): Promise<number> => (await devnet.gateway.getChainStatus()).mempoolSize;
  const { nonce } = await devnet.gateway.getAccount(payer.address);
  const tx = (chainId: string): Transaction => buildInstantPayment(chainId, { from: payer.address, to: payee.address, amount: '9', nonce: BigInt(nonce) });
  await served({ CEREBRAL_MCP_SUBMIT: 'on' }, '2026-07-28', async ({ call }) => {
    equal((await call('submit_signed_transaction', { signedTransaction: (await signed(payer, tx(other))).raw })).error, 'wrong_chain');
  });
  await served({}, '2026-07-28', async ({ call }) => {
    equal((await call('get_chain_status')).submitting, false);
    equal((await call('submit_signed_transaction', { signedTransaction: (await signed(payer, tx(devnet.chainId))).raw })).error, 'submit_off');
  });
  await served({ CEREBRAL_CHAIN_ID: other }, '2026-07-28', async ({ call }) => {
    equal((await call('get_chain_status')).error, 'wrong_chain');
  });
  equal(await waiting(), 0);
  equal((await devnet.gateway.getAccount(payer.address)).nonce, nonce);
});
