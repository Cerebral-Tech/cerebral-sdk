/**
 * Follows the chain through the gateway, puts beside each transaction what it
 * refers to, and keeps what the rules find. It reads at the pace of a follower,
 * so that it leaves room for the other calls of this process.
 *
 * It keeps everything in memory. After a restart it reads the blocks again that
 * the rules look back over, and finds the same.
 */

import { CerebralError, CerebralErrorCode, GatewayClient } from '@cerebral/sdk';
import type { Gateway, GatewayFetch } from '@cerebral/sdk';
import { INTERFACE_VERSION } from '../definitions.js';
import type { BlockFacts, Fact } from './facts.js';
import { LOOKBACK, Patterns, WINDOW, type Finding, type PatternName } from './patterns.js';

/** The most findings that are kept, the newest. */
export const MOST_FINDINGS = 1000;
/** The most transactions that are kept since others refer to them. */
const MOST_REFERRED = 5000;
/** How many blocks it may be behind and still count as live. */
const LIVE_WITHIN = 5;

export interface ObserverOptions {
  gatewayUrl: string;
  chainId?: string | undefined;
  /** The first block to report from. A window before the present one when not set. */
  from?: number | undefined;
  fetch?: GatewayFetch;
  /** How many findings are kept, 1000 when not set. */
  keep?: number;
  /** The first wait after a fault, in milliseconds. 1000 when not set. It doubles up to 30 times that. */
  retryMs?: number;
  /** What the gateway takes from one address in a second. The SDK's own number when not set. */
  requestsPerSecond?: number;
}

/**
 * - `not_begun`: the first block to report from lies beyond the end of the chain.
 * - `catching_up`: it has blocks to read, so that newer patterns may be missing.
 * - `gateway_behind`: the gateway's node is behind, or the chain stands still.
 * - `gateway_gone`: no answer comes.
 * - `cannot_read`: the gateway gives something that does not hold. It stays there, and skips nothing.
 */
export type ObserverState = 'live' | 'not_begun' | 'catching_up' | 'gateway_behind' | 'gateway_gone' | 'cannot_read';

export interface ObserverStatus {
  state: ObserverState;
  /** The chain, or null before the gateway has named it. */
  chainId: string | null;
  /** The first block that it reports from, or null before it has begun. */
  from: number | null;
  /** The last block that it has judged, 0 for none. */
  seenTo: number;
  /** The last block of the chain, or null when the gateway does not say. */
  height: number | null;
  findings: number;
  /** Findings that made room for newer ones. */
  forgotten: number;
  /** Transactions and events of a kind that it does not know. */
  unread: number;
}

export interface FindingFilter {
  pattern?: PatternName | undefined;
  /** An account that takes part. */
  account?: string | undefined;
  /** The id of a finding: only older ones. */
  before?: string | undefined;
  limit: number;
}

type Committed = Exclude<Gateway.Transaction, { kind: 'unknown' }>;

export class Observer {
  /** The last fault that following goes on after, or undefined since the last block that was read. */
  trouble: unknown;
  private readonly over = new AbortController();
  private readonly keep: number;
  private readonly retryMs: number;
  private wait: number;

  // What is known of one chain.
  chainId: string | undefined;
  from: number | undefined;
  private last: { height: number; hash: string } | undefined;
  private patterns = new Patterns();
  private findings: Finding[] = [];
  private forgotten = 0;
  private unread = 0;
  private readonly referred = new Map<string, Committed>();

  constructor(private readonly options: ObserverOptions) {
    this.keep = options.keep ?? MOST_FINDINGS;
    this.retryMs = this.wait = options.retryMs ?? 1000;
  }

  /** The last block that was judged. */
  get seenTo(): number {
    return this.last?.height ?? 0;
  }

  /** Follow the chain until `stop`. It never throws. */
  start(): void {
    void this.run();
  }

  stop(): void {
    this.over.abort();
  }

