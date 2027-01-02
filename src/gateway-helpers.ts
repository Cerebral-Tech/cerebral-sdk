/**
 * Test doubles for the gateway client and the sender. Not part of the
 * published package, like `test-helpers.ts`.
 */

import { readFileSync } from 'node:fs';
import { bytesToHex, hexToBytes } from './codec.js';
import type { GatewayFetch, GatewayResponse } from './gateway.js';
import { domainHash, HashTag } from './hash.js';
import { nameFromHex } from './names.js';
import { ed25519PublicKey, ed25519Sign } from './test-helpers.js';
import { decodeSignedTx, transactionId, type SignedTx } from './tx.js';
import type { SignPayload, SignedPayload } from './types.js';

export const readJson = (path: string): any => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

/** A request as a gateway sees it. */
export interface Asked {
  url: string;
  method: string;
  body: any;
  init: Parameters<GatewayFetch>[1];
}

const askedOf = (url: string, init: Asked['init']): Asked => ({
  url,
  method: init.method,
  body: init.body === undefined ? undefined : JSON.parse(init.body),
  init,
});

/** An answer of a gateway. */
export function answer(status: number, body: unknown, headers: Record<string, string> = {}): GatewayResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, text: async () => text };
}

export const refusal = (status: number, reason: string, headers?: Record<string, string>): GatewayResponse =>
  answer(status, { reason, detail: `because ${reason}` }, headers);

/** A fetch that answers with `respond` and keeps what was asked. */
export function gatewayFetch(respond: (asked: Asked) => GatewayResponse | Promise<GatewayResponse>): { fetch: GatewayFetch; asked: Asked[] } {
  const asked: Asked[] = [];
  const fetch: GatewayFetch = async (url, init) => {
    const one = askedOf(url, init);
    asked.push(one);
    return respond(one);
  };
  return { fetch, asked };
}

/** An answer whose body streams `chunks`, then ends, or stays open until it is cancelled. */
export function streamed(chunks: Array<string | Uint8Array | (() => Promise<string>)>, open = false): GatewayResponse & { cancelled: () => boolean } {
  let cancelled = false;
  let release: () => void = () => undefined;
  const parts = [...chunks];
  return {
    ...answer(200, '', { 'content-type': 'text/event-stream' }),
    cancelled: () => cancelled,
    body: {
      getReader: () => ({
        read: async () => {
          const part = parts.shift();
          const next = typeof part === 'function' ? await part() : part;
          if (next !== undefined) return { done: false, value: typeof next === 'string' ? new TextEncoder().encode(next) : next };
          if (open && !cancelled) await new Promise<void>((done) => (release = done));
          return { done: true, value: undefined };
        },
        cancel: async () => {
          cancelled = true;
          release();
        },
      }),
    },
  };
}

/** The account of a test key and a signer for it, which signs as an enclave does and keeps what it signed. */
export function wallet(seed: number): { address: string; sign: (payload: SignPayload) => Promise<SignedPayload>; signed: string[] } {
  const secret = new Uint8Array(32).fill(seed);
  const address = `00${bytesToHex(ed25519PublicKey(secret))}`;
  const signed: string[] = [];
  return {
    address,
    signed,
    sign: async ({ bytes }) => {
      signed.push(bytes);
      return { signer: address, signature: bytesToHex(ed25519Sign(secret, domainHash(HashTag.Transaction, hexToBytes(bytes)))) };
    },
  };
}

/** The chain of a {@link FakeNetwork}. */
export const CHAIN = 'c1'.repeat(32);

/** What becomes of a submit on its way: it passes, never arrives, or arrives and its answer is lost. */
export type Way = 'pass' | 'lost_before' | 'lost_after';

type Pool = Map<string, SignedTx>;

/**
 * A network small enough to reason about: a ledger that takes one payment for
 * each nonce of an account, and two nodes that each pool what they are given.
 * It judges in the node's order: nonce, the same bytes, the slot, balance.
 */
export class FakeNetwork {
  readonly chain = new Map<string, { signed: SignedTx; height: number }>();
  readonly pools: [Pool, Pool] = [new Map(), new Map()];
  readonly nonces = new Map<string, number>();
  readonly balances = new Map<string, bigint>();
  /** Who has each name, by its bytes. */
  readonly names = new Map<string, string>();
  readonly requests: Asked[] = [];
  height = 1;
  chainId = CHAIN;
  version = 5;
  /** The node that takes a submit. */
  at: 0 | 1 = 0;
  /** The node that answers a read, the one that takes a submit when not set. */
  readAt: 0 | 1 | undefined;
  /** The height at which each node stands still, behind the others from then on. */
  readonly stuck: [number, number] = [Infinity, Infinity];
  /** What becomes of a submit. */
  submitWay: (raw: string) => Way = () => 'pass';
  /** An answer in place of the network's own. */
  instead: (asked: Asked) => GatewayResponse | undefined = () => undefined;
  /** Called after every request. */
  after: (asked: Asked) => void = () => undefined;

  readonly fetch: GatewayFetch = async (url, init) => {
    if (init.signal?.aborted) throw new Error('aborted');
    const asked = askedOf(url, init);
    this.requests.push(asked);
    try {
      return this.instead(asked) ?? this.respond(asked);
    } finally {
      this.after(asked);
    }
  };

  /** The bytes of every submit, in order. */
  submits(): string[] {
    return this.requests.filter(({ url }) => url.endsWith('/v1/submit_tx')).map(({ body }) => body.tx);
  }

