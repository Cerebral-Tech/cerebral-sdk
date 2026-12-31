/**
 * The merchant's side of debit orders: what is owed, what is paid, and how an
 * instalment is collected once and not twice. merchant.ts is its command line.
 */

import { CerebralError, SafeSender, buildInstantPayment, buildMandateCollect, type Address, type Gateway, type SendOutcome } from '@cerebral/sdk';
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
  /** What was collected: the period, how much, and the transaction and the block that did it. */
  paid: Array<{ period: number; amount: string; txId: string; height: number }>;
  /** What was sent last. `replaced`: its replacement was sent as well, and not only signed. */
  sent?: { period: number; amount: string; replaced?: true };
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

/** How a try ended: `again` when nothing was collected and it may be tried again, `never` when the network cannot take it. */
type End = 'paid' | 'again' | 'never' | 'in doubt';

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
    const orders = this.#store.all('order:').map((order) => JSON.parse(order) as Order);
    return orders.sort((one, other) => (one.customer === other.customer ? one.createdAt - other.createdAt : one.customer < other.customer ? -1 : 1));
  }

  #keep(order: Order): void {
    this.#store.setItem(`order:${order.mandateId}`, JSON.stringify(order));
  }

  /** Take on a customer's mandate, the first or one after the last has ended. What it allows is read from the chain and not from the customer. */
  async add(customer: string, mandateId: string, amount: string): Promise<Order> {
    const mandate = await this.#net.gateway.getMandate(mandateId);
    const { payer, payee, capPerPeriod: cap, createdAt, periodBlocks, expiresAt, state } = mandate;
    for (const order of this.orders()) if (order.customer === customer) await this.#look(order);
    const known = this.orders().find((order) => (order.customer === customer && order.state === 'active') || order.mandateId === mandate.mandateId);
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
    if (!(await this.#settleEarlier())) return false;
    const { height } = await this.#net.gateway.getChainStatus();
    for (const order of this.orders()) {
      for (const period of unpaid(order, height + 1)) {
        let end: End = 'again';
        // Another try at once when one came to nothing. Three times, and the rest is for the next run.
        for (let tries = 0; end === 'again' && tries < 3; tries += 1) {
          const why = await this.#obstacle(order);
          order.note = why;
          this.#keep(order);
          if (why !== undefined) {
            this.#say(`${order.customer}: period ${period} not collected, ${why}`);
            break;
          }
          end = await this.#collect(order, period);
        }
        if (end === 'in doubt') return false;
        if (end !== 'paid') break;
      }
    }
    return true;
  }

  async #collect(order: Order, period: number): Promise<End> {
    const { chainId } = this.#net;
    // Noted before it is sent, so that it is looked for later whatever becomes of the mandate. A name stands for one amount.
    const amount = order.sent?.period === period ? order.sent.amount : order.amount;
    order.sent = { period, amount };
    this.#keep(order);
    const outcome = await this.#sender.send(nameOf(order, period), (slot) => buildMandateCollect(chainId, { ...slot, mandateId: order.mandateId, amount }));
    return this.#settle(order, period, outcome);
  }

  /**
   * First what an earlier run left behind, also when it was killed: all that the
   * sender says may still commit, and the last that each order has sent, of which
   * the sender may know the end and the order not. The period may be one that is
   * no longer owed, since the customer can cancel in the block that collects.
   */
  async #settleEarlier(): Promise<boolean> {
    const orders = this.orders();
    const names = new Set([...(await this.#sender.unfinished()), ...orders.flatMap((order) => (order.sent ? [nameOf(order, order.sent.period)] : []))]);
    for (const name of names) {
      const outcome = await this.#earlier(name);
      if (outcome === undefined) continue;
      const [, mandateId, period] = /^collect (\w+) period (\d+) /.exec(name) ?? [];
      const order = orders.find((one) => one.mandateId === mandateId);
      if (order === undefined) throw new Error(`The records do not know what "${name}" was sent for. Find out why before anything else is collected.`);
      order.sent ??= { period: Number(period), amount: order.amount };
      if ((await this.#settle(order, Number(period), outcome)) === 'in doubt') return false;
    }
    return true;
  }

  /** What became of a collection that was sent before, or undefined when none was. Signs nothing. */
  async #earlier(name: string): Promise<SendOutcome | undefined> {
    try {
      return await this.#sender.resume(name);
    } catch (error) {
      const reason = (error as { details?: { reason?: string } }).details?.reason;
      if (reason === 'not_sent') await this.#sender.forget(name); // or it would keep its place in the order, which nothing ever fills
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

  /** Note what became of a collection. */
  async #settle(order: Order, period: number, outcome: SendOutcome): Promise<End> {
    const { amount } = order.sent as { amount: string };
    const end = outcome.match<End | { stuck: string; first: boolean }>({
      committed: ({ txId, height }) => {
        if (!order.paid.some((one) => one.txId === txId)) {
          order.paid.push({ period, amount, txId, height });
          this.#say(`${order.customer}: period ${period} collected, ${amount} in block ${height}`);
        }
        order.note = undefined;
        return 'paid';
      },
      // It may still go through, so it is no failure yet. A second id is that of a replacement, which a kill may have left signed and not sent.
      unknown: ({ reason, txIds }) => ({ stuck: reason ?? 'no block has taken it', first: txIds.length === 1 }),
      refused: ({ reason }) => {
        order.note = `the network can never take it: ${reason}`;
        this.#say(`${order.customer}: period ${period} not collected, ${order.note}`);
        return 'never';
      },
      // Nothing was collected, and the same name may be sent again.
      cannotCommit: () => {
        order.note = 'another transaction of the shop took its place';
        return 'again';
      },
      // The payment of 1 to the spare account was made, so this collection never will be. The next one gets a new name.
      replaced: () => {
        order.givenUp[period] = (order.givenUp[period] ?? 0) + 1;
        order.sent = undefined;
        order.note = 'the collection did not go through and was given up';
        this.#say(`${order.customer}: period ${period} not collected, ${order.note}`);
        return 'again';
      },
    });
    order.inDoubt = typeof end !== 'string';
    if (typeof end === 'string') {
      this.#keep(order);
      return end;
    }
    if ((end.first || !order.sent?.replaced) && (await this.#isHopeless(order, amount, end.stuck))) return this.#giveUp(order, period);
    order.note = `sent and in doubt, ${end.stuck === 'insufficient_balance' ? 'since the shop cannot pay the fee' : end.stuck}`;
    this.#keep(order);
    this.#say(`${order.customer}: period ${period} ${order.note}. It may still be collected`);
    return 'in doubt';
  }

  /** Whether a collection in doubt waits for something that time does not mend: it would hold up every other customer. */
  async #isHopeless(order: Order, amount: string, reason: string): Promise<boolean> {
    if (reason === 'mandate_not_found' || reason === 'over_mandate_cap') return true;
    if ((await this.#look(order)).state !== 'active') return true;
    // The node takes a collection although the payer is short, and then no block does. No reason comes back, so look.
    return BigInt((await this.#net.gateway.getAccount(order.payer)).balance) < BigInt(amount);
  }

  /**
   * Give a collection up. It may still go through, so it is not just forgotten:
   * a payment of 1 to the spare account is signed for the same place in the
   * queue, and the chain takes one of the two.
   */
  async #giveUp(order: Order, period: number): Promise<End> {
    const { chainId } = this.#net;
    const outcome = await this.#sender.replace(nameOf(order, period), (slot) => buildInstantPayment(chainId, { ...slot, to: this.#spare, amount: '1' }));
    if (order.sent) order.sent.replaced = true; // only now that it has left
    this.#keep(order);
    return this.#settle(order, period, outcome);
  }

  /**
   * Collect as periods begin, until period `until` was tried or the chain says that
   * the mandate has ended: for every order, or for that of one customer. It never ends while a
   * collection is in doubt.
   */
  async watch(until: number, customer?: string): Promise<void> {
    const { gateway } = this.#net;
    const goOn = (error: unknown): false => {
      if (!isPassing(error)) throw error;
      this.#say('the gateway did not answer: the next block asks again');
      return false;
    };
    /** The block at which an order that is not paid up is looked at again, by its mandate. */
    const again = new Map<string, number>();
    let settled = false; // the first round looks for what an earlier run left
    if (customer !== undefined && !this.orders().some((order) => order.customer === customer)) throw new Error(`The records have no customer ${customer}.`);
    const { height: start } = await gateway.getChainStatus();
    for await (const { height } of gateway.followBlocks({ after: Math.max(0, start - 1) })) {
      const running = (order: Order): boolean => order.state === 'active' && height + 1 < order.expiresAt;
      const isDue = (order: Order): boolean => running(order) && unpaid(order, height + 1).length > 0 && height >= (again.get(order.mandateId) ?? 0);
      // What is in doubt holds up everybody, so it is asked for with each block.
      if (!settled || this.orders().some(isDue)) {
        settled = await this.collectDue().catch(goOn);
        for (const order of settled ? this.orders() : []) {
          // Who could not pay is tried ten times in a period, and at once when the next one begins.
          const next = order.createdAt + lastPeriod(order, height + 1) * order.periodBlocks - 1;
          again.set(order.mandateId, Math.min(next, height + Math.ceil(order.periodBlocks / 10)));
        }
      }
      // The chain says when a term is over. `list` then says the same.
      for (const order of this.orders()) if (order.state === 'active' && height >= order.expiresAt) await this.#look(order).catch(goOn);
      const watched = this.orders().filter((order) => customer === undefined || order.customer === customer);
      if (settled && watched.every((order) => order.state !== 'active' || lastPeriod(order, height + 1) >= until)) return;
    }
  }

  /** What is paid and what is owed, line by line. */
  async list(): Promise<string[]> {
    const { height } = await this.#net.gateway.getChainStatus();
    const lines: string[] = [];
    for (const order of this.orders()) {
      await this.#look(order);
      const open = unpaid(order, height + 1);
      const paid = order.paid.reduce((sum, { amount }) => sum + BigInt(amount), 0n);
      lines.push(`${order.customer}: paid ${paid}, owes ${BigInt(order.amount) * BigInt(open.length)}, mandate ${order.state} ${order.endedAt === undefined ? `until block ${order.expiresAt}` : `at block ${order.endedAt}`}`);
      const periods = [...order.paid.map((one) => ({ period: one.period, how: `paid in block ${one.height} by ${one.txId}` })), ...open.map((period) => ({ period, how: 'owed' }))];
      for (const { period, how } of periods.sort((one, other) => one.period - other.period)) lines.push(`  period ${period}: ${how}`);
      if (open.length > 0 && order.state !== 'active' && !order.inDoubt) lines.push('  the mandate has ended: ask the customer to pay what is owed in another way');
      else if (open.length > 0 && order.note !== undefined) lines.push(`  last try: ${order.note}`);
    }
    return lines;
  }
}

/** The name of a collection for `SafeSender`: always the same for one instalment, so that no run ever collects it a second time. */
const nameOf = ({ mandateId, givenUp }: Order, period: number): string => `collect ${mandateId} period ${period} try ${(givenUp[period] ?? 0) + 1}`;

/** Whether a gateway did not answer, or was too busy to. */
const isPassing = (error: unknown): boolean =>
  CerebralError.is(error) && (error.code === 'gateway_unreachable' || error.code === 'timeout' || (error.details?.httpStatus ?? 0) >= 429);
