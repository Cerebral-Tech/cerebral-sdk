/**
 * The observer against a real devnet of cerebral-node: accounts of this test
 * make each pattern with signed transactions, and a real MCP client asks the
 * built server what was seen. No CI job runs this: the node is not public.
 *
 * Usage: npm run test:observer-devnet -- [<cerebral-node checkout>]
 *
 * It takes ports from 26180 up, or from DEVNET_PORT. DEVNET_BIN names a folder
 * with the built programs. A busy disk can make blocks slow, so it waits long.
 */

import { deepEqual, equal, ok } from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DomainTag, buildInstantPayment, buildMandateCollect, buildMandateCreate, buildProtectedPayment, buildRefund, buildReversalRefuse, buildReversalRequest, bytesToHex, encodeSignedTx,
  encodeTransaction, transactionId, type Transaction,
} from '@cerebral/sdk';
import { startDevnet, type Devnet } from '@cerebral/sdk/devnet';
import { ed25519Key } from '../../src/devnet-keys.ts';
import { served, type Connected } from './client.ts';

const [checkout = process.env['CEREBRAL_NODE_CHECKOUT']] = process.argv.slice(2);
if (!checkout) {
  console.error('usage: npm run test:observer-devnet -- <cerebral-node checkout>');
  process.exit(2);
}
const FAKE = fileURLToPath(new URL('./observer-server.ts', import.meta.url));
const PATIENCE = 600_000;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

let devnet: Devnet;
before(async () => {
  devnet = await startDevnet({ checkout, port: Number(process.env['DEVNET_PORT'] ?? 26180), waitSeconds: 300 });
});
after(() => devnet?.stop());

/** An account that signs in this test, and never in the server. */
class Account {
  nonce = 0;
  readonly address: string;
  private readonly sign: (bytes: string) => Promise<string>;
  constructor(address: string, sign: (bytes: string) => Promise<string>) {
    this.address = address;
    this.sign = sign;
  }
  static fresh(): Account {
    const { address, signDigest } = ed25519Key(randomBytes(32));
    return new Account(address, async (bytes) => signDigest(createHash('sha256').update(`${DomainTag.Transaction}\0`).update(bytes, 'hex').digest()).toString('hex'));
  }
  /** Sign the next transaction and hand it to the gateway. */
  async send(build: (slot: { from: string; nonce: bigint }) => Transaction): Promise<string> {
    const tx = build({ from: this.address, nonce: BigInt(this.nonce) });
    const raw = bytesToHex(encodeSignedTx({ tx, signature: await this.sign(bytesToHex(encodeTransaction(tx))) }));
    for (;;) {
      const said = await devnet.gateway.submitTransaction(raw).catch((error: { details?: { httpStatus?: number } }) => {
        if (error.details?.httpStatus !== 429) throw error;
        return undefined;
      });
      if (said?.waits) break;
      if (said && !/full|duplicate/.test(said.reason)) throw new Error(`refused: ${said.reason}`);
      await pause(1000);
    }
    this.nonce += 1;
    await pause(120); // within the rate of the gateway, with room for the observer
    return transactionId(tx);
  }
  pay(to: Account, amount: number): Promise<string> {
    return this.send((slot) => buildInstantPayment(devnet.chainId, { ...slot, to: to.address, amount: String(amount) }));
  }
}
/** Wait until blocks hold all that these accounts have sent. */
async function settled(...accounts: Account[]): Promise<void> {
  for (const end = Date.now() + PATIENCE; Date.now() < end; await pause(500)) {
    const nonces: number[] = [];
    for (const { address } of accounts) nonces.push((await devnet.gateway.getAccount(address)).nonce);
    if (nonces.every((nonce, i) => nonce === accounts[i]!.nonce)) return;
  }
  throw new Error('no block took the transactions');
}
async function seen({ call }: Connected): Promise<any> {
  const { height } = await devnet.gateway.getChainStatus();
  for (const end = Date.now() + PATIENCE; Date.now() < end; await pause(1000)) {
    const status = await call('get_observer_status');
    if (status.seenTo >= height) return status;
  }
  throw new Error('the observer did not get there');
}

