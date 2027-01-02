/**
 * A savings pot in rounds. In each round every member pays the same amount to
 * the account of the organiser, who pays it all out to one member, in turn.
 *
 * The organiser holds the money and could keep it: the chain knows of no pot,
 * only of payments. What this file does is read those payments, which anybody
 * can do without the organiser, and say what they add up to.
 */

import { buildInstantPayment, checkReceivingAddress, type Address, type Gateway, type GatewayClient, type SafeSender } from '@cerebral/sdk';
import { pay } from '../shared/account.ts';
import { nameOf } from '../shared/cli.ts';

/** What the group agreed on. Each member keeps a copy. Amounts are in the smallest unit. */
export interface Terms {
  chainId: string;
  /** The organiser's account, which holds the pot. */
  pot: Address;
  /** What each member pays in each round. */
  contribution: string;
  /** Round n begins at startsAt + (n - 1) * roundBlocks. There are as many rounds as members. */
  startsAt: number;
  roundBlocks: number;
  /** In the order in which they are paid out. */
  members: Array<{ name: string; address: Address }>;
}

export interface Entry {
  txId: string;
  height: number;
}

export interface Round {
  number: number;
  /** Whose turn it is. */
  receiver: Terms['members'][number];
  begins: number;
  /** The first block after it. Who has not paid by then is late. */
  ends: number;
  /** Who has paid for it, by name. */
  paid: Map<string, Entry>;
  paidOut?: Entry;
}

/** The pot as the chain has it. */
export interface Pot {
  height: number;
  rounds: Round[];
  /** What the organiser's account holds, their own money included. */
  holds: bigint;
  /** What it must hold: all that members paid in, also what they paid too much, less all that was paid out or given back to them. */
  mustHold: bigint;
  /** What else went in or out of the account since the start. */
  other: Array<Entry & { what: string }>;
  /** Who may collect from the account now, by a mandate that the organiser signed at any time. */
  mandates: Gateway.Mandate[];
  /** Whether money kept coming while this was read, so that `holds` may be of a later block than the rest. */
  isMoving: boolean;
}

/** A transaction that was read, with the money that it moves. */
interface Known extends Entry {
  tx: Gateway.Transaction;
  move: Move | undefined;
}

/** Money that a transaction moves. */
interface Move {
  from: Address;
  to: Address;
  amount: string;
  /** By what, when it is no plain payment. */
  how: string;
}

const sumOf = ({ contribution, members }: Terms): bigint => BigInt(contribution) * BigInt(members.length);

/**
 * The terms from a file that somebody gave, each value held to its kind. A
 * number in place of a text would read the same to a person and count no payment.
 */
export function readTerms(text: string): Terms {
  const { chainId, pot, contribution, startsAt, roundBlocks, members } = (JSON.parse(text) ?? {}) as Partial<Record<keyof Terms, unknown>>;
  const need = (holds: boolean, what: string): void => {
    if (!holds) throw new Error(`These terms do not hold: ${what}.`);
  };
  const isAddress = (value: unknown): value is Address => typeof value === 'string' && checkReceivingAddress(value, 'an address in the terms') === value;
  const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
  need(typeof chainId === 'string' && /^[0-9a-f]{64}$/.test(chainId), 'chainId is 64 hexadecimal digits');
  need(isAddress(pot), 'pot is an address');
  need(typeof contribution === 'string' && /^[1-9]\d{0,14}$/.test(contribution), 'contribution is a whole number, as a text');
  need(isCount(startsAt) && isCount(roundBlocks), 'startsAt and roundBlocks are whole numbers from 1');
  need(Array.isArray(members) && members.length > 0 && members.every((one) => isAddress(one?.address) && one.address !== pot && nameOf(one.name)), 'each member has a name and an address, which is not that of the pot');
  const people = (members as Terms['members']).map(({ name, address }) => ({ name, address }));
  need(new Set(people.flatMap(({ name, address }) => [name, address])).size === 2 * people.length, 'no name and no address is there twice');
  return { chainId, pot, contribution, startsAt, roundBlocks, members: people } as Terms;
}

/** What was agreed, for the members to compare. Two copies of the terms that differ give other lines. */
export const agreement = ({ pot, contribution, members, roundBlocks, startsAt }: Terms): string[] => [
  `the pot is the account ${pot}`,
  `${contribution} from each member in each round, ${members.length} rounds of ${roundBlocks} blocks from block ${startsAt}`,
  ...members.map(({ name, address }, i) => `round ${i + 1} is for ${name}, ${address}`),
];

/**
 * Read the pot from the chain. This needs the terms and a gateway, and nothing
 * that the organiser says.
 *
 * A member's first payment of the agreed amount is for round 1, the second for
 * round 2, and so on. A payment that was made twice counts for the next round,
 * and in the last round for none.
 */
