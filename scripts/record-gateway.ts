/**
 * Record what a devnet's gateway answers, for `src/recordings.test.ts` to run
 * the client against in CI. scripts/record-gateway.sh starts the devnet and
 * runs this.
 *
 * Usage: node scripts/record-gateway.ts <the gateway's address> <genesis.bin> <cerebral-node commit> <file>
 *
 * The answers are taken with plain fetch and kept as the text that came, so
 * the client that is tested has no part in them. Two accounts of fixed test
 * keys that the devnet's faucet funds sign what is sent.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  buildInstantPayment,
  buildMandateCancel,
  buildMandateCollect,
  buildMandateCreate,
  buildNameRegister,
  buildProtectedPayment,
  buildRefund,
  buildReversalAccept,
  buildReversalRefuse,
  buildReversalRequest,
  bytesToHex,
  encodeSignedTx,
  encodeTransaction,
  HANDLE_RULE,
  randomReference,
  transactionId,
  type Transaction,
} from '@cerebral/sdk';
import { ed25519Key, type TestKey } from './test-keys.ts';

const [gateway, genesisFile, commit, file] = process.argv.slice(2);
if (gateway === undefined || genesisFile === undefined || commit === undefined || file === undefined) {
  console.error("usage: node scripts/record-gateway.ts <the gateway's address> <genesis.bin> <cerebral-node commit> <file>");
  process.exit(2);
}

interface Exchange {
  name: string;
  method: string;
  path: string;
  body?: string;
  status: number;
  headers: Record<string, string>;
  text: string;
}

const exchanges: Exchange[] = [];
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Ask, and keep the answer under `name` when there is one. */
async function ask(name: string | undefined, path: string, body?: object): Promise<{ status: number; json: any }> {
  await pause(110); // the gateway takes 10 requests a second from one address
  const method = body === undefined ? 'GET' : 'POST';
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers = { 'content-type': 'application/json' };
  const answer = await fetch(`${gateway}${path}`, text === undefined ? {} : { method, headers, body: text });
  const said = await answer.text();
  if (name !== undefined) {
    const kept = ['content-type', 'cache-control', 'retry-after'].flatMap((header) => {
      const value = answer.headers.get(header);
      return value === null ? [] : [[header, value]];
    });
    exchanges.push({ name, method, path, ...(text ? { body: text } : {}), status: answer.status, headers: Object.fromEntries(kept), text: said });
  }
  return { status: answer.status, json: JSON.parse(said) };
}

async function eventually<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await pause(250)) {
    const got = await probe();
    if (got !== undefined) return got;
  }
  throw new Error(`${what}: not in 30 seconds`);
}

const chainId: string = (await ask('status', '/v1/chain/status')).json.chain_id;
const [ann, ben] = [ed25519Key(0xa1), ed25519Key(0xb2)];
const nonces = new Map([[ann, 0], [ben, 0]]);
const by = (key: TestKey): { from: string; nonce: number } => ({ from: key.address, nonce: nonces.get(key) as number });

function sign(key: TestKey, tx: Transaction): { id: string; raw: string } {
  const digest = createHash('sha256').update('cerebral:tx:v2\0').update(encodeTransaction(tx)).digest();
  return { id: transactionId(tx), raw: bytesToHex(encodeSignedTx({ tx, signature: key.signDigest(digest).toString('hex') })) };
}

const committed = (id: string): Promise<true> =>
  eventually(id, async () => ((await ask(undefined, `/v1/tx/${id}`)).status === 200 ? true : undefined));

/** Sign, send and see committed: the id. */
async function send(key: TestKey, tx: Transaction): Promise<string> {
  const { id, raw } = sign(key, tx);
  const { status, json } = await ask(undefined, '/v1/submit_tx', { tx: raw });
  if (status !== 202) throw new Error(`${tx.body.type}: ${status} ${JSON.stringify(json)}`);
  await committed(id);
  nonces.set(key, (nonces.get(key) as number) + 1);
  return id;
}

await ask('account_new', `/v1/accounts/${ann.address}`);
await ask('disputes_none', '/v1/disputes');
await ask('faucet', '/v1/faucet', { account: ann.address });
await ask('faucet_window', '/v1/faucet', { account: ben.address });
await eventually('the faucet', async () => ((await ask(undefined, '/v1/faucet', { account: ben.address })).status === 202 ? true : undefined));
for (const { address } of [ann, ben]) {
  await eventually('the funds', async () => ((await ask(undefined, `/v1/accounts/${address}`)).json.exists ? true : undefined));
}
await pause(1100);
await ask('faucet_account_exists', '/v1/faucet', { account: ann.address });

