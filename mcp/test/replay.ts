/**
 * A chain that tests write block by block, and a gateway that serves it: its
 * event stream, its blocks and its transactions, whose ids are the hashes of
 * their content, as the SDK checks. Nothing is signed, since no route gives a
 * signature.
 */

import { transactionId, type GatewayFetch, type TxBody } from '@cerebral/sdk';
import type { BlockFacts, Fact } from '../src/observer/facts.ts';

export const CHAIN = 'c1'.repeat(32);
const ZERO = '00'.repeat(32);
/** Account number `n`. */
export const acct = (n: number): string => `00${(n + 1).toString(16).padStart(8, '0').repeat(8)}`;
const camelToSnake = (name: string): string => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const NO_REFERENCE = new Set(['ReversalAccept', 'MandateCancel', 'IdentityAttest']);

type Json = Record<string, unknown>;
interface Made {
  height: number;
  hash: string;
  parent: string;
  txs: Json[];
  transitions: Json[];
}

export class ReplayChain {
  chainId: string;
  readonly blocks: Made[] = [];
  /** The same blocks as the rules take them. */
  readonly facts: BlockFacts[] = [];
  /** What was asked, by path. */
  readonly asked: string[] = [];
  /** What the gateway says of the network. */
  state = 'live';
  /** An answer in place of the chain's own. */
  instead: (path: string) => { status: number; text: string } | Error | undefined = () => undefined;
  private readonly byId = new Map<string, { json: Json; body: TxBody; signer: string; height: number }>();
  private readonly nonces = new Map<string, number>();
  private waiting: Array<{ json: Json; fact: Fact }> = [];
  private transitions: Json[] = [];
  private disputes: Array<BlockFacts['disputes'][number]> = [];
  private readonly listeners = new Set<() => void>();
  private readonly salt: string;

  constructor(chainId = CHAIN) {
    this.chainId = chainId;
    this.salt = chainId.slice(0, 8);
  }

  get height(): number {
    return this.blocks.length;
  }

  /** Give an account a past, so that its next transaction is not its first. */
  old(...accounts: number[]): this {
    for (const one of accounts) this.nonces.set(acct(one), 5);
    return this;
  }

  /** Put a transaction into the next block. */
  add(signer: number, body: TxBody, { fee = 1000n, reference }: { fee?: bigint; reference?: string } = {}): string {
    const account = acct(signer);
    const nonce = this.nonces.get(account) ?? 0;
    this.nonces.set(account, nonce + 1);
    if (reference !== undefined && 'reference' in body) body = { ...body, reference } as TxBody;
    const id = transactionId({ chainId: this.chainId, signer: account, nonce: BigInt(nonce), body });
    const { type, ...rest } = body as unknown as { type: string } & Json;
    const fields = Object.fromEntries(
      Object.entries(rest)
        .filter(([name]) => name !== 'reference')
        .map(([name, value]) => [camelToSnake(name), typeof value === 'bigint' ? (/blocks|expires/i.test(name) ? Number(value) : String(value)) : value]),
    );
    const json: Json = {
      id, kind: camelToSnake(type).slice(1), signer: account, nonce, fields, reference: NO_REFERENCE.has(type) ? null : (rest['reference'] ?? ZERO), fee: String(fee),
      height: this.height + 1, position: this.waiting.length, linked: type === 'Refund' ? true : null,
    };
    this.byId.set(id, { json, body, signer: account, height: this.height + 1 });
    this.waiting.push({ json, fact: this.factOf(id, account, nonce, fee, body) });
    return id;
  }

  private factOf(id: string, signer: string, nonce: number, fee: bigint, body: TxBody): Fact {
    const base = { id, signer, nonce, fee };
    switch (body.type) {
      case 'InstantPayment':
      case 'ProtectedPayment':
        return { ...base, type: 'payment', to: body.to, amount: body.amount, held: body.type === 'ProtectedPayment' };
      case 'Refund':
        return { ...base, type: 'refund', to: body.to, amount: body.amount };
      case 'ReversalRequest':
      case 'ReversalRefuse': {
        const { signer: sender, body: paid } = this.byId.get(body.paymentId)!;
        return { ...base, type: body.type === 'ReversalRequest' ? 'called_back' : 'refused', paymentId: body.paymentId, sender, receiver: (paid as { to: string }).to };
      }
      case 'MandateCollect': {
        const made = this.byId.get(body.mandateId)!;
        return { ...base, type: 'collected', amount: body.amount, mandate: { id: body.mandateId, payer: made.signer, limit: (made.body as { capPerPeriod: bigint }).capPerPeriod, period: Number((made.body as { periodBlocks: bigint }).periodBlocks), height: made.height } };
      }
      default:
        return { ...base, type: 'other' };
    }
  }

