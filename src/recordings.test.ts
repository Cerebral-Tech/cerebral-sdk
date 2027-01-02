/**
 * The client against what a devnet's gateway answered, recorded by
 * scripts/record-gateway.sh. This is how CI runs it with no node.
 */

import { describe, expect, it } from 'vitest';
import { hexToBytes } from './codec.js';
import { CerebralError } from './errors.js';
import { CONTRACT_SOURCE } from './gateway.generated.js';
import { GatewayClient } from './gateway.js';
import { answer, gatewayFetch, readJson, streamed } from './gateway-helpers.js';
import { networkFromGenesis } from './genesis.js';

const BASE = 'https://gateway.example';
const recording = readJson('recordings/gateway.json');
const { chainId, payment } = recording;
const { ann, ben } = recording.accounts;
const names: string[] = recording.exchanges.map((one: any) => one.name);
const exchange = (name: string): any => recording.exchanges.find((one: any) => one.name === name);
const said = (name: string): any => JSON.parse(exchange(name).text);
const pagesOf = (list: string): string[] => names.filter((name) => name.startsWith(`${list}_page_`));
const taken = new Set<string>();

/** A client that holds the network's genesis file, and whose gateway gives each recorded answer to exactly the request it answered. */
function replay(...of: string[]): GatewayClient {
  const left = of.map((name) => {
    taken.add(name);
    return exchange(name);
  });
  const { fetch } = gatewayFetch(({ url, method, body }) => {
    const next = left.shift();
    const wanted = next?.body === undefined ? undefined : JSON.parse(next.body);
    expect({ url, method, body }).toEqual({ url: `${BASE}${next?.path}`, method: next?.method, body: wanted });
    return answer(next.status, next.text, next.headers);
  });
  const network = networkFromGenesis(hexToBytes(recording.genesis), chainId);
  return new GatewayClient({ baseUrl: BASE, network, fetch, readRetries: 0 });
}

const details = (work: Promise<unknown>): Promise<any> =>
  work.then(
    () => 'it was taken',
    (error) => (CerebralError.is(error) ? error.details : error),
  );