  /** What it has seen, and how the chain stands now. */
  async status(signal: AbortSignal): Promise<ObserverStatus> {
    let height: number | null = null;
    let state: ObserverState;
    try {
      const network = await this.client(this.chainId ?? this.options.chainId, 0).getNetworkStatus({ signal });
      height = network.height;
      const moves = network.state === 'live' || network.state === 'on_demand';
      state = cannotRead(this.trouble) ? 'cannot_read' : !moves || height < this.seenTo ? 'gateway_behind' : this.from !== undefined && this.from > height ? 'not_begun' : height - this.seenTo > LIVE_WITHIN || this.trouble !== undefined ? 'catching_up' : 'live';
    } catch (error) {
      state = cannotRead(error) ? 'cannot_read' : 'gateway_gone';
    }
    return {
      state, height, chainId: this.chainId ?? null, from: this.from ?? null, seenTo: this.seenTo, findings: this.findings.length, forgotten: this.forgotten, unread: this.unread,
    };
  }

  /** Findings, the newest first. */
  find({ pattern, account, before, limit }: FindingFilter): { findings: Finding[]; more: boolean } {
    const [height, place] = placeOf(before);
    const all = this.findings.filter((finding) => {
      const [at, nth] = placeOf(finding.id);
      return (
        (pattern === undefined || finding.pattern === pattern) && (account === undefined || finding.accounts.includes(account)) && (at < height || (at === height && nth < place))
      );
    });
    return { findings: all.reverse().slice(0, limit), more: all.length > limit };
  }

  get(id: string): Finding | undefined {
    return this.findings.find((finding) => finding.id === id);
  }

  /** What the chain says of an account now, or undefined when the gateway does not say. */
  async account(account: string, signal: AbortSignal): Promise<{ balance: string; nonce: number; exists: boolean } | undefined> {
    try {
      const { balance, nonce, exists } = await this.client(this.chainId, 0).getAccount(account, { signal });
      return { balance, nonce, exists };
    } catch {
      return undefined;
    }
  }

  private client(chainId: string | undefined, readRetries = 3): GatewayClient {
    const { gatewayUrl, fetch, requestsPerSecond } = this.options;
    return new GatewayClient({
      baseUrl: gatewayUrl, readRetries, ...(chainId === undefined ? {} : { chainId }), ...(fetch === undefined ? {} : { fetch }), ...(requestsPerSecond === undefined ? {} : { requestsPerSecond }),
    });
  }