export async function readPot(gateway: GatewayClient, terms: Terms, say: (line: string) => void = () => undefined): Promise<Pot> {
  const known: Known[] = [];
  let head: string | undefined;
  let now: Pick<Pot, 'height' | 'mandates' | 'holds'> | undefined;
  for (let tries = 1; ; tries += 1) {
    const { height } = await gateway.getChainStatus();
    const newer = await newerThan(gateway, terms, known.at(-1)?.txId);
    // When nothing came since the balance was read, the payments and the balance are of one moment. Anybody can pay in
    // all the time, and that must keep no member from looking: so it is not tried for ever.
    const isMoving = newer.head !== head;
    if (now && (!isMoving || tries > MOST_TRIES)) return { ...addUp(terms, known), ...now, isMoving };
    head = newer.head;
    if (newer.entries.length > 50) say(`reading ${newer.entries.length} payments of the organiser's account, up to ten in a second`);
    for (const entry of newer.entries) {
      const tx = await gateway.getTransaction(entry.txId);
      known.push({ ...entry, tx, move: await moveOf(gateway, tx) });
    }
    const mandates: Gateway.Mandate[] = [];
    for await (const page of gateway.pages((cursor) => gateway.listMandates(terms.pot, { role: 'payer', ...(cursor === undefined ? {} : { cursor }) }))) {
      mandates.push(...page.mandates.filter(({ role }) => role === 'payer'));
    }
    now = { height, mandates, holds: BigInt((await gateway.getAccount(terms.pot)).balance) };
  }
}

/** How often the pot is read again because something came in meanwhile. What is read once is not read again. */
const MOST_TRIES = 10;

/** What the payments make, from the oldest to the newest. */
function addUp(terms: Terms, known: Known[]): Pick<Pot, 'rounds' | 'mustHold' | 'other'> {
  const { members, startsAt, roundBlocks, contribution, pot } = terms;
  const rounds: Round[] = members.map((receiver, i) => ({ number: i + 1, receiver, begins: startsAt + i * roundBlocks, ends: startsAt + (i + 1) * roundBlocks, paid: new Map() }));
  const other: Pot['other'] = [];
  const who = (address: Address): string => members.find((one) => one.address === address)?.name ?? address;
  /** What members paid that is for no round, by their address. */
  const tooMuch = new Map<Address, bigint>();
  let mustHold = 0n;
  for (const { txId, height, tx, move } of known) {
    const entry = { txId, height };
    if (move === undefined) {
      const lets = tx.kind === 'mandate_create' ? (tx.signer === pot ? `a mandate that lets ${who(tx.fields.payee)} collect` : `a mandate of ${who(tx.signer)}`) : undefined;
      other.push({ ...entry, what: lets ?? (tx.kind === 'unknown' ? 'a transaction of a new kind' : tx.kind) });
      continue;
    }
    const { from, to, how } = move;
    const amount = BigInt(move.amount);
    const member = members.find(({ address }) => address === (to === pot ? from : to));
    const extra = tooMuch.get(member?.address ?? '') ?? 0n;
    const turn = rounds.find(({ paidOut }) => paidOut === undefined);
    // A protected payment can still go back, and a mandate is no gift. A refund is as final as a payment.
    const isFinal = how === '' || how === REFUND;
    let note = how;
    if (to === pot && member && isFinal) {
      mustHold += amount;
      const unpaid = how === '' && move.amount === contribution ? rounds.find(({ paid }) => !paid.has(member.name)) : undefined;
      if (unpaid) {
        unpaid.paid.set(member.name, entry);
        continue;
      }
      tooMuch.set(member.address, extra + amount);
      note += ': for no round';
    } else if (from === pot && turn && to === turn.receiver.address && amount === sumOf(terms) && how === '') {
      turn.paidOut = entry;
      mustHold -= amount;
      continue;
    } else if (from === pot && member && amount <= extra && isFinal) {
      mustHold -= amount;
      tooMuch.set(member.address, extra - amount);
      note += ': given back';
    } else if (to === pot && member) {
      note += ': counts for nothing here';
    }
    other.push({ ...entry, what: `${amount} ${to === pot ? `in, from ${who(from)}` : `out, to ${who(to)}`}${note}` });
  }
  return { rounds, mustHold, other };
}

const REFUND = ', as a refund';

/** Who pays whom how much by a transaction, or undefined when it moves no money by itself. */
async function moveOf(gateway: GatewayClient, tx: Gateway.Transaction): Promise<Move | undefined> {
  if (tx.kind === 'instant_payment') return { from: tx.signer, to: tx.fields.to, amount: tx.fields.amount, how: '' };
  if (tx.kind === 'refund') return { from: tx.signer, to: tx.fields.to, amount: tx.fields.amount, how: REFUND };
  if (tx.kind === 'protected_payment') return { from: tx.signer, to: tx.fields.to, amount: tx.fields.amount, how: ', as a protected payment' };
  // What is collected names the mandate alone. The mandate tells who pays.
  if (tx.kind === 'mandate_collect') return { from: (await gateway.getMandate(tx.fields.mandateId)).payer, to: tx.signer, amount: tx.fields.amount, how: ', by a mandate' };
  return undefined;
}