  pay(from: number, to: number, amount: number | bigint, options: { fee?: bigint; reference?: string } = {}): string {
    return this.add(from, { type: 'InstantPayment', to: acct(to), amount: BigInt(amount), reference: ZERO }, options);
  }
  hold(from: number, to: number, amount = 5000): string {
    return this.add(from, { type: 'ProtectedPayment', to: acct(to), amount: BigInt(amount), windowBlocks: 100n, reference: ZERO });
  }
  callBack(from: number, paymentId: string): string {
    return this.add(from, { type: 'ReversalRequest', paymentId, reference: ZERO });
  }
  refuse(from: number, paymentId: string): string {
    return this.add(from, { type: 'ReversalRefuse', paymentId, reference: ZERO });
  }
  refund(from: number, to: number, paymentId: string, amount = 100): string {
    return this.add(from, { type: 'Refund', paymentId, to: acct(to), amount: BigInt(amount), reference: ZERO });
  }
  mandate(payer: number, payee: number, limit = 1000, period = 100): string {
    return this.add(payer, { type: 'MandateCreate', payee: acct(payee), capPerPeriod: BigInt(limit), periodBlocks: BigInt(period), termBlocks: 1000n, reference: ZERO });
  }
  collect(payee: number, mandateId: string, amount: number): string {
    return this.add(payee, { type: 'MandateCollect', mandateId, amount: BigInt(amount), reference: ZERO });
  }
  /** Nobody answered a request in time: the network opens the dispute by itself. */
  unanswered(paymentId: string, from: number, to: number): void {
    this.transitions.push({ type: 'dispute_opened', height: this.height + 1, payment_id: paymentId, sender: acct(from), receiver: acct(to), amount: '5000' });
    this.disputes.push({ paymentId, sender: acct(from), receiver: acct(to) });
  }
  /** An event or a transaction of a kind that nobody knows, with the words of a stranger. */
  strange(words: string): string {
    this.transitions.push({ type: words, height: this.height + 1, memo: words });
    const id = (this.byId.size + 1).toString(16).padStart(64, 'e');
    const json = { id, kind: words, memo: words, height: this.height + 1, position: this.waiting.length };
    this.byId.set(id, { json, body: { type: 'MandateCancel', mandateId: ZERO }, signer: ZERO, height: this.height + 1 });
    this.waiting.push({ json, fact: { type: 'unread', id } });
    return id;
  }

  /** Make a block of what waits, and `more` empty ones after it. */
  seal(more = 0): this {
    const height = this.height + 1;
    this.blocks.push({
      height, hash: `${this.salt}${height.toString(16).padStart(56, '0')}`, parent: this.blocks.at(-1)?.hash ?? ZERO, txs: this.waiting.map(({ json }) => json), transitions: this.transitions,
    });
    this.facts.push({ height, disputes: this.disputes, txs: this.waiting.map(({ fact }) => fact) });
    this.waiting = [];
    this.transitions = [];
    this.disputes = [];
    for (const tell of this.listeners) tell();
    return more > 0 ? this.seal(more - 1) : this;
  }

