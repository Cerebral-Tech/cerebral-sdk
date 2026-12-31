/**
 * The rules. They are plain code over blocks: no clock, no chance, no network
 * and no model. The same blocks give the same findings, from wherever one
 * begins to read, as long as that is `LOOKBACK` blocks before the first one
 * that counts.
 *
 * - A pattern is looked for when something is added to it, over the last
 *   `WINDOW` blocks.
 * - It is reported once for each account in each period of `WINDOW` blocks,
 *   counted from block 1, so that no finding depends on older ones.
 */

import type { BlockFacts, Fact } from './facts.js';

/** The blocks that every rule looks back over, and the length of a period. */
export const WINDOW = 600;
/** How far back a finding can reach: a period, the window before it, and the time from a funding to a first transaction. */
export const LOOKBACK = 3 * WINDOW;

/** The numbers of the rules, all of them. */
export const LIMITS = {
  tinyPayments: 20,
  fanOut: 10,
  circleLeast: 3,
  circleMost: 5,
  /** The least that a step of a circle passes on, in percent of the step before. */
  circleKeeps: 90n,
  /** The newest payments into an account that are tried as the step before. It bounds the search. */
  circleTries: 10,
  /** The newest payments into an account that are looked at for these, whether they fit or not. */
  circleLooks: 100,
  refunds: 10,
  disputes: 3,
  calledBack: 5,
  debitPayers: 3,
  /** The least that is taken of a limit, in percent, and within how many blocks of the signing. */
  debitTakes: 90n,
  debitBlocks: 10,
  newAccounts: 10,
} as const;

/** The most transactions that a finding names, the newest. */
export const MOST_NAMED = 40;
/** The most entries of one rule. When more fall into a window, the oldest are left out. */
const MOST_ENTRIES = 50_000;

export type PatternName =
  | 'tiny_payments' | 'fan_out_from_new_account' | 'circle' | 'refund_series' | 'dispute_series' | 'held_payments_called_back' | 'debit_at_limit_at_once'
  | 'new_accounts_from_one_funder';
export type Role = 'sender' | 'receiver' | 'payee' | 'funder' | 'member';

/** Each rule in words that a person can check it by, and what else looks the same. */
export const PATTERNS: Readonly<Record<PatternName, { readonly rule: string; readonly looksTheSame: string }>> = {
  tiny_payments: {
    rule: `One account signed ${LIMITS.tinyPayments} instant payments or more, or received them, each no higher than the fee paid for it, within ${WINDOW} blocks. Held payments do not count.`,
    looksTheSame: 'A meter that pays by use, tips, or a test.',
  },
  fan_out_from_new_account: {
    rule: `An account signed its first transaction and paid ${LIMITS.fanOut} different accounts or more, by instant or held payments, all within ${WINDOW} blocks.`,
    looksTheSame: 'Wages or a prize draw, paid from an account that was made for it.',
  },
  circle: {
    rule: `An instant payment went on through ${LIMITS.circleLeast} to ${LIMITS.circleMost} accounts and came back to the first, each step later than the one before and of ${LIMITS.circleKeeps} to 100 percent of its amount, within ${WINDOW} blocks. Held payments do not count.`,
    looksTheSame: 'A savings club, or friends who settle what they owe each other.',
  },
  refund_series: {
    rule: `One account signed ${LIMITS.refunds} refunds or more within ${WINDOW} blocks.`,
    looksTheSame: 'A shop that calls a product back, or a school or a club that pays fees back.',
  },
  dispute_series: {
    rule: `${LIMITS.disputes} held payments or more, all to one account or all from one, became disputed within ${WINDOW} blocks, since the receiver refused to give them back or did not answer in time.`,
    looksTheSame: 'A shop whose deliveries are late, or a buyer who has bad luck with several shops.',
  },
  held_payments_called_back: {
    rule: `${LIMITS.calledBack} held payments or more, all from one account or all to one, were asked back within ${WINDOW} blocks.`,
    looksTheSame: 'A shop that is out of stock, or a buyer who changes an order.',
  },
  debit_at_limit_at_once: {
    rule: `One account collected ${LIMITS.debitTakes} percent or more of the limit of one period, in that period and within ${LIMITS.debitBlocks} blocks of the signing, under debit orders of ${LIMITS.debitPayers} different payers or more, within ${WINDOW} blocks.`,
    looksTheSame: 'A subscription whose first fee is as high as its limit.',
  },
  new_accounts_from_one_funder: {
    rule: `One account paid ${LIMITS.newAccounts} accounts or more by instant payments, each of which signed its first transaction within ${WINDOW} blocks after that, and all of these first transactions lie within ${WINDOW} blocks.`,
    looksTheSame: 'The faucet of a test network, an employer, or a shop that opens accounts for its customers.',
  },
};

