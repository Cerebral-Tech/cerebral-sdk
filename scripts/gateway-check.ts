/**
 * Pay, make and collect under a mandate, and reverse a protected payment on a
 * running devnet, through the built package as an app uses it: `GatewayClient`
 * reads, a `CerebralClient` signs and `SafeSender` sends. Answers are lost on
 * the way and the app ends in the middle, and still each is paid once.
 * scripts/devnet-test.sh starts the devnet and runs this.
 *
 * Usage: node scripts/gateway-check.ts <the gateway's address> <the devnet's genesis.bin>
 *
 * The device's enclave is played here by test keys that the devnet's faucet
 * funds. The store is a file, so that an app that starts again has only what
 * a real one would.
 */

import { deepEqual, equal, ok } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CerebralClient,
  GatewayClient,
  SafeSender,
  buildInstantPayment,
  buildMandateCollect,
  buildMandateCreate,
  buildProtectedPayment,
  buildReversalAccept,
  buildReversalRequest,
  networkFromGenesis,
  type ChainBlock,
  type CommittedPayment,
  type FetchLike,
  type GatewayFetch,
  type CerebralError,
  type SendOutcome,
  type TransactionBuilder,
} from '@cerebral/sdk';
import { ed25519Key, p256Key, type TestKey } from './test-keys.ts';

const [address, genesisFile] = process.argv.slice(2);
if (address === undefined || genesisFile === undefined) {
  console.error("usage: node scripts/gateway-check.ts <the gateway's address> <the devnet's genesis.bin>");
  process.exit(2);
}
const say = (text: string): void => console.log(`${new Date().toISOString().slice(11, 23)} ${text}`);
const short = (hex: string): string => `${hex.slice(0, 12)}...`;

/** What happens to the next submits, first to last: `lost` arrives and its answer does not, `never` does not arrive. */
const faults: Array<'lost' | 'never'> = [];
const faultyFetch: GatewayFetch = async (url, init) => {
  const fault = url.endsWith('/v1/submit_tx') ? faults.shift() : undefined;
  if (fault === 'never') throw new Error('the connection broke before the request arrived');
  const answer = await fetch(url, init);
  if (fault === 'lost') throw new Error('the connection broke before the answer came');
  return answer;
};

const chainId = (await new GatewayClient({ baseUrl: address }).getChainStatus()).chainId;
const network = networkFromGenesis(readFileSync(genesisFile), chainId);
const gateway = new GatewayClient({ baseUrl: address, network, fetch: faultyFetch });
const { ledger, validators } = await gateway.getChainParams();
say(`the gateway serves chain ${short(chainId)}, with the ${validators.length} validators and ${ledger.enabledKinds.length} kinds of its genesis file`);

/** The client of the enclave of a device that holds `key`. It is asked to sign and for nothing else. */
function enclaveOf(key: TestKey): CerebralClient {
  const enclave: FetchLike = async (url, init) => {
    ok(url.endsWith('/rpc'), `the enclave was asked for ${url}`);
    const { id, method, params } = JSON.parse(init?.body ?? '');
    const results: Record<string, () => unknown> = {
      'enclave.handshake.challenge': () => ({ challenge: 'devnet' }),
      'enclave.handshake.complete': () => ({ token: 'devnet', scopes: ['sign'], ttlSeconds: 3600 }),
      'enclave.sign': () => {
        const digest = createHash('sha256').update(`${params.domain}\0`).update(params.bytes, 'hex').digest();
        return { signer: key.address, signature: key.signDigest(digest).toString('hex') };
      },
    };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: results[method]?.() }));
  };
  const attestation = { getAttestation: async () => ({ platform: 'android' as const, payload: 'devnet' }) };
  return new CerebralClient({ chainId, attestation, fetch: enclave });
}

const folder = mkdtempSync(join(tmpdir(), 'cerebral-gateway-check.'));
const store = {
  getItem: (name: string): string | null => {
    const file = join(folder, encodeURIComponent(name).slice(-80));
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  },
  setItem: (name: string, value: string): void => writeFileSync(join(folder, encodeURIComponent(name).slice(-80)), value),
};
/** The sender of an app that has just started: it knows what the store holds and nothing more. */
const appOf = (key: TestKey, waitMs = 30_000): SafeSender =>
  new SafeSender({ gateway, chainId, from: key.address, signer: enclaveOf(key), store, waitMs, pollMs: 400, settleMs: 2_000 });