  private async run(): Promise<void> {
    const { signal } = this.over;
    while (!signal.aborted) {
      try {
        await this.follow(signal);
      } catch (error) {
        this.trouble = error;
      }
      if (!signal.aborted) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, this.wait);
          signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
        });
        this.wait = Math.min(this.wait * 2, this.retryMs * 30);
      }
    }
  }

  /** Follow the chain that the gateway serves now, from the last block that was judged. */
  private async follow(signal: AbortSignal): Promise<void> {
    const { chainId, height, protocolVersion } = await this.client(this.options.chainId).getChainStatus({ signal });
    if (protocolVersion !== INTERFACE_VERSION) {
      throw new Unreadable('another interface');
    }
    if (chainId !== this.chainId) {
      this.begin(chainId, height);
    }
    const from = this.from as number;
    const client = this.client(chainId);
    const after = this.last ? { after: this.last.height, afterHash: this.last.hash } : { after: Math.max(0, from - 1 - LOOKBACK) };
    for await (const block of client.followBlocks({ ...after, signal, onTrouble: (error) => (this.trouble = error) })) {
      const facts = await this.read(client, block, signal);
      if (signal.aborted) {
        return;
      }
      for (const finding of this.patterns.take(facts)) {
        if (finding.height >= from) this.findings.push(finding);
      }
      const excess = Math.max(0, this.findings.length - this.keep);
      this.findings.splice(0, excess);
      this.forgotten += excess;
      this.unread += block.transitions.filter(({ type }) => type === 'unknown').length + facts.txs.filter(({ type }) => type === 'unread').length;
      this.last = { height: block.height, hash: block.hash };
      this.trouble = undefined;
      this.wait = this.retryMs;
    }
  }

  /** Begin with a chain, and forget what was known of another. */
  private begin(chainId: string, height: number): void {
    this.from = this.chainId === undefined && this.options.from !== undefined ? this.options.from : Math.max(1, height - WINDOW + 1);
    this.chainId = chainId;
    this.last = undefined;
    this.patterns = new Patterns();
    this.findings = [];
    this.forgotten = 0;
    this.unread = 0;
    this.referred.clear();
  }

  private async read(client: GatewayClient, block: { height: number; txIds: string[]; transitions: Gateway.Transition[] }, signal: AbortSignal): Promise<BlockFacts> {
    const txs: Fact[] = [];
    for (const [position, id] of block.txIds.entries()) {
      const tx = await this.transaction(client, id, signal);
      if (tx.kind === 'unknown') {
        txs.push({ type: 'unread', id });
        continue;
      }
      if (tx.height !== block.height || tx.position !== position) {
        throw new Unreadable('a transaction is not where its block has it');
      }
      txs.push(await this.factOf(client, tx, signal));
    }
    const disputes = block.transitions.flatMap((one) => (one.type === 'dispute_opened' ? [{ paymentId: one.paymentId, sender: one.sender, receiver: one.receiver }] : []));
    return { height: block.height, disputes, txs };
  }

  private transaction(client: GatewayClient, id: string, signal: AbortSignal): Promise<Gateway.Transaction> {
    // `inTurn` has the SDK make the read wait for the turn of a follower, as those of `followBlocks` do.
    return client.getTransaction(id, { signal, inTurn: true } as { signal: AbortSignal });
  }

  private async factOf(client: GatewayClient, tx: Committed, signal: AbortSignal): Promise<Fact> {
    const base = { id: tx.id, signer: tx.signer, nonce: tx.nonce, fee: BigInt(tx.fee) };
    switch (tx.kind) {
      case 'instant_payment':
      case 'protected_payment':
        return { ...base, type: 'payment', to: tx.fields.to, amount: BigInt(tx.fields.amount), held: tx.kind === 'protected_payment' };
      case 'refund':
        return { ...base, type: 'refund', to: tx.fields.to, amount: BigInt(tx.fields.amount) };
      case 'reversal_request':
      case 'reversal_refuse': {
        const { paymentId } = tx.fields;
        const paid = await this.refer(client, paymentId, 'protected_payment', signal);
        return { ...base, type: tx.kind === 'reversal_request' ? 'called_back' : 'refused', paymentId, sender: paid.signer, receiver: paid.fields.to };
      }
      case 'mandate_collect': {
        const { mandateId, amount } = tx.fields;
        const made = await this.refer(client, mandateId, 'mandate_create', signal);
        return { ...base, type: 'collected', amount: BigInt(amount), mandate: { id: mandateId, payer: made.signer, limit: BigInt(made.fields.capPerPeriod), period: made.fields.periodBlocks, height: made.height } };
      }
      default:
        return { ...base, type: 'other' };
    }
  }

  /** The transaction that another one refers to, of the kind that it must have. */
  private async refer<K extends Committed['kind']>(client: GatewayClient, id: string, kind: K, signal: AbortSignal): Promise<Extract<Committed, { kind: K }>> {
    const kept = this.referred.get(id);
    const tx = kept ?? (await this.transaction(client, id, signal));
    if (tx.kind !== kind) {
      throw new Unreadable('a transaction refers to one of another kind');
    }
    if (!kept) {
      this.referred.set(id, tx as Committed);
      if (this.referred.size > MOST_REFERRED) this.referred.delete(this.referred.keys().next().value as string);
    }
    return tx as Extract<Committed, { kind: K }>;
  }
}

/** The gateway gave something that cannot be right. */
class Unreadable extends Error {}

const cannotRead = (error: unknown): boolean => error instanceof Unreadable || (CerebralError.is(error) && error.code === CerebralErrorCode.BadAnswer);

/** The block of a finding and its place there. Past every finding when there is none. */
function placeOf(id: string | undefined): [number, number] {
  const [, height, place] = /^finding:([0-9]+)-([0-9]+)$/.exec(id ?? '') ?? [];
  return height === undefined ? [Infinity, 0] : [Number(height), Number(place)];
}