// The stream runs from here on, beside all that follows.
const ended = new AbortController();
const stream = await fetch(`${gateway}/v1/events`, { signal: ended.signal });
const events = { status: stream.status, contentType: stream.headers.get('content-type'), text: '' };
const listening = (async () => {
  const decoder = new TextDecoder();
  for await (const bytes of stream.body as unknown as AsyncIterable<Uint8Array>) {
    events.text += decoder.decode(bytes, { stream: true });
  }
})().catch(() => undefined);

// One payment by every answer a submit gives it, first to last.
const paid = sign(ann, buildInstantPayment(chainId, { ...by(ann), to: ben.address, amount: '200000', reference: randomReference() }));
await ask('tx_not_found', `/v1/tx/${paid.id}`);
await ask('submit_accepted', '/v1/submit_tx', { tx: paid.raw });
await ask('submit_already_pending', '/v1/submit_tx', { tx: paid.raw });
const other = sign(ann, buildInstantPayment(chainId, { ...by(ann), to: ben.address, amount: '1' }));
await ask('submit_duplicate_slot', '/v1/submit_tx', { tx: other.raw });
await committed(paid.id);
await ask('submit_nonce_too_low', '/v1/submit_tx', { tx: paid.raw });
nonces.set(ann, 1);
const dear = sign(ann, buildInstantPayment(chainId, { ...by(ann), to: ben.address, amount: '999999999' }));
await ask('submit_insufficient_balance', '/v1/submit_tx', { tx: dear.raw });
const elsewhere = sign(ann, buildInstantPayment('ee'.repeat(32), { ...by(ann), to: ben.address, amount: '1' }));
await ask('submit_wrong_chain', '/v1/submit_tx', { tx: elsewhere.raw });
await ask('submit_bad_tx_hex', '/v1/submit_tx', { tx: 'zz' });
await ask('submit_invalid_body', '/v1/submit_tx', {});

// A name: free, then of one account, which another cannot have and which has no second one.
await ask('name_free', '/v1/names/corner-shop');
const named = (key: TestKey, name: string): Transaction => buildNameRegister(chainId, { ...by(key), name, shown: HANDLE_RULE });
const register = await send(ann, named(ann, 'corner-shop'));
await ask('name_held', '/v1/names/corner-shop');
await ask('name_similar', '/v1/names/c0rnershop');
await ask('name_like_number', '/v1/names/shop-20261');
await ask('submit_name_taken', '/v1/submit_tx', { tx: sign(ben, named(ben, 'corner-sh0p')).raw });
await ask('submit_account_has_name', '/v1/submit_tx', { tx: sign(ann, named(ann, 'paper-moon')).raw });

const refund = await send(ben, buildRefund(chainId, { ...by(ben), paymentId: paid.id, to: ann.address, amount: '50000' }));
const held = { to: ben.address, amount: '7000', windowBlocks: 1000 };
const protect = (windowBlocks: number): Promise<string> => send(ann, buildProtectedPayment(chainId, { ...by(ann), ...held, windowBlocks }));
const settled = await protect(2);
const waiting = await protect(1000);
const requested = await protect(1000);
const request = await send(ann, buildReversalRequest(chainId, { ...by(ann), paymentId: requested }));
const accepted = await protect(1000);
await send(ann, buildReversalRequest(chainId, { ...by(ann), paymentId: accepted }));
const accept = await send(ben, buildReversalAccept(chainId, { ...by(ben), paymentId: accepted }));
const disputed = await protect(1000);
await send(ann, buildReversalRequest(chainId, { ...by(ann), paymentId: disputed }));
const refuse = await send(ben, buildReversalRefuse(chainId, { ...by(ben), paymentId: disputed }));
const mandate = { payee: ben.address, capPerPeriod: '40000', periodBlocks: 1000, termBlocks: 5000 };
const active = await send(ann, buildMandateCreate(chainId, { ...by(ann), ...mandate }));
const collect = await send(ben, buildMandateCollect(chainId, { ...by(ben), mandateId: active, amount: '10000' }));
await send(ben, buildMandateCollect(chainId, { ...by(ben), mandateId: active, amount: '5000' }));
const cancelled = await send(ann, buildMandateCreate(chainId, { ...by(ann), ...mandate }));
const cancel = await send(ann, buildMandateCancel(chainId, { ...by(ann), mandateId: cancelled }));
const expired = await send(ann, buildMandateCreate(chainId, { ...by(ann), ...mandate, periodBlocks: 1, termBlocks: 2 }));
await eventually('the end of a mandate', async () => ((await ask(undefined, `/v1/mandates/${expired}`)).json.state === 'expired' ? true : undefined));
await eventually('a settlement', async () => ((await ask(undefined, `/v1/payments/${settled}`)).json.state === 'ended' ? true : undefined));
ended.abort();
await listening;