test('each pattern, made with real transactions, is seen and can be asked about', async (t) => {
  const { chainId } = devnet;
  const [one, two] = devnet.accounts.map(({ address, signer }) => new Account(address, async (bytes) => (await signer.sign({ domain: DomainTag.Transaction, bytes })).signature)) as [Account, Account];
  const env = { CEREBRAL_GATEWAY_URL: devnet.gatewayUrl, CEREBRAL_CHAIN_ID: chainId, CEREBRAL_OBSERVER: 'on', CEREBRAL_OBSERVER_FROM: '1', FAKE_MODEL: 'honest' };
  const news = Array.from({ length: 10 }, () => Account.fresh());
  const spreader = Account.fresh();
  const expected: Array<[string, string, string | null]> = [];
  let live: any[] = [];

  await served(env, async (server) => {
    for (const account of news) await one.pay(account, 20_000);
    await two.pay(spreader, 60_000);
    await settled(one, two);
    for (const account of news) await account.pay(two, 2000);
    await settled(...news);
    // The account of the faucet's money is new itself, and paid ten.
    expected.push(['new_accounts_from_one_funder', 'funder', one.address], ['fan_out_from_new_account', 'sender', one.address]);

    for (const account of news) await spreader.pay(account, 2000);
    await settled(spreader);
    expected.push(['fan_out_from_new_account', 'sender', spreader.address]);

    for (let i = 0; i < 20; i += 1) {
      await two.pay(one, 1);
      if (i === 9) await settled(two);
    }
    await settled(two);
    expected.push(['tiny_payments', 'sender', two.address], ['tiny_payments', 'receiver', one.address]);

    const [a, b, c] = news as [Account, Account, Account];
    for (const [from, to] of [[a, b], [b, c], [c, a]] as const) {
      await from.pay(to, 9000);
      await settled(from);
    }
    expected.push(['circle', 'member', null]);

    const paid = await one.pay(two, 5000);
    await settled(one);
    for (let i = 0; i < 10; i += 1) await two.send((slot) => buildRefund(chainId, { ...slot, paymentId: paid, to: one.address, amount: '10' }));
    await settled(two);
    expected.push(['refund_series', 'sender', two.address]);

    const held: string[] = [];
    for (let i = 0; i < 5; i += 1) held.push(await one.send((slot) => buildProtectedPayment(chainId, { ...slot, to: two.address, amount: String(2000 + i), windowBlocks: 500 })));
    await settled(one);
    for (const paymentId of held) await one.send((slot) => buildReversalRequest(chainId, { ...slot, paymentId }));
    await settled(one);
    for (const paymentId of held.slice(0, 3)) {
      await two.send((slot) => buildReversalRefuse(chainId, { ...slot, paymentId }));
      await settled(two); // the pool takes an answer at the account's next nonce alone
    }
    for (const role of ['sender', 'receiver'] as const) {
      const { address } = role === 'sender' ? one : two;
      expected.push(['held_payments_called_back', role, address], ['dispute_series', role, address]);
    }

    for (const payer of news.slice(3, 6)) {
      const mandateId = await payer.send((slot) => buildMandateCreate(chainId, { ...slot, payee: two.address, capPerPeriod: '1500', periodBlocks: 100, termBlocks: 1000 }));
      await settled(payer);
      await two.send((slot) => buildMandateCollect(chainId, { ...slot, mandateId, amount: '1500' }));
      await settled(two);
    }
    expected.push(['debit_at_limit_at_once', 'payee', two.address]);

    const status = await seen(server);
    equal(status.unread, 0);
    ({ findings: live } = await server.call('list_findings', { limit: 20 }));
    const first = new Map(live.map((finding) => [[finding.pattern, finding.role, finding.account].join(), finding]));
    for (const name of expected) ok(first.has(name.join()), `${name[0]} (${name[1]}) was not seen`);
    deepEqual(new Set(first.keys()), new Set(expected.map((name) => name.join())), 'and nothing else');

    for (const { id, pattern, transactions } of live) {
      for (const tx of [transactions[0], transactions.at(-1)]) equal((await server.call('get_transaction', { id: tx })).state, 'in_block');
      t.diagnostic(`${id} ${pattern}, ${transactions.length} transactions`);
    }
    const answered = await server.call('ask_observer', { question: 'What was seen at this account?', account: spreader.address });
    deepEqual([answered.orderedBy, answered.refusedFor], ['model', null]);
    t.diagnostic(answered.answer);
    t.diagnostic(answered.label);
  }, { server: FAKE });

  // A new process reads the chain again and finds the same.
  await served(env, async (server) => {
    await seen(server);
    const { findings } = await server.call('list_findings', { limit: 20 });
    const known = new Set(live.map(({ id }) => id));
    deepEqual(findings.filter(({ id }: any) => known.has(id)), live);
    t.diagnostic(`after a restart ${known.size} findings are the same`);
  }, { server: FAKE });
});