const stateOf = (outcome: SendOutcome): string =>
  outcome.match({
    committed: ({ height }) => `committed at height ${height}`,
    unknown: ({ waits, reason }) => `unknown (${reason ?? (waits ? 'it waits for a block' : 'no answer yet')})`,
    refused: ({ reason }) => `refused (${reason})`,
    cannotCommit: () => 'cannot commit',
    replaced: ({ height }) => `replaced at height ${height}`,
  });
function paidBy(what: string, outcome: SendOutcome): CommittedPayment {
  say(`${what}: ${stateOf(outcome)}`);
  const not = (): never => {
    throw new Error(`${what} is ${stateOf(outcome)}`);
  };
  return outcome.match({ committed: (payment) => payment, unknown: not, refused: not, cannotCommit: not, replaced: not });
}

// New accounts, so that this runs beside devnet-check.ts on one devnet: a phone's P-256 key and a shop's Ed25519 key.
const [phone, shop] = [p256Key(), ed25519Key(0xd4)];
for (const [who, key] of [['the phone', phone], ['the shop', shop]] as const) {
  for (;;) {
    try {
      const { amount, tx } = await gateway.fundAccount(key.address);
      say(`the faucet pays ${who} ${amount}, transaction ${short(tx)}`);
      break;
    } catch (error) {
      const { reason, retryAfterMs } = (error as { details?: { reason?: string; retryAfterMs?: number } }).details ?? {};
      if (reason !== 'faucet_window') throw error; // the faucet pays one caller once a second
      await new Promise((done) => setTimeout(done, retryAfterMs ?? 1_000));
    }
  }
}

// Follow every block of all that is done here, from the present one.
// It has a client of its own, whose requests are counted: the stream gives each block whole, so none is read by its height.
const asked: string[] = [];
const follower = new GatewayClient({
  baseUrl: address,
  network,
  fetch: (url, init) => {
    asked.push(new URL(url).pathname);
    return fetch(url, init);
  },
});
const from = (await gateway.getChainStatus()).height;
const seen: ChainBlock[] = [];
const troubles: string[] = [];
const stop = new AbortController();
const following = (async () => {
  for await (const block of follower.followBlocks({ after: from, signal: stop.signal, onTrouble: ({ message }) => troubles.push(message) })) seen.push(block);
})();
while (!(await gateway.getAccount(shop.address)).exists) await new Promise((done) => setTimeout(done, 300));

const committed: CommittedPayment[] = [];
/** Whether an app has only to wait: a node holds the payment, or the call ran out of time. */
const onlyWaits = (outcome: SendOutcome): boolean => {
  const no = (): boolean => false;
  return outcome.match({ unknown: ({ waits, reason }) => waits || reason === 'time_up', committed: no, refused: no, cannotCommit: no, replaced: no });
};
/**
 * Pay, and go on with a payment that only waits, as an app is told to: on a
 * busy machine a block can be long in coming. Any other reason fails, since
 * the call had to get over that by itself.
 */
const send = async (key: TestKey, name: string, build: TransactionBuilder, waitMs?: number): Promise<CommittedPayment> => {
  let outcome = await appOf(key, waitMs).send(name, build);
  for (const end = Date.now() + 300_000; onlyWaits(outcome) && Date.now() < end; ) {
    say(`${name}: ${stateOf(outcome)}, so it goes on`);
    await new Promise((done) => setTimeout(done, 500));
    outcome = await appOf(key).resume(name);
  }
  const payment = paidBy(name, outcome);
  committed.push(payment);
  return payment;
};

// 1. Pay, and lose the first answer.
const shopHad = BigInt((await gateway.getAccount(shop.address)).balance);
const order = (slot: { from: string; nonce: number }) => buildInstantPayment(chainId, { ...slot, to: shop.address, amount: '200000' });
faults.push('lost');
// One call has to find it, however long that takes: nothing here goes on with it.
const paid = paidBy('order 1, its answer lost', await appOf(phone, 300_000).send('order 1, its answer lost', order));
committed.push(paid);
equal((await gateway.getAccount(shop.address)).balance, String(shopHad + 200_000n));

