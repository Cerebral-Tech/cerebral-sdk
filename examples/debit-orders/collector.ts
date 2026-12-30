/**
 * The merchant's side of debit orders: what is owed, what is paid, and how an
 * instalment is collected once and not twice. merchant.ts is its command line.
 */

import { SafeSender, buildInstantPayment, buildMandateCollect, type Address, type Gateway, type SendOutcome } from '@cerebral/sdk';
import type { Net } from '../shared/account.ts';
import type { Records } from '../shared/store.ts';

/** A customer's debit order, as the merchant's records hold it. Amounts are in the smallest unit. */
export interface Order {
  customer: string;
  mandateId: string;
  payer: Address;
  /** What the merchant collects in each period. The mandate's cap may be higher. */
  amount: string;
  cap: string;
  /** The terms of the mandate, in blocks. Period n begins at createdAt + (n - 1) * periodBlocks. */
  createdAt: number;
  periodBlocks: number;
  expiresAt: number;
  /** How the mandate stands, and the block at which it was cancelled or expired. */
  state: string;
  endedAt?: number;
  /** What was collected: the period, and the transaction and the block that did it. */
  paid: Array<{ period: number; txId: string; height: number }>;
  /** How often a collection for a period was given up. Each further one needs a name of its own. */
  givenUp: Record<number, number>;
  /** Why the last collection did not go through, or was not tried. */
  note?: string;
  /** Set while a collection was sent and it is not known what became of it. */
  inDoubt?: boolean;
}

/** The last period that has begun when the chain is at `height`. No period begins once the mandate has ended. */
export function lastPeriod({ createdAt, periodBlocks, expiresAt, endedAt = expiresAt }: Order, height: number): number {
  return Math.floor((Math.min(height, endedAt - 1) - createdAt) / periodBlocks) + 1;
}

/** The periods that have begun and are not paid: the present one first, since only its own time is left to it, then the oldest. */
export function unpaid(order: Order, height: number): number[] {
  const last = lastPeriod(order, height);
  const open = Array.from({ length: last }, (_, i) => i + 1).filter((period) => !order.paid.some((one) => one.period === period));
  return open.at(-1) === last ? [last, ...open.slice(0, -1)] : open;
}

export interface CollectorOptions {
  net: Net;
  store: Records;
  shop: Address;
  sender: SafeSender;
  /** Another account of the merchant. A collection that is given up is replaced by a payment of 1 to it. */
  spare: Address;
  say?: (line: string) => void;
}

export class Collector {
  readonly #net: Net;
  readonly #store: Records;
  readonly #shop: Address;
  readonly #sender: SafeSender;
  readonly #spare: Address;
  readonly #say: (line: string) => void;

  constructor({ net, store, shop, sender, spare, say = () => undefined }: CollectorOptions) {
    this.#net = net;
    this.#store = store;
    this.#shop = shop;
    this.#sender = sender;
    this.#spare = spare;
    this.#say = say;
  }

  orders(): Order[] {
    return this.#store.all('order:').map((order) => JSON.parse(order) as Order);
  }