describe('against the recorded answers of a gateway', () => {
  it('was recorded from the node that the contract is of', () => {
    expect(recording.commit).toBe(CONTRACT_SOURCE);
  });

  it('reads the chain, its rules and its state', async () => {
    expect(await replay('status').getChainStatus()).toMatchObject({ protocolVersion: 5, chainId, height: said('status').height });
    expect((await replay('params').getChainParams()).ledger.baseFee).toBe(said('params').ledger.base_fee);
    expect((await replay('network').getNetworkStatus()).state).toBe('live');
    expect(await replay('healthz').getGatewayHealth()).toEqual({ status: 'ok' });
    expect(await replay('readyz').getGatewayReadiness()).toEqual({ ready: true });
  });

  it('reads a transaction of each kind, whose content gives its id', async () => {
    const kinds = names.filter((name) => /^tx_(?!not_found)/.test(name));
    expect(kinds).toHaveLength(10);
    for (const name of kinds) {
      expect(`tx_${(await replay(name).getTransaction(said(name).id)).kind}`).toBe(name);
    }
    expect((await details(replay('tx_not_found').getTransaction(payment.id))).reason).toBe('tx_not_found');
  });

  it('reads blocks that follow one another', async () => {
    const block = await replay('block').getBlock(said('block').height);
    expect(block.txIds).toEqual([payment.id]);
    expect((await replay('block_next').getBlock(block.height + 1)).parent).toBe(block.hash);
    expect((await details(replay('block_not_found').getBlock(999999999))).reason).toBe('block_not_found');
  });

  it('reads an account, new and used', async () => {
    expect(await replay('account_new').getAccount(ann)).toEqual({
      account: ann, balance: '0', nonce: 0, exists: false, heldIncoming: '0', heldOutgoing: '0', name: null,
    });
    expect((await replay('account').getAccount(ann)).name).toBe('corner-shop');
    expect(BigInt((await replay('account').getAccount(ann)).heldOutgoing)).toBeGreaterThan(0n);
    expect((await replay('attestation_none').getAttestation(ann)).attestation).toBeNull();
  });

  it('looks a name up: free, then of an account, and one that reads the same', async () => {
    const kept = new Map<string, string>();
    const memory = { getItem: (name: string) => kept.get(name), setItem: (name: string, value: string) => kept.set(name, value) };
    const other = (): never => {
      throw new Error('another case');
    };
    const cases = { known: other, first: other, changed: other, free: other, noNames: other };
    const free = await replay('params', 'name_free').getName('corner-shop', memory);
    expect(free.match<unknown>({ ...cases, free: ({ lookAlike }) => lookAlike })).toBeNull();
    const held = await replay('params', 'name_held').getName('corner-shop', memory);
    const payee = held.match({ ...cases, first: (found) => found });
    expect(payee).toMatchObject({ accountToCheck: ann, txId: said('tx_name_register').id });
    expect(payee.warnings.map(({ kind }) => kind)).toEqual(['recent', 'seen_free']);
    expect(await payee.confirm({ comparedWithPayee: 'in_person', warningsShown: payee.warnings })).toBe(ann);
    const again = await replay('params', 'name_held').getName('corner-shop', memory);
    expect(again.match({ ...cases, known: ({ account }) => account })).toBe(ann);
    const similar = await replay('params', 'name_similar').getName('c0rnershop', memory);
    expect(similar.match<unknown>({ ...cases, free: ({ lookAlike }) => lookAlike })).toEqual({ kind: 'another_name_reads_the_same', registered: 'corner-shop' });
    // What the client refuses before it asks, the node refuses for the same reason.
    expect(said('name_like_number').error ?? said('name_like_number').reason).toBe('name_like_number');
  });

  it('reads a protected payment and a mandate in each state', async () => {
    for (const [name, state, outcome] of [
      ['payment_settled', 'ended', 'settled'], ['payment_waiting', 'held', null], ['payment_requested', 'requested', null],
      ['payment_accepted', 'ended', 'accepted'], ['payment_disputed', 'disputed', null],
    ] as const) {
      expect(await replay(name).getPayment(said(name).payment_id)).toMatchObject({ state, outcome, sender: ann, receiver: ben });
    }
    for (const state of ['active', 'cancelled', 'expired']) {
      const name = `mandate_${state}`;
      expect((await replay(name).getMandate(said(name).mandate_id)).state).toBe(state);
    }
    const none = 'ee'.repeat(32);
    expect((await details(replay('payment_not_found').getPayment(none))).reason).toBe('payment_not_found');
    expect((await details(replay('mandate_not_found').getMandate(none))).reason).toBe('mandate_not_found');
  });

  it('walks each list by its pages', async () => {
    const history = replay(...pagesOf('history'));
    const heights: number[] = [];
    for await (const { items } of history.pages((cursor) => history.getAccountHistory(ann, { limit: 5, cursor }))) {
      heights.push(...items.map((item) => (item.type === 'unknown' ? Number.NaN : item.height)));
    }
    expect(heights).toEqual(pagesOf('history').flatMap((name) => said(name).items.map((item: any) => item.height)));
    expect(heights).toEqual([...heights].sort((x, y) => y - x)); // newest first

    const held = replay(...pagesOf('held'));
    const ids = new Set<string>();
    for await (const page of held.pages((cursor) => held.listHeldPayments(ann, { role: 'sender', limit: 2, cursor }))) {
      page.held.forEach(({ paymentId }) => ids.add(paymentId));
    }
    expect(ids.size).toBe(3);

    const mandate = replay(...pagesOf('collections'));
    const amounts: string[] = [];
    for await (const page of mandate.pages((cursor) => mandate.getMandate(said('mandate_active').mandate_id, { limit: 1, cursor }))) {
      amounts.push(...page.collections.map(({ amount }) => amount));
    }
    expect(amounts).toEqual(['5000', '10000']);
  });

  it('reads the lists of an account and of the network', async () => {
    expect((await replay('disputes_none').listDisputes()).disputes).toEqual([]);
    expect((await replay('disputes').listDisputes()).disputes).toHaveLength(1);
    expect((await replay('reversal_requests').listReversalRequests(ben, { role: 'receiver' })).requests).toHaveLength(1);
    expect((await replay('mandates').listMandates(ann, { role: 'payer' })).mandates).toHaveLength(1);
    expect((await details(replay('bad_cursor').listDisputes({ cursor: 'none' }))).reason).toBe('bad_cursor');
  });

  it('submits, and gives the reason of a refusal', async () => {
    const submit = (name: string) => replay(name).submitTransaction(JSON.parse(exchange(name).body).tx);
    expect(await submit('submit_accepted')).toEqual({ waits: true, txId: payment.id, alreadyPending: false, mempoolSize: 1 });
    expect(await submit('submit_already_pending')).toMatchObject({ waits: true, alreadyPending: true });
    for (const reason of ['duplicate_slot', 'nonce_too_low', 'insufficient_balance', 'wrong_chain', 'name_taken', 'account_has_name']) {
      expect(await submit(`submit_${reason}`)).toMatchObject({ waits: false, reason });
    }
  });

  it('asks the faucet', async () => {
    expect(await replay('faucet').fundAccount(ann)).toMatchObject({ status: 'accepted', account: ann, tx: said('faucet').tx });
    expect((await details(replay('faucet_account_exists').fundAccount(ann))).reason).toBe('account_exists');
    expect(await details(replay('faucet_window').fundAccount(ben))).toMatchObject({ reason: 'faucet_window', retryAfterMs: 1000 });
  });

  it('reads how long to wait past the rate', async () => {
    expect(await details(replay('rate_limited').getChainStatus())).toMatchObject({ reason: 'rate_limited', retryAfterMs: 1000 });
  });

  it('reads the stream, however its bytes are cut', async () => {
    const { text, status, contentType } = recording.events;
    expect([status, contentType]).toEqual([200, 'text/event-stream']);
    const types = [...text.matchAll(/^event: (.*)$/gm)].map(([, type]) => type);
    expect(new Set(types)).toEqual(new Set(['block', 'tx', 'payment_settled', 'mandate_expired']));
    for (const size of [1, 7, 1000, text.length]) {
      const chunks = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
      const gateway = new GatewayClient({ baseUrl: BASE, chainId, fetch: async () => streamed(chunks) });
      const seen: string[] = [];
      for await (const event of gateway.streamEvents()) seen.push(event.type);
      expect(seen).toEqual(types);
    }
  });

  it('reads in the stream which block each one follows', async () => {
    const gateway = new GatewayClient({ baseUrl: BASE, chainId, fetch: async () => streamed([recording.events.text]) });
    let last: string | undefined;
    for await (const event of gateway.streamEvents()) {
      if (event.type !== 'block') continue;
      expect(event.parent).toBe(last ?? event.parent);
      expect(event.parent).toMatch(/^[0-9a-f]{64}$/);
      last = event.hash;
    }
  });

  it('takes every recorded answer but those to what the client never asks', () => {
    expect(names.filter((name) => !taken.has(name))).toEqual(['submit_bad_tx_hex', 'submit_invalid_body', 'name_like_number', 'bad_account_hex', 'not_found']);
  });
});