// The app ends before the bytes leave the device, starts again and finishes.
faults.push('never');
const cut = await appOf(phone, 0).send('order 2, the app ends', order);
say(`order 2 when the app ends: ${stateOf(cut)}`);
ok(stateOf(cut).startsWith('unknown'));
deepEqual(await appOf(phone).unfinished(), ['order 2, the app ends']);
committed.push(paidBy('order 2 after the app starts again', await appOf(phone).resume('order 2, the app ends')));
// Asked again, it is not paid again.
equal(paidBy('order 1 asked for again', await appOf(phone).send('order 1, its answer lost', order)).txId, paid.txId);
equal((await gateway.getAccount(shop.address)).balance, String(shopHad + 400_000n));
equal((await gateway.getAccount(phone.address)).nonce, 2);

// 2. A payment past the balance is unknown with its reason, and is replaced at its nonce by one that goes through.
const dear = await appOf(phone).send('too dear', (slot) => buildInstantPayment(chainId, { ...slot, to: shop.address, amount: '900000000' }));
say(`too dear: ${stateOf(dear)}`);
equal(stateOf(dear), 'unknown (insufficient_balance)');
const small: TransactionBuilder = (slot) => buildInstantPayment(chainId, { ...slot, to: shop.address, amount: '1' });
const instead = await appOf(phone).replace('too dear', small);
say(`its replacement: ${stateOf(instead)}`);
const none = (): never => {
  throw new Error(`the replacement is ${stateOf(instead)}`);
};
// The name is told as replaced and never as paid, with what was paid instead.
const { paid: body, ...replaced } = instead.match({ replaced: (payment) => payment, committed: none, unknown: none, refused: none, cannotCommit: none });
deepEqual([replaced.nonce, replaced.txIds.length, replaced.txIds.indexOf(replaced.txId), 'amount' in body && body.amount], [2, 2, 1, 1n]);
committed.push(replaced);

// 3. A mandate, and a collection under it by the shop.
// Its call has far less time than a block takes, so that the app has to go on with it.
const mandate = await send(
  phone,
  'mandate',
  (slot) => buildMandateCreate(chainId, { ...slot, payee: shop.address, capPerPeriod: '40000', periodBlocks: 1000, termBlocks: 5000 }),
  50,
);
equal(mandate.nonce, 3);
await send(shop, 'collection', (slot) => buildMandateCollect(chainId, { ...slot, mandateId: mandate.txId, amount: '15000' }));
const terms = await gateway.getMandate(mandate.txId);
deepEqual([terms.state, terms.payer, terms.payee, terms.collections.map(({ amount }) => amount)], ['active', phone.address, shop.address, ['15000']]);
say(`the mandate is ${terms.state}, with 15000 of ${terms.capPerPeriod} collected`);

// 4. A protected payment, asked back and given back.
const before = await gateway.getAccount(phone.address);
const held = await send(phone, 'protected payment', (slot) =>
  buildProtectedPayment(chainId, { ...slot, to: shop.address, amount: '70000', windowBlocks: 1000 }),
);
equal((await gateway.getPayment(held.txId)).state, 'held');
await send(phone, 'request for it back', (slot) => buildReversalRequest(chainId, { ...slot, paymentId: held.txId }));
equal((await gateway.listReversalRequests(shop.address, { role: 'receiver' })).requests[0]?.paymentId, held.txId);
await send(shop, 'its reversal', (slot) => buildReversalAccept(chainId, { ...slot, paymentId: held.txId }));
const reversed = await gateway.getPayment(held.txId);
deepEqual([reversed.state, reversed.outcome, reversed.toSender, reversed.toReceiver], ['ended', 'accepted', '70000', '0']);
const after = await gateway.getAccount(phone.address);
const fees = BigInt(before.balance) - BigInt(after.balance);
ok(fees > 0n && fees < 70_000n, `the phone lost ${fees}`);
say(`the protected payment is ${reversed.state} as ${reversed.outcome}: 70000 came back, and ${fees} went in fees`);