/** A pattern that was seen. It says nothing of why, or of who stands behind an account. */
export interface Finding {
  /** Its block and its place among the findings of that block. It is the same after every replay. */
  readonly id: string;
  readonly pattern: PatternName;
  /** What the account did in it. */
  readonly role: Role;
  /** The account that the rule counts for, or null for a circle, in which all are alike. */
  readonly account: string | null;
  /** The block that completed it. */
  readonly height: number;
  /** How many of what the rule counts the window held then. */
  readonly count: number;
  /** What it rests on, oldest first. */
  readonly transactions: readonly string[];
  /** The blocks of what it rests on, each once. */
  readonly blocks: readonly number[];
  /** The accounts that take part, each once. */
  readonly accounts: readonly string[];
}

/** A finding in one sentence of this server, that may stand behind its name. The count is that of the moment when the rule was met, so it is the least. */
export function says({ pattern, role, count, height }: Finding): string {
  const what: Record<PatternName, string> = {
    tiny_payments: `one account ${role === 'sender' ? 'signed' : 'received'} at least ${count} instant payments that were no higher than their fee`,
    fan_out_from_new_account: `an account signed its first transaction and paid at least ${count} different accounts`,
    circle: `a payment came back to its first account after ${count} steps`,
    refund_series: `one account signed at least ${count} refunds`,
    dispute_series: `at least ${count} held payments ${role === 'sender' ? 'from' : 'to'} one account became disputed`,
    held_payments_called_back: `at least ${count} held payments ${role === 'sender' ? 'from' : 'to'} one account were asked back`,
    debit_at_limit_at_once: `one account collected close to the limit at once under debit orders of at least ${count} payers`,
    new_accounts_from_one_funder: `one account paid at least ${count} accounts that then signed their first transaction`,
  };
  return `this pattern was seen: ${what[pattern]}, within the ${WINDOW} blocks up to block ${height}.`;
}

/** One thing that a rule counts. */
interface Entry {
  readonly height: number;
  readonly transactions: readonly string[];
  /** The other account. */
  readonly other: string;
  /** The blocks of the transactions, where they are not all in `height`. */
  readonly blocks?: readonly number[];
}
interface Step {
  readonly height: number;
  readonly id: string;
  readonly from: string;
  readonly amount: bigint;
  /** Its place in the order of all payments. */
  readonly order: number;
}

/** What was added under a key in the last blocks. */
class Recent<T extends { readonly height: number }> {
  private readonly byKey = new Map<string, T[]>();
  private order: Array<{ key: string; height: number }> = [];
  private gone = 0;

  constructor(private readonly most: number) {}

  get size(): number {
    return this.order.length - this.gone;
  }

  /** Add one, and give all of its key. */
  add(key: string, item: T): readonly T[] {
    const items = this.byKey.get(key) ?? [];
    this.byKey.set(key, items);
    items.push(item);
    this.order.push({ key, height: item.height });
    if (this.size > this.most) this.dropFirst();
    return this.of(key);
  }

  of(key: string): readonly T[] {
    return this.byKey.get(key) ?? [];
  }

  /** Forget what lies before a block. */
  dropBefore(height: number): void {
    while (this.size > 0 && (this.order[this.gone] as { height: number }).height < height) this.dropFirst();
  }

  private dropFirst(): void {
    const { key } = this.order[this.gone] as { key: string };
    this.gone += 1;
    const items = this.byKey.get(key) as T[];
    items.shift(); // of one key, the oldest is the first
    if (items.length === 0) this.byKey.delete(key);
    if (this.gone > 1000 && this.gone * 2 > this.order.length) {
      this.order = this.order.slice(this.gone);
      this.gone = 0;
    }
  }
}

const others = (entries: readonly Entry[]): number => new Set(entries.map(({ other }) => other)).size;
const each = <T>(items: readonly T[]): T[] => [...new Set(items)];

export class Patterns {
  private last: number | undefined;
  private period = -1;
  private readonly reported = new Set<string>();
  private found: Array<Omit<Finding, 'id'>> = [];
  private payments = 0;

