/**
 * A chain in memory for the examples' tests that run without a devnet: the
 * routes that they use, and the ledger's rules for payments and mandates. A
 * transaction waits until `block` is called, or gets a block at once with `auto`.
 */

import { decodeSignedTx, hexToBytes, transactionId, type GatewayFetch, type SignedTx } from '@cerebral/sdk';

export const CHAIN_ID = 'c1'.repeat(32);
export const FEE = 1_000n;

interface FakeMandate {
  payer: string;
  payee: string;
  cap: bigint;
  period: number;
  createdAt: number;
  expiresAt: number;
  cancelledAt?: number;
  collections: Array<{ tx_id: string; height: number; amount: string }>;
}

export class FakeChain {
  height = 10;
  auto = true;
  readonly balances = new Map<string, bigint>();
  readonly nonces = new Map<string, number>();
  readonly mandates = new Map<string, FakeMandate>();
  /** What the blocks hold. `linked` says of a refund whether it answers a payment to its signer and stays within it. */
  readonly committed = new Map<string, { signed: SignedTx; height: number; linked?: boolean }>();
  readonly pool = new Map<string, SignedTx>();
  /** For how many blocks a node holds what no block takes. A real one holds it for about five minutes. */
  holds = 0;
  readonly #since = new Map<string, number>();
  /** Called before each request. What it throws is a connection that broke before the request arrived. */
  before: (path: string) => void = () => undefined;
  /** Called after each request. What it throws is an answer that was lost. */
  after: (path: string) => void = () => undefined;