  /** The events of a block, as the stream has them. */
  eventsOf({ height, hash, parent, txs, transitions }: Made): string {
    const events: Json[] = [
      { type: 'block', height, hash, parent, tx_count: txs.length, transition_count: transitions.length }, ...transitions,
      ...txs.map(({ id, kind, position }) => ({ type: 'tx', height, id, kind, position })),
    ];
    return events.map((event) => `event: ${String(event['type']).slice(0, 5)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  }

  /** The answer to a path that is no stream. */
  answer(path: string): { status: number; text: string } | Error {
    this.asked.push(path);
    const instead = this.instead(path);
    if (instead) return instead;
    const say = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });
    const last = this.blocks.at(-1);
    const [, , route, key = ''] = path.split('?')[0]!.split('/');
    if (path === '/v1/chain/status') {
      return say({ protocol_version: 5, chain_id: this.chainId, height: this.height, head_hash: last?.hash ?? ZERO, root_hash: ZERO, mempool_size: 0, fee_refusals: 0 });
    }
    if (path === '/v1/network/status') {
      return say({
        record_version: 1, chain_id: this.chainId, height: this.height, state: this.state, last_block_at_ms: 1, as_of_ms: 2, block_interval_ms: 1000, stalled_after_ms: 5000,
        validators_attested: 0, validators_needed: 3, validators_total: 4,
      });
    }
    if (route === 'accounts') return say({ account: key, balance: '777', nonce: this.nonces.get(key) ?? 0, exists: true, held_incoming: '0', held_outgoing: '0' });
    if (route === 'blocks') {
      const block = this.blocks[Number(key) - 1];
      return block
        ? say({ height: block.height, hash: block.hash, parent: block.parent, round: 1, post_root: ZERO, tx_ids: block.txs.map(({ id }) => id), transitions: block.transitions })
        : say({ reason: 'block_not_found', detail: '' }, 404);
    }
    const found = this.byId.get(key);
    return route === 'tx' && found && found.height <= this.height ? say(found.json) : say({ reason: 'tx_not_found', detail: '' }, 404);
  }

  /** Open the stream: the blocks that are made from now on. */
  listen(write: (text: string) => void): () => void {
    let sent = this.height;
    const tell = (): void => {
      while (sent < this.height) write(this.eventsOf(this.blocks[sent++]!));
    };
    this.listeners.add(tell);
    return () => void this.listeners.delete(tell);
  }

  readonly fetch: GatewayFetch = async (url, { signal }) => {
    const { pathname, search } = new URL(url);
    if (pathname !== '/v1/events') {
      const said = this.answer(pathname + search);
      if (said instanceof Error) throw said;
      return { status: said.status, headers: { get: () => null }, text: async () => said.text };
    }
    this.asked.push(pathname);
    if (this.instead(pathname) instanceof Error) throw new Error('no stream');
    const parts: string[] = [];
    let wake = (): void => undefined;
    let over = false;
    const end = this.listen((text) => {
      parts.push(text);
      wake();
    });
    const close = (): void => {
      over = true;
      end();
      wake();
    };
    signal.addEventListener('abort', close, { once: true });
    this.cut = close;
    return {
      status: 200,
      headers: { get: () => null },
      text: async () => '',
      body: {
        getReader: () => ({
          async read() {
            while (parts.length === 0 && !over) await new Promise<void>((done) => (wake = done));
            const text = parts.splice(0).join('');
            return text === '' ? { done: true } : { done: false, value: new TextEncoder().encode(text) };
          },
          cancel: async () => close(),
        }),
      },
    };
  };
  /** Break the stream that was opened last. */
  cut: () => void = () => undefined;
}

/** Write each pattern once into the chain, at its threshold and no further. Gives the pattern and the account it is seen at. */
export function seedAll(chain: ReplayChain, seal: () => void = () => chain.seal()): Array<{ pattern: string; role: string; account: string | null }> {
  const seen: Array<{ pattern: string; role: string; account: string | null }> = [];
  const saw = (pattern: string, role: string, n: number | null): void => void seen.push({ pattern, role, account: n === null ? null : acct(n) });
  chain.old(...Array.from({ length: 900 }, (_, i) => 100 + i));

  for (let i = 0; i < 20; i += 1) { chain.pay(100, 101, 1000); if (i % 5 === 4) seal(); }
  saw('tiny_payments', 'sender', 100);
  saw('tiny_payments', 'receiver', 101);

  for (let i = 0; i < 10; i += 1) { chain.pay(1, 110 + i, 50_000); if (i % 3 === 2) seal(); }
  seal();
  saw('fan_out_from_new_account', 'sender', 1);

  for (const [from, to, amount] of [[130, 131, 100_000], [131, 132, 95_000], [132, 130, 90_000]] as const) { chain.pay(from, to, amount); seal(); }
  saw('circle', 'member', null);

  const bought = Array.from({ length: 10 }, (_, i) => chain.pay(140 + i, 150, 9000));
  seal();
  bought.forEach((id, i) => { chain.refund(150, 140 + i, id); if (i % 4 === 3) seal(); });
  seal();
  saw('refund_series', 'sender', 150);

  const held = [0, 1, 2].map((i) => chain.hold(160 + i, 170));
  seal();
  held.forEach((id, i) => chain.callBack(160 + i, id));
  seal();
  chain.refuse(170, held[0]!);
  chain.refuse(170, held[1]!);
  chain.unanswered(held[2]!, 162, 170);
  seal();
  saw('dispute_series', 'receiver', 170);

  const back = Array.from({ length: 5 }, (_, i) => chain.hold(180, 181 + i));
  seal();
  back.forEach((id) => { chain.callBack(180, id); seal(); });
  saw('held_payments_called_back', 'sender', 180);

  const orders = [0, 1, 2].map((i) => chain.mandate(190 + i, 200));
  seal();
  orders.forEach((id) => { chain.collect(200, id, 900); seal(); });
  saw('debit_at_limit_at_once', 'payee', 200);

  for (let i = 0; i < 10; i += 1) chain.pay(210, 10 + i, 20_000);
  seal();
  for (let i = 0; i < 10; i += 1) { chain.pay(10 + i, 220, 5000 + i); if (i % 2 === 1) seal(); }
  saw('new_accounts_from_one_funder', 'funder', 210);
  return seen;
}