await ask('params', '/v1/chain/params');
await ask('network', '/v1/network/status');
await ask('healthz', '/healthz');
await ask('readyz', '/readyz');
const transactions = {
  instant_payment: paid.id, refund, protected_payment: waiting, reversal_request: request, reversal_accept: accept,
  reversal_refuse: refuse, mandate_create: active, mandate_collect: collect, mandate_cancel: cancel, name_register: register,
};
let paidAt = 0;
for (const [kind, id] of Object.entries(transactions)) {
  const { json } = await ask(`tx_${kind}`, `/v1/tx/${id}`);
  paidAt ||= json.height;
}
await ask('block', `/v1/blocks/${paidAt}`);
await ask('block_next', `/v1/blocks/${paidAt + 1}`);
await ask('block_not_found', '/v1/blocks/999999999');
await ask('account', `/v1/accounts/${ann.address}`);
await ask('attestation_none', `/v1/accounts/${ann.address}/attestation`);
for (const [state, id] of Object.entries({ settled, waiting, requested, accepted, disputed })) {
  await ask(`payment_${state}`, `/v1/payments/${id}`);
}
await ask('payment_not_found', `/v1/payments/${'ee'.repeat(32)}`);
for (const [state, id] of Object.entries({ active, cancelled, expired })) await ask(`mandate_${state}`, `/v1/mandates/${id}`);
await ask('mandate_not_found', `/v1/mandates/${'ee'.repeat(32)}`);
await ask('disputes', '/v1/disputes');
await ask('reversal_requests', `/v1/accounts/${ben.address}/reversal-requests?role=receiver`);
await ask('mandates', `/v1/accounts/${ann.address}/mandates?role=payer`);

// Each paged list, by pages too small to hold it.
for (const [name, path] of Object.entries({
  history: `/v1/accounts/${ann.address}/history?limit=5`,
  held: `/v1/accounts/${ann.address}/held?role=sender&limit=2`,
  collections: `/v1/mandates/${active}?limit=1`,
})) {
  for (let page = 1, cursor = ''; ; page += 1) {
    const { json } = await ask(`${name}_page_${page}`, `${path}${cursor}`);
    if (json.next_cursor === null) break;
    cursor = `&cursor=${json.next_cursor}`;
  }
}
await ask('bad_account_hex', '/v1/accounts/xyz');
await ask('bad_cursor', '/v1/disputes?cursor=none');
await ask('not_found', '/v1/nowhere');

// Past the rate of one caller: the one refusal that says how long to wait.
const burst = await Promise.all(Array.from({ length: 30 }, () => fetch(`${gateway}/v1/chain/status`)));
const over = burst.find((answer) => answer.status === 429);
if (over === undefined) throw new Error('the gateway refused none of 30 requests at once');
exchanges.push({
  name: 'rate_limited', method: 'GET', path: '/v1/chain/status', status: 429,
  headers: { 'content-type': over.headers.get('content-type') ?? '', 'retry-after': over.headers.get('retry-after') ?? '' },
  text: await over.text(),
});

const recording = {
  about: 'Written by scripts/record-gateway.sh from a devnet. Do not edit: run the script. The accounts are of test keys.',
  commit, chainId, genesis: readFileSync(genesisFile).toString('hex'),
  accounts: { ann: ann.address, ben: ben.address }, payment: paid, events, exchanges,
};
writeFileSync(file, `${JSON.stringify(recording, null, 1)}\n`);
console.log(`${exchanges.length} answers and ${events.text.length} characters of the stream written to ${file}`);