  private readonly tiny: Recent<Entry>;
  private readonly firsts: Recent<{ height: number; id: string }>;
  private readonly paid: Recent<Entry>;
  /** Payments by who received them. */
  private readonly into: Recent<Step>;
  private readonly refunds: Recent<Entry>;
  private readonly disputed: Recent<Entry>;
  private readonly calledBack: Recent<Entry>;
  private readonly taken: Recent<{ height: number; id: string; amount: bigint }>;
  private readonly debits: Recent<Entry>;
  private readonly funded: Recent<Entry>;

  constructor({ entries = MOST_ENTRIES }: { entries?: number } = {}) {
    const recent = <T extends { height: number }>(): Recent<T> => new Recent<T>(entries);
    this.tiny = recent();
    this.firsts = recent();
    this.paid = recent();
    this.into = recent();
    this.refunds = recent();
    this.disputed = recent();
    this.calledBack = recent();
    this.taken = recent();
    this.debits = recent();
    this.funded = recent();
  }

  /** How many entries are kept, over all rules. */
  get size(): number {
    return this.all().reduce((sum, { size }) => sum + size, 0);
  }

  private all(): ReadonlyArray<Recent<{ height: number }>> {
    return [this.tiny, this.firsts, this.paid, this.into, this.refunds, this.disputed, this.calledBack, this.taken, this.debits, this.funded];
  }

  /**
   * Take the next block, and give what it completes.
   *
   * @throws {Error} for a block that does not follow the last one.
   */
  take({ height, disputes, txs }: BlockFacts): Finding[] {
    if (this.last !== undefined && height !== this.last + 1) {
      throw new Error(`Block ${height} does not follow block ${this.last}.`);
    }
    this.last = height;
    const period = Math.floor((height - 1) / WINDOW);
    if (period !== this.period) {
      this.period = period;
      this.reported.clear();
    }
    for (const recent of this.all()) recent.dropBefore(height - WINDOW + 1);

    this.found = [];
    for (const { paymentId, sender, receiver } of disputes) this.dispute(height, [paymentId], sender, receiver);
    for (const tx of txs) this.look(height, tx);
    return this.found.map((finding, index) => ({ id: `finding:${height}-${index + 1}`, ...finding }));
  }

  private look(height: number, tx: Fact): void {
    if (tx.type === 'unread') {
      return;
    }
    if (tx.nonce === 0) {
      this.first(height, tx.id, tx.signer);
    }
    switch (tx.type) {
      case 'payment':
        this.payment(height, tx);
        break;
      case 'refund':
        this.count('refund_series', 'sender', this.refunds, tx.signer, { height, transactions: [tx.id], other: tx.to }, LIMITS.refunds);
        break;
      case 'called_back': {
        const entry = { height, transactions: [tx.paymentId, tx.id] };
        this.count('held_payments_called_back', 'sender', this.calledBack, `sender ${tx.sender}`, { ...entry, other: tx.receiver }, LIMITS.calledBack);
        this.count('held_payments_called_back', 'receiver', this.calledBack, `receiver ${tx.receiver}`, { ...entry, other: tx.sender }, LIMITS.calledBack);
        break;
      }
      case 'refused':
        this.dispute(height, [tx.paymentId, tx.id], tx.sender, tx.receiver);
        break;
      case 'collected':
        this.collection(height, tx);
        break;
    }
  }

  /** The first transaction of an account: who had paid it before? */
  private first(height: number, id: string, account: string): void {
    this.firsts.add(account, { height, id });
    const funders = new Map<string, Step>();
    for (const step of this.into.of(account)) if (!funders.has(step.from)) funders.set(step.from, step);
    for (const [funder, step] of funders) {
      const entry = { height, transactions: [step.id, id], other: account, blocks: [step.height, height] };
      this.count('new_accounts_from_one_funder', 'funder', this.funded, funder, entry, LIMITS.newAccounts);
    }
  }

  private payment(height: number, { id, signer, to, amount, fee, held }: Extract<Fact, { type: 'payment' }>): void {
    if (!held && amount <= fee) {
      this.count('tiny_payments', 'sender', this.tiny, `sender ${signer}`, { height, transactions: [id], other: to }, LIMITS.tinyPayments);
      this.count('tiny_payments', 'receiver', this.tiny, `receiver ${to}`, { height, transactions: [id], other: signer }, LIMITS.tinyPayments);
    }
    const paid = this.paid.add(signer, { height, transactions: [id], other: to });
    if (this.firsts.of(signer).length > 0 && others(paid) >= LIMITS.fanOut) {
      this.report('fan_out_from_new_account', 'sender', signer, height, others(paid), paid);
    }
    if (!held) {
      const step = { height, id, from: signer, amount, order: (this.payments += 1) };
      this.circle(to, [step], height);
      this.into.add(to, step);
    }
  }