  /** Give the same bytes to both nodes, as something that repeats a request does. The answer is that of the second. */
  submitTwice(raw: string): GatewayResponse {
    this.submit(raw, this.at === 0 ? 1 : 0);
    return this.submit(raw);
  }

  submit(raw: string, node: 0 | 1 = this.at): GatewayResponse {
    const signed = decodeSignedTx(hexToBytes(raw));
    const pool = this.pools[node];
    const id = transactionId(signed.tx);
    const { signer, chainId } = signed.tx;
    const nonce = Number(signed.tx.nonce);
    if (chainId !== this.chainId) return refusal(400, 'wrong_chain');
    if (nonce < this.nonceAt(node, signer)) return refusal(400, 'nonce_too_low');
    if (pool.has(id)) return answer(200, { status: 'already_pending', mempool_size: pool.size });
    if ([...pool.values()].some(({ tx }) => tx.signer === signer && Number(tx.nonce) === nonce)) return refusal(400, 'duplicate_slot');
    const name = this.nameRefusal(signed);
    if (name) return refusal(400, name);
    if ('amount' in signed.tx.body && amountOf(signed) === 0n) return refusal(400, 'zero_amount');
    if (amountOf(signed) > this.balance(signer)) return refusal(400, 'insufficient_balance');
    pool.set(id, signed);
    return answer(202, { status: 'accepted', mempool_size: pool.size });
  }

  /** Rows NR5 and NR6 of the node, on the bytes of a name alone. */
  private nameRefusal({ tx: { signer, body } }: SignedTx): string | undefined {
    if (body.type !== 'NameRegister') return undefined;
    return [...this.names.values()].includes(signer) ? 'account_has_name' : this.names.has(body.name) ? 'name_taken' : undefined;
  }

  /** Make a block of what one node pools. */
  commit(node: 0 | 1 = this.at): void {
    this.height += 1;
    for (const [id, signed] of this.pools[node]) {
      const { signer, nonce } = signed.tx;
      if (Number(nonce) !== this.nonce(signer) || amountOf(signed) > this.balance(signer) || this.nameRefusal(signed)) continue;
      if (signed.tx.body.type === 'NameRegister') this.names.set(signed.tx.body.name, signer);
      this.nonces.set(signer, Number(nonce) + 1);
      this.balances.set(signer, this.balance(signer) - amountOf(signed));
      this.chain.set(id, { signed, height: this.height });
    }
    for (const pool of this.pools) {
      for (const [id, signed] of pool) if (Number(signed.tx.nonce) < this.nonce(signed.tx.signer) || this.nameRefusal(signed)) pool.delete(id);
    }
  }

  balance(account: string): bigint {
    return this.balances.get(account) ?? 1_000_000n;
  }

  nonce(account: string): number {
    return this.nonces.get(account) ?? 0;
  }

  /** The nonce as a node knows it, which is of the past when it is behind. */
  private nonceAt(node: 0 | 1, account: string): number {
    if (this.stuck[node] === Infinity) return this.nonce(account);
    const known = [...this.chain.values()].filter(({ signed, height }) => signed.tx.signer === account && height <= this.stuck[node]);
    return Math.max(0, ...known.map(({ signed }) => Number(signed.tx.nonce) + 1));
  }

  private respond({ url, body }: Asked): GatewayResponse {
    const node = this.readAt ?? this.at;
    const path = new URL(url).pathname;
    if (path === '/v1/submit_tx') {
      const way = this.submitWay(body.tx);
      if (way === 'lost_before') throw new Error('connection lost');
      const said = this.submit(body.tx);
      if (way === 'lost_after') throw new Error('connection lost');
      return said;
    }
    if (path === '/v1/chain/status') {
      return answer(200, {
        protocol_version: this.version, chain_id: this.chainId, height: Math.min(this.height, this.stuck[node]), head_hash: 'aa'.repeat(32), root_hash: 'bb'.repeat(32),
        mempool_size: 0, fee_refusals: 0,
      });
    }
    const id = path.split('/').at(-1) as string;
    if (path.startsWith('/v1/accounts/')) {
      return answer(200, { account: id, balance: String(this.balance(id)), nonce: this.nonceAt(node, id), exists: true, held_incoming: '0', held_outgoing: '0' });
    }
    const found = this.chain.get(id);
    if (!found || found.height > this.stuck[node]) return refusal(404, 'tx_not_found');
    const { tx } = found.signed;
    if (tx.body.type === 'MandateCreate') {
      const { payee, capPerPeriod, periodBlocks, termBlocks, reference } = tx.body;
      return answer(200, {
        id, kind: 'mandate_create', signer: tx.signer, nonce: Number(tx.nonce), reference, fee: '0', height: found.height, position: 0, linked: null,
        fields: { payee, cap_per_period: String(capPerPeriod), period_blocks: Number(periodBlocks), term_blocks: Number(termBlocks) },
      });
    }
    if (tx.body.type === 'NameRegister') {
      const name = nameFromHex(tx.body.name);
      return answer(200, {
        id, kind: 'name_register', signer: tx.signer, nonce: Number(tx.nonce), fields: { name }, reference: null, fee: '1000', height: found.height, position: 0, linked: null,
        names: [{ account: tx.signer, name }],
      });
    }
    const said = tx.body as { to: string; amount: bigint; reference: string };
    return answer(200, {
      id, kind: 'instant_payment', signer: tx.signer, nonce: Number(tx.nonce), fields: { to: said.to, amount: String(said.amount) },
      reference: said.reference, fee: '0', height: found.height, position: 0, linked: null,
    });
  }
}

const amountOf = ({ tx }: SignedTx): bigint => ('amount' in tx.body ? tx.body.amount : 0n);