  #keep(order: Order): void {
    this.#store.setItem(`order:${order.customer}`, JSON.stringify(order));
  }

  /** Take on a customer's mandate. What it allows is read from the chain and not from the customer. */
  async add(customer: string, mandateId: string, amount: string): Promise<Order> {
    const mandate = await this.#net.gateway.getMandate(mandateId);
    const { payer, payee, capPerPeriod: cap, createdAt, periodBlocks, expiresAt, state } = mandate;
    const known = this.orders().find((order) => order.customer === customer || order.mandateId === mandate.mandateId);
    if (known) throw new Error(`The records have ${known.customer} with mandate ${known.mandateId} already.`);
    if (payee !== this.#shop) throw new Error('This mandate lets somebody else collect.');
    if (state !== 'active') throw new Error(`This mandate is ${state}.`);
    if (!/^[1-9]\d*$/.test(amount) || BigInt(amount) > BigInt(cap)) throw new Error(`The amount must be a whole number from 1 to ${cap}, the most that the customer allows in a period.`);
    if (mandate.collections.length > 0) throw new Error('This mandate has been collected from, and these records do not know of it. Find the records that do.');
    const order: Order = { customer, mandateId: mandate.mandateId, payer, amount, cap, createdAt, periodBlocks, expiresAt, state, paid: [], givenUp: {} };
    this.#keep(order);
    return order;
  }

  /**
   * Collect what is due now. Call it as often as you like: an instalment that is
   * paid, or on its way, is not collected again.
   *
   * @returns false when a collection is in doubt. Nothing else is sent until it is
   *   settled, since the chain takes an account's transactions in their order.
   */
  async collectDue(): Promise<boolean> {
    const { height } = await this.#net.gateway.getChainStatus();
    // First what an earlier run may have left behind, also when it was killed.
    for (const order of this.orders()) {
      for (const period of unpaid(order, height + 1)) {
        const outcome = await this.#earlier(nameOf(order, period));
        if (outcome && !(await this.#settle(order, period, outcome))) return false;
      }
    }
    for (const order of this.orders()) {
      for (const period of unpaid(order, height + 1)) {
        const why = await this.#obstacle(order);
        order.note = why;
        this.#keep(order);
        if (why !== undefined) {
          this.#say(`${order.customer}: period ${period} not collected, ${why}`);
          break;
        }
        const { chainId } = this.#net;
        const outcome = await this.#sender.send(nameOf(order, period), (slot) => buildMandateCollect(chainId, { ...slot, mandateId: order.mandateId, amount: order.amount }));
        if (!(await this.#settle(order, period, outcome))) return false;
        if (order.note !== undefined) break;
      }
    }
    return true;
  }

  /** What became of a collection that was sent before, or undefined when none was. Signs nothing. */
  async #earlier(name: string): Promise<SendOutcome | undefined> {
    try {
      return await this.#sender.resume(name);
    } catch (error) {
      const reason = (error as { details?: { reason?: string } }).details?.reason;
      if (reason === 'unknown_name' || reason === 'not_sent') return undefined;
      throw error;
    }
  }

  /** Why the chain would not take a collection for this order in its next block, or undefined when it would. */
  async #obstacle(order: Order): Promise<string | undefined> {
    const { gateway } = this.#net;
    const { height } = await gateway.getChainStatus();
    const next = height + 1;
    const mandate = await this.#look(order);
    // A collection that the records do not know means that they are old or not the only ones. To go on could collect twice.
    if (mandate.collections.some(({ txId }) => !order.paid.some((one) => one.txId === txId))) return 'the chain has a collection that these records do not know: find out why first';
    if (order.state !== 'active') return `the mandate is ${order.state}`;
    if (next >= order.expiresAt) return 'the mandate is expired';
    const begins = order.createdAt + Math.floor((next - order.createdAt) / order.periodBlocks) * order.periodBlocks;
    const collected = mandate.collections.filter((one) => one.height >= begins).reduce((sum, one) => sum + BigInt(one.amount), 0n);
    const left = BigInt(order.cap) - collected;
    if (left < BigInt(order.amount)) return `the mandate allows ${left} more before block ${begins + order.periodBlocks}`;
    const { balance } = await gateway.getAccount(order.payer);
    if (BigInt(balance) < BigInt(order.amount)) return `the account holds ${balance}`;
    return undefined;
  }

  /** Read how the mandate stands and note it. */
  async #look(order: Order): Promise<Gateway.MandateRecord> {
    const mandate = await this.#net.gateway.getMandate(order.mandateId, { limit: 200 });
    order.state = mandate.state;
    if (mandate.endHeight !== null) order.endedAt = mandate.endHeight;
    this.#keep(order);
    return mandate;
  }

  /** Note what became of a collection. False when that is not known yet. */
  async #settle(order: Order, period: number, outcome: SendOutcome): Promise<boolean> {
    const known = outcome.match<boolean | { stuck: string; first: boolean }>({
      committed: ({ txId, height }) => {
        order.paid.push({ period, txId, height });
        order.note = undefined;
        this.#say(`${order.customer}: period ${period} collected, ${order.amount} in block ${height}`);
        return true;
      },
      // It may still go through, so it is no failure yet.
      unknown: ({ reason, txIds }) => ({ stuck: reason ?? 'no block has taken it', first: txIds.length === 1 }),
      refused: ({ reason }) => {
        order.note = `the network can never take it: ${reason}`;
        return true;
      },
      // Nothing was collected, and the same name may be sent again. The next round does.
      cannotCommit: () => {
        order.note = 'another transaction of the shop took its place';
        return true;
      },
      // The payment of 1 to the spare account was made, so this collection never will be. The next one gets a new name.
      replaced: () => {
        order.givenUp[period] = (order.givenUp[period] ?? 0) + 1;
        order.note = 'the collection did not go through and was given up';
        this.#say(`${order.customer}: period ${period} not collected, ${order.note}`);
        return true;
      },
    });
    order.inDoubt = typeof known !== 'boolean';
    if (typeof known === 'boolean') {
      this.#keep(order);
      return known;
    }
    if (known.first && (await this.#isHopeless(order, known.stuck))) return this.#giveUp(order, period);
    order.note = `sent and in doubt, ${known.stuck === 'insufficient_balance' ? 'since the shop cannot pay the fee' : known.stuck}`;
    this.#keep(order);
    this.#say(`${order.customer}: period ${period} ${order.note}. It may still be collected`);
    return false;
  }

  /** Whether a collection in doubt waits for something that time does not mend: it would hold up every other customer. */
  async #isHopeless(order: Order, reason: string): Promise<boolean> {
    if (reason === 'mandate_not_found' || reason === 'over_mandate_cap') return true;
    // The node takes a collection although the payer is short, and then no block does. No reason comes back, so look.
    return BigInt((await this.#net.gateway.getAccount(order.payer)).balance) < BigInt(order.amount);
  }

  /**
   * Give a collection up. It may still go through, so it is not just forgotten:
   * a payment of 1 to the spare account is signed for the same place in the
   * queue, and the chain takes one of the two.
   */
  async #giveUp(order: Order, period: number): Promise<boolean> {
    const { chainId } = this.#net;
    const outcome = await this.#sender.replace(nameOf(order, period), (slot) => buildInstantPayment(chainId, { ...slot, to: this.#spare, amount: '1' }));
    return this.#settle(order, period, outcome);
  }

  /** Collect as periods begin, until period `until` of every order has been tried or its mandate has ended. */
  async watch(until: number, signal?: AbortSignal): Promise<void> {
    const { gateway } = this.#net;
    /** The block at which an order that is not paid up is looked at again. */
    const again = new Map<string, number>();
    const { height: start } = await gateway.getChainStatus();
    for await (const { height } of gateway.followBlocks({ after: Math.max(0, start - 1), ...(signal ? { signal } : {}) })) {
      const running = (order: Order): boolean => order.state === 'active' && height + 1 < order.expiresAt;
      const due = this.orders().filter((order) => running(order) && unpaid(order, height + 1).length > 0 && height >= (again.get(order.customer) ?? 0));
      let settled = true;
      if (due.length > 0) {
        settled = await this.collectDue();
        for (const order of this.orders()) {
          // Try again ten times in a period, and at once when the next one begins.
          const next = order.createdAt + lastPeriod(order, height + 1) * order.periodBlocks - 1;
          again.set(order.customer, Math.min(next, height + Math.ceil(order.periodBlocks / 10)));
        }
      }
      if (settled && this.orders().every((order) => !running(order) || lastPeriod(order, height + 1) >= until)) return;
    }
  }

  /** What is paid and what is owed, line by line. */
  async list(): Promise<string[]> {
    const { height } = await this.#net.gateway.getChainStatus();
    const lines: string[] = [];
    for (const order of this.orders()) {
      await this.#look(order);
      const open = unpaid(order, height + 1);
      const sum = (count: number): string => String(BigInt(order.amount) * BigInt(count));
      lines.push(`${order.customer}: paid ${sum(order.paid.length)}, owes ${sum(open.length)}, mandate ${order.state} ${order.endedAt === undefined ? `until block ${order.expiresAt}` : `at block ${order.endedAt}`}`);
      for (let period = 1; period <= lastPeriod(order, height + 1); period += 1) {
        const paid = order.paid.find((one) => one.period === period);
        lines.push(`  period ${period}: ${paid ? `paid in block ${paid.height} by ${paid.txId}` : 'owed'}`);
      }
      if (open.length > 0 && order.state !== 'active' && !order.inDoubt) lines.push('  the mandate has ended: ask the customer to pay what is owed in another way');
      else if (open.length > 0 && order.note !== undefined) lines.push(`  last try: ${order.note}`);
    }
    return lines;
  }
}

/** The name of a collection for `SafeSender`: always the same for one instalment, so that no run ever collects it a second time. */
const nameOf = ({ mandateId, givenUp }: Order, period: number): string => `collect ${mandateId} period ${period} try ${(givenUp[period] ?? 0) + 1}`;