// 5. The store is lost. The app recovers it, and only then pays anything again.
rmSync(folder, { recursive: true });
mkdirSync(folder);
const at = (await gateway.getAccount(phone.address)).nonce;
let used = 0;
const cost = await appOf(phone).recover().catch((error: CerebralError) => error.details?.unsettled);
equal(cost, 16);
const { settledBelow, lost } = await appOf(phone).recover({
  waitMs: 300_000,
  settle: (slot) => {
    used += 1;
    return buildInstantPayment(chainId, { ...slot, to: shop.address, amount: '1' });
  },
});
deepEqual([settledBelow, lost, used], [at + 16, [], 16]);
// The app is ended before it has read the history. Its next start pays nothing, and finds the way back at no cost.
const reason = (error: CerebralError) => error.details?.reason;
equal(await appOf(phone).send('order 1', order).then(() => 'sent', reason), 'history_not_read');
deepEqual(await appOf(phone).recover(), { settledBelow, lost });
await appOf(phone).confirmHistoryRead(settledBelow);
ok((await gateway.getAccount(phone.address)).nonce >= settledBelow);
say(`the store was lost: ${used} payments used up the nonces ${at} to ${settledBelow - 1}, at which a lost one could have waited`);
const again = await send(phone, 'order 3, after the loss', order);
ok(again.nonce >= settledBelow);

// 6. The app's folder is put back from a backup. Nothing in it tells, so the app says so.
const backup = `${folder}-backup`;
cpSync(folder, backup, { recursive: true });
await send(phone, 'order 4, after the backup', order);
rmSync(folder, { recursive: true });
cpSync(backup, folder, { recursive: true });
rmSync(backup, { recursive: true });
equal(await appOf(phone).recover().then(() => 'recovered', reason), 'nothing_lost');
const { nonce: next } = await gateway.getAccount(phone.address);
const put = await appOf(phone).recover({
  restored: 'the backup',
  waitMs: 300_000,
  settle: (slot) => buildInstantPayment(chainId, { ...slot, to: shop.address, amount: '1' }),
});
equal(put.settledBelow, next + 16);
deepEqual(put.lost, ['order 3, after the loss']);
equal(await appOf(phone).send('order 4, after the backup', order).then(() => 'sent', reason), 'history_not_read');
await appOf(phone).confirmHistoryRead(put.settledBelow);
say(`a backup was put back and declared: the order made after it is held until the history is read, from nonce ${put.settledBelow}`);

// The blocks followed hold each transaction once, with no gap and no double.
const last = Math.max(...committed.map(({ height }) => height));
while ((seen.at(-1)?.height ?? 0) < last) await new Promise((done) => setTimeout(done, 200));
stop.abort();
await following;
deepEqual(seen.map(({ height }) => height), seen.map((_, i) => from + 1 + i));
deepEqual(troubles, []);
// Its start may meet a block that was made while the stream opened. All others come from the stream.
const read = asked.filter((path) => path.startsWith('/v1/blocks/')).length;
deepEqual(asked.filter((path) => !path.startsWith('/v1/blocks/')), ['/v1/chain/status', '/v1/events', '/v1/chain/status']);
ok(read <= 1, `${read} blocks were read by their height`);
// What the stream gave is what a read gives.
for (const block of seen.filter(({ txIds, transitions }) => txIds.length + transitions.length > 0)) {
  const { height, hash, parent, txIds, transitions } = await gateway.getBlock(block.height);
  deepEqual(block, { height, hash, parent, txIds, transitions });
}
say(`the follower took ${seen.length - read} blocks from the stream alone and read ${read} by its height, with ${asked.length} requests`);
const inBlocks = seen.flatMap(({ txIds }) => txIds);
for (const { txId, height } of committed) {
  equal(inBlocks.filter((id) => id === txId).length, 1);
  ok(seen.find((block) => block.height === height)?.txIds.includes(txId));
}
const history: string[] = [];
for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(phone.address, { limit: 3, cursor }))) {
  history.push(...items.flatMap((item) => (item.type === 'tx' ? [item.id] : [])));
}
equal(new Set(history).size, history.length);
for (const { txId } of committed) equal(history.filter((id) => id === txId).length, 1);
say(`${seen.length} blocks followed from height ${from + 1} to ${seen.at(-1)?.height}, each once, with all ${committed.length} transactions in them and in the history`);
rmSync(folder, { recursive: true });
say('paid, collected under a mandate and reversed a protected payment');