  /**
   * Look for the steps before a payment, back to the account that it reaches.
   *
   * @param end   The account that the last step paid.
   * @param steps The steps found so far, the last first.
   */
  private circle(end: string, steps: Step[], height: number): boolean {
    const next = steps.at(-1) as Step;
    if (next.from === end) {
      const accounts = steps.map(({ from }) => from).reverse();
      const members = [...accounts].sort().join();
      this.report('circle', 'member', members, height, steps.length, [...steps].reverse().map(({ height: at, id, from }) => ({ height: at, transactions: [id], other: from })), accounts);
      return true;
    }
    if (steps.length === LIMITS.circleMost) {
      return false;
    }
    let tries = 0;
    const before = this.into.of(next.from);
    const until = Math.max(0, before.length - LIMITS.circleLooks);
    for (let i = before.length - 1; i >= until && tries < LIMITS.circleTries; i -= 1) {
      const step = before[i] as Step;
      if (step.order > next.order || (step.from === end && steps.length + 1 < LIMITS.circleLeast)) continue; // later, or only there and back
      if (next.amount > step.amount || next.amount * 100n < step.amount * LIMITS.circleKeeps || steps.some(({ from }) => from === step.from)) continue;
      tries += 1;
      if (this.circle(end, [...steps, step], height)) return true;
    }
    return false;
  }

  private dispute(height: number, transactions: string[], sender: string, receiver: string): void {
    this.count('dispute_series', 'sender', this.disputed, `sender ${sender}`, { height, transactions, other: receiver }, LIMITS.disputes);
    this.count('dispute_series', 'receiver', this.disputed, `receiver ${receiver}`, { height, transactions, other: sender }, LIMITS.disputes);
  }

  private collection(height: number, { id, signer, amount, mandate }: Extract<Fact, { type: 'collected' }>): void {
    if (height - mandate.height > LIMITS.debitBlocks) {
      return;
    }
    // A limit is that of one period, so what is taken in another does not add to it.
    const period = Math.floor((height - mandate.height) / mandate.period);
    const all = this.taken.add(`${mandate.id} ${period}`, { height, id, amount });
    const sum = all.reduce((total, one) => total + one.amount, 0n);
    const isMost = (taken: bigint): boolean => taken * 100n >= mandate.limit * LIMITS.debitTakes;
    if (!isMost(sum) || isMost(sum - amount)) {
      return; // not yet, or already before this one
    }
    const entry = { height, transactions: [mandate.id, ...all.map((one) => one.id)], other: mandate.payer, blocks: [mandate.height, ...all.map((one) => one.height)] };
    const debits = this.debits.add(signer, entry);
    if (others(debits) >= LIMITS.debitPayers) {
      this.report('debit_at_limit_at_once', 'payee', signer, height, others(debits), debits);
    }
  }

  /** Add an entry to a rule that counts entries, or their other accounts where each counts once. */
  private count(pattern: PatternName, role: Role, recent: Recent<Entry>, key: string, entry: Entry, least: number): void {
    const entries = recent.add(key, entry);
    if (entries.length >= least) {
      this.report(pattern, role, key.split(' ').at(-1) as string, entry.height, entries.length, entries);
    }
  }

  private report(pattern: PatternName, role: Role, key: string, height: number, count: number, entries: readonly Entry[], members?: readonly string[]): void {
    const name = `${pattern} ${role} ${key}`;
    if (this.reported.has(name)) {
      return;
    }
    this.reported.add(name);
    const named: Entry[] = [];
    let size = 0;
    for (const entry of [...entries].reverse()) {
      if (size + entry.transactions.length > MOST_NAMED) break;
      size += entry.transactions.length;
      named.unshift(entry);
    }
    this.found.push({
      pattern, role, account: members ? null : key, height, count,
      transactions: each(named.flatMap(({ transactions }) => transactions)),
      blocks: each(named.flatMap((entry) => entry.blocks ?? [entry.height])).sort((one, other) => one - other),
      accounts: members ?? each([key, ...named.map(({ other }) => other)]),
    });
  }
}