/** The transactions of the pot's account after `last`, or since the start, the oldest first. `head` is the newest entry of any kind. */
async function newerThan(gateway: GatewayClient, { pot, startsAt }: Terms, last: string | undefined): Promise<{ head: string; entries: Entry[] }> {
  const entries: Entry[] = [];
  let head: string | undefined;
  for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(pot, { limit: 200, ...(cursor === undefined ? {} : { cursor }) }))) {
    head ??= JSON.stringify(items[0] ?? null);
    for (const item of items) {
      if (item.type !== 'tx') continue;
      if (item.height < startsAt || item.id === last) return { head, entries: entries.reverse() };
      entries.push({ txId: item.id, height: item.height });
    }
  }
  return { head: head ?? '', entries: entries.reverse() };
}

/** Who has not paid for a round. */
export const missingIn = ({ members }: Terms, { paid }: Round): string[] => members.map(({ name }) => name).filter((name) => !paid.has(name));

/** Pay a member's contribution for the oldest round that has begun and is not paid. */
export async function contribute(gateway: GatewayClient, terms: Terms, name: string, sender: SafeSender): Promise<string> {
  const member = terms.members.find((one) => one.name === name);
  if (member === undefined) throw new Error(`${name} is no member of this pot.`);
  const { height, rounds } = await readPot(gateway, terms);
  const round = rounds.find(({ paid }) => !paid.has(name));
  if (round === undefined) return `${name} has paid for every round`;
  if (height + 1 < round.begins) return `${name} has nothing to pay before block ${round.begins}`;
  // One name for one round, so that however often this is run, the round is paid once.
  const { height: at } = await pay(sender, `contribution for round ${round.number}`, (slot) => {
    if (slot.from !== member.address) throw new Error(`This is not the account of ${name} in the terms.`);
    return buildInstantPayment(terms.chainId, { ...slot, to: terms.pot, amount: terms.contribution });
  });
  return `${name} paid ${terms.contribution} for round ${round.number} in block ${at}`;
}

/** Pay the pot out to the member whose turn it is, once all have paid for the round. */
export async function payOut(gateway: GatewayClient, terms: Terms, sender: SafeSender): Promise<string> {
  const { rounds, holds } = await readPot(gateway, terms);
  const round = rounds.find(({ paidOut }) => paidOut === undefined);
  if (round === undefined) return 'every round is paid out';
  const missing = missingIn(terms, round);
  if (missing.length > 0) return `round ${round.number} is not paid out: it waits for ${missing.join(', ')}`;
  const needs = sumOf(terms) + BigInt((await gateway.getChainParams()).ledger.baseFee);
  if (holds < needs) return `round ${round.number} is not paid out: that takes ${needs} with the fee, and the organiser's account holds ${holds}`;
  const { height } = await pay(sender, `payout of round ${round.number}`, (slot) => {
    // Paid from another account it would not count, and the organiser would pay the round a second time.
    if (slot.from !== terms.pot) throw new Error('Only the organiser can pay out: the pot is in their account.');
    return buildInstantPayment(terms.chainId, { ...slot, to: round.receiver.address, amount: String(sumOf(terms)) });
  });
  return `round ${round.number}: ${sumOf(terms)} paid out to ${round.receiver.name} in block ${height}`;
}

/** What a member sees. */
export function describe(terms: Terms, { height, rounds, holds, mustHold, other, mandates, isMoving }: Pot): string[] {
  const lines: string[] = [];
  for (const round of rounds.filter(({ begins, paid }) => begins <= height + 1 || paid.size > 0)) {
    lines.push(`round ${round.number}, for ${round.receiver.name}: ${round.paidOut ? `paid out in block ${round.paidOut.height}` : 'not paid out'}`);
    for (const { name } of terms.members) {
      const entry = round.paid.get(name);
      const late = (entry?.height ?? height + 1) >= round.ends ? ', LATE' : '';
      lines.push(`  ${name}: ${entry ? `paid in block ${entry.height}` : 'not paid'}${late}`);
    }
  }
  for (const { what, height: at } of other) lines.push(`other money: ${what}, in block ${at}`);
  for (const { counterparty, capPerPeriod, periodBlocks, expiresAt } of mandates) {
    lines.push(`WARNING: ${terms.members.find(({ address }) => address === counterparty)?.name ?? counterparty} may collect up to ${capPerPeriod} from this account every ${periodBlocks} blocks, until block ${expiresAt}`);
  }
  if (isMoving) lines.push('Payments kept coming in while this was read, so the next line may be a few blocks behind.');
  const must = mustHold < 0n ? `0, since the organiser has advanced ${-mustHold}` : mustHold;
  lines.push(`the organiser's account holds ${holds} and must hold ${must}: ${holds >= mustHold ? 'enough' : `SHORT BY ${mustHold - holds}`}`);
  return lines;
}