  readonly fetch: GatewayFetch = async (url, init) => {
    const { pathname: path, searchParams } = new URL(url);
    this.before(path);
    const [status, body] = this.#answer(path, init.body === undefined ? undefined : JSON.parse(init.body), Number(searchParams.get('limit') ?? 50));
    this.after(path);
    return { status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  };

  balance = (account: string): bigint => this.balances.get(account) ?? 0n;
  nonce = (account: string): number => this.nonces.get(account) ?? 0;

  /** Every transaction of an account that a block holds, the oldest first. */
  signedBy(account: string): SignedTx[] {
    return [...this.committed.values()].filter(({ signed }) => signed.tx.signer === account).map(({ signed }) => signed);
  }

  /** Make a block of what waits. What no block can take is dropped after `holds` blocks. */
  block(blocks = 1): void {
    for (let i = 0; i < blocks; i += 1) {
      this.height += 1;
      for (const [id, signed] of this.pool) {
        const refused = this.#refusal(signed, true) !== undefined;
        if (refused && this.height - (this.#since.get(id) ?? 0) <= this.holds) continue;
        this.pool.delete(id);
        if (!refused) this.#apply(id, signed);
      }
    }
  }

  #mandateAt(id: string, height: number): FakeMandate | undefined {
    const mandate = this.mandates.get(id);
    return mandate && mandate.cancelledAt === undefined && height < mandate.expiresAt ? mandate : undefined;
  }

  /** Why a block at `height`, or the pool, does not take a transaction. Only a block looks at the balance of a mandate's payer. */
  #refusal({ tx }: SignedTx, inBlock: boolean): string | undefined {
    const { body, signer } = tx;
    const height = inBlock ? this.height : this.height + 1;
    if (Number(tx.nonce) < this.nonce(signer)) return 'nonce_too_low';
    if (Number(tx.nonce) > this.nonce(signer)) return 'nonce_mismatch';
    if (body.type !== 'MandateCancel' && this.balance(signer) < FEE + (body.type === 'InstantPayment' || body.type === 'Refund' || body.type === 'ProtectedPayment' ? body.amount : 0n)) return 'insufficient_balance';
    if (body.type === 'MandateCreate' && Number(body.termBlocks) > PARAMS.ledger.max_mandate_blocks) return 'term_out_of_range';
    if (body.type === 'MandateCollect') {
      const mandate = this.#mandateAt(body.mandateId, height);
      if (!mandate) return 'mandate_not_found';
      if (mandate.payee !== signer) return 'not_mandate_payee';
      const periodOf = (at: number): number => Math.floor((at - mandate.createdAt) / mandate.period);
      const collected = mandate.collections.filter((one) => periodOf(one.height) === periodOf(height)).reduce((sum, one) => sum + BigInt(one.amount), 0n);
      if (collected + body.amount > mandate.cap) return 'over_mandate_cap';
      if (inBlock && this.balance(mandate.payer) < body.amount) return 'payer_insufficient_balance';
    }
    if (body.type === 'MandateCancel' && !this.#mandateAt(body.mandateId, height)) return 'mandate_not_found';
    return undefined;
  }

  #apply(id: string, signed: SignedTx): void {
    const { signer, nonce, body } = signed.tx;
    const move = (from: string, to: string, amount: bigint): void => {
      this.balances.set(from, this.balance(from) - amount);
      this.balances.set(to, this.balance(to) + amount);
    };
    this.nonces.set(signer, Number(nonce) + 1);
    if (body.type !== 'MandateCancel') this.balances.set(signer, this.balance(signer) - FEE);
    if (body.type === 'InstantPayment' || body.type === 'Refund') move(signer, body.to, body.amount);
    if (body.type === 'ProtectedPayment') this.balances.set(signer, this.balance(signer) - body.amount); // held, and paid out by nobody here
    if (body.type === 'MandateCreate') {
      this.mandates.set(id, {
        payer: signer, payee: body.payee, cap: body.capPerPeriod, period: Number(body.periodBlocks),
        createdAt: this.height, expiresAt: this.height + Number(body.termBlocks), collections: [],
      });
    }
    if (body.type === 'MandateCollect') {
      const mandate = this.mandates.get(body.mandateId) as FakeMandate;
      move(mandate.payer, signer, body.amount);
      mandate.collections.unshift({ tx_id: id, height: this.height, amount: String(body.amount) });
    }
    if (body.type === 'MandateCancel') (this.mandates.get(body.mandateId) as FakeMandate).cancelledAt = this.height;
    this.committed.set(id, { signed, height: this.height, ...(body.type === 'Refund' && { linked: this.#isLinked(signer, body) }) });
  }

  /**
   * Whether a refund names a payment or a collection that its signer got from
   * `to`, and all such refunds stay within it. Nothing refuses one that is not.
   */
  #isLinked(signer: string, { paymentId, to, amount }: { paymentId: string; to: string; amount: bigint }): boolean {
    const paid = this.committed.get(paymentId)?.signed.tx;
    if (paid === undefined) return false;
    const { body } = paid;
    const [from, receiver] =
      body.type === 'InstantPayment' ? [paid.signer, body.to] : body.type === 'MandateCollect' ? [this.mandates.get(body.mandateId)?.payer, paid.signer] : [];
    if (from !== to || receiver !== signer || !('amount' in body)) return false;
    const before = [...this.committed.values()].filter((one) => one.linked).map((one) => one.signed.tx.body);
    const back = before.reduce((sum, one) => (one.type === 'Refund' && one.paymentId === paymentId ? sum + one.amount : sum), 0n);
    return back + amount <= body.amount;
  }

  #submit(raw: string): [number, unknown] {
    const signed = decodeSignedTx(hexToBytes(raw));
    const id = transactionId(signed.tx);
    if (this.pool.has(id)) return [200, { status: 'already_pending', mempool_size: this.pool.size }];
    const slot = [...this.pool.values()].some(({ tx }) => tx.signer === signed.tx.signer && tx.nonce === signed.tx.nonce);
    const reason = this.#refusal(signed, false) ?? (slot ? 'duplicate_slot' : undefined);
    if (reason !== undefined) return [400, { reason, detail: reason }];
    this.pool.set(id, signed);
    this.#since.set(id, this.height);
    if (this.auto) this.block();
    return [202, { status: 'accepted', mempool_size: this.pool.size }];
  }

  /** `limit` holds for the collections of a mandate. The other lists here are given whole. */
  #answer(path: string, body: { tx?: string } | undefined, limit: number): [number, unknown] {
    const parts = path.split('/').slice(2);
    const [route, id = '', part] = parts;
    if (route === 'submit_tx') return this.#submit(body?.tx as string);
    if (path === '/v1/chain/params') return [200, PARAMS];
    if (route === 'chain') {
      const hash = 'aa'.repeat(32);
      return [200, { protocol_version: 5, chain_id: CHAIN_ID, height: this.height, head_hash: hash, root_hash: hash, mempool_size: this.pool.size, fee_refusals: 0 }];
    }
    if (route === 'accounts' && part === undefined) {
      const exists = this.balances.has(id) || this.nonces.has(id);
      return [200, { account: id, balance: String(this.balance(id)), nonce: this.nonce(id), exists, held_incoming: '0', held_outgoing: '0' }];
    }
    if (route === 'accounts' && part === 'mandates') {
      const active = [...this.mandates].filter(([one, { payer, payee }]) => (payer === id || payee === id) && this.#mandateAt(one, this.height));
      const mandates = active.map(([one, { payer, payee, cap, period, expiresAt }]) => ({
        mandate_id: one, role: payer === id ? 'payer' : 'payee', counterparty: payer === id ? payee : payer, cap_per_period: String(cap), period_blocks: period,
        expires_at: expiresAt, collected_in_period: '0', left_in_period: String(cap),
      }));
      return [200, { account: id, height: this.height, mandates, next_cursor: null }];
    }
    if (route === 'accounts' && part === 'history') {
      const takesPart = ({ tx: { signer, body } }: SignedTx): boolean =>
        signer === id || ('to' in body && body.to === id) || ('payee' in body && body.payee === id) || ('mandateId' in body && [this.mandates.get(body.mandateId)?.payer, this.mandates.get(body.mandateId)?.payee].includes(id));
      const items = [...this.committed].filter(([, { signed }]) => takesPart(signed));
      return [200, { account: id, items: items.reverse().map(([txId, { signed, height }]) => ({ type: 'tx', id: txId, kind: KINDS[signed.tx.body.type], height, position: 0 })), next_cursor: null }];
    }
    if (route === 'tx') {
      const found = this.committed.get(id);
      return found ? [200, answerOf(id, found.signed, found.height, found.linked)] : [404, { reason: 'tx_not_found', detail: 'no block holds it' }];
    }
    const mandate = route === 'mandates' ? this.mandates.get(id) : undefined;
    if (mandate) {
      const { payer, payee, cap, period, createdAt, expiresAt, cancelledAt, collections } = mandate;
      const state = cancelledAt !== undefined ? 'cancelled' : this.height >= expiresAt ? 'expired' : 'active';
      return [200, {
        mandate_id: id, payer, payee, cap_per_period: String(cap), period_blocks: period, created_at: createdAt, expires_at: expiresAt,
        state, end_height: cancelledAt ?? (state === 'expired' ? expiresAt : null), collections: collections.slice(0, limit), next_cursor: collections.length > limit ? String(limit) : null,
      }];
    }
    return [404, { reason: 'mandate_not_found', detail: `nothing at ${path}` }];
  }
}

const ACCOUNT = `00${'aa'.repeat(32)}`;
/** The rules of the ledger, those of a node where they matter here: the fee, the kinds that this chain takes and how long a mandate may last. */
const PARAMS = {
  chain_id: CHAIN_ID, launch_nonce: 'aa'.repeat(32), propose_interval_ms: 1_000, validators: [{ id: ACCOUNT, trust: '1' }],
  ledger: {
    fee_account: ACCOUNT, arbiter: ACCOUNT, attestation_issuer: ACCOUNT, enabled_kinds: [0x01, 0x02, 0x20, 0x21, 0x22], base_fee: String(FEE), hold_fee_step: '0', hold_step_blocks: 1, max_hold_blocks: 1,
    answer_blocks: 1, max_open_held_per_sender: 1, max_auto_per_block: 1, max_txs_per_block: 256, max_mandate_blocks: 31_536_000, max_mandates_per_payer: 64,
  },
};

const KINDS: Record<string, string> = { InstantPayment: 'instant_payment', Refund: 'refund', ProtectedPayment: 'protected_payment', MandateCreate: 'mandate_create', MandateCollect: 'mandate_collect', MandateCancel: 'mandate_cancel' };

/** A committed transaction as the gateway writes it. */
function answerOf(id: string, { tx }: SignedTx, height: number, linked: boolean | null = null): object {
  const { body } = tx;
  const fields: Record<string, unknown> =
    body.type === 'InstantPayment' ? { to: body.to, amount: String(body.amount) }
    : body.type === 'Refund' ? { payment_id: body.paymentId, to: body.to, amount: String(body.amount) }
    : body.type === 'ProtectedPayment' ? { to: body.to, amount: String(body.amount), window_blocks: Number(body.windowBlocks) }
    : body.type === 'MandateCreate' ? { payee: body.payee, cap_per_period: String(body.capPerPeriod), period_blocks: Number(body.periodBlocks), term_blocks: Number(body.termBlocks) }
    : body.type === 'MandateCollect' ? { mandate_id: body.mandateId, amount: String(body.amount) }
    : body.type === 'MandateCancel' ? { mandate_id: body.mandateId }
    : {};
  const reference = 'reference' in body ? body.reference : null;
  const fee = body.type === 'MandateCancel' ? '0' : String(FEE);
  return { id, kind: KINDS[body.type], signer: tx.signer, nonce: Number(tx.nonce), fields, reference, fee, height, position: 0, linked };
}
