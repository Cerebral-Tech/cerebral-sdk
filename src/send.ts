/**
 * Sending without paying twice.
 *
 * An answer can get lost, and a refusal speaks only of the node that gives it.
 * A program that takes either for a failure signs the payment again at the next
 * nonce, and both go through. `SafeSender` does the steps of `x-send-safely` in
 * the gateway's contract instead. It rests on two properties of the network:
 * the id of a transaction is known before it is sent, and the chain takes one
 * transaction for each nonce of an account.
 *
 * These rules together make a second payment for one name impossible. Each has
 * its test in `send.test.ts`, by its number, and every change here must keep them:
 *
 * R1. A name has one live payment. It is looked up again where a nonce is taken and where the record is written.
 * R2. Bytes leave only while the record says that they do, read back from the store. Before that nothing sends them by
 *     itself, and once the record is gone or lost nothing sends them again.
 * R3. All copies of a payment are signed at one nonce, so that one of them at most can commit.
 * R4. A name is signed for at another nonce only when no earlier copy can commit: each was never sent, or was refused
 *     as no node ever takes it, or its nonce is proven used by something else, and that is proven again just before.
 * R5. A nonce is proven used by one node, which says so itself and then knows none of the ids signed at it. Any other
 *     answer, and none, proves nothing.
 * R6. Only a reason that no later block can change calls a copy refused: it follows from the bytes, the genesis file or
 *     the record of a name, which is permanent.
 * R7. A nonce that was used is not signed at again, also when its payment was forgotten.
 * R8. A record that does not read is an error and never an empty one.
 * R9. Once bytes may have left, a call ends with an outcome, and never with an error that reads like a failure. What
 *     errors are left, `name_in_use`, `store_unreadable`, `store_lost`, `history_not_read`, `lock_refused` and
 *     `aborted`, say that the payment may have been made. A call that the app ends does nothing for the payment after that.
 *
 * And two that keep one payment from passing for another:
 *
 * R10. One transaction belongs to one name. No id is stored under two, so no payment settles two orders.
 * R11. `committed` is said only of the payment that the name was made for. Any other is `replaced`.
 *
 * And two for a record that is lost:
 *
 * R12. A new record is begun only when the app asks for it, and only once the account has used every nonce at which
 *      anything of the lost one may have left. Until then a lost copy could commit beside what is paid again.
 * R13. Of a lost record nothing is believed. Once it is settled, every call is refused, after a restart and in every tab
 *      too, until the app says that it has looked for each order in the account's history.
 *
 * What they rest on: the store keeps what it has read back, one running app
 * uses it at a time, and the gateway is one node and does not lie.
 */

import { checkBeforeSigning } from './build.js';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type * as Gateway from './gateway.generated.js';
import { MAX_NONCES_AHEAD } from './gateway.generated.js';
import {
  aborted,
  checkContent,
  checkInterface,
  mayPass,
  pause,
  type CallOptions,
  type GatewayClient,
  type KnownReason,
} from './gateway.js';
import { checkChainId, parseAccount } from './intent.js';
import { measure } from './measure.js';
import {
  decodeSignedTx,
  decodeTransaction,
  encodeSignedTx,
  encodeTransaction,
  randomReference,
  transactionId,
  verifySignedTx,
  ZERO_REFERENCE,
  made,
  type SignedTx,
  type Transaction,
  type TxBody,
} from './tx.js';
import { DomainTag, type Address, type ChainId, type Hex, type SignPayload, type SignedPayload } from './types.js';
import { revisions, type Last, type Revisions } from './tabs.js';
import { verdictOf } from './verdicts.js';

/** What holds the account's key and signs with it. A `CerebralClient` is one, which asks the device's enclave. */
export interface TransactionSigner {
  sign(payload: SignPayload): Promise<SignedPayload>;
}

/**
 * Where a sender keeps what it signed. It must outlive the app, since a
 * payment in doubt is lost with it. `localStorage` is one, and so is React
 * Native's `AsyncStorage`.
 */
export interface SendStore {
  getItem(name: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(name: string, value: string): unknown;
}

/**
 * Makes the transaction of a payment for the account and the nonce it is given.
 * It may be called more than once, and must always make the same payment: the
 * same kind, receiver, amount, terms and reference. So give no reference, or draw
 * one before the first `send` and keep it with the order. A builder that draws a
 * new one each time makes another payment each time: `send` then refuses the name
 * as `name_in_use`, and what `replace` signs with it is told as `replaced`. After a
 * restart a kept one is taken for a name that the store holds, and refused as
 * `reference_not_made` for any other.
 *
 * What it throws, `send` throws, while nothing of the payment may have left. Once
 * something may have, `send` goes on with what is stored.
 *
 * Where it gives an instant payment or a refund no reference, the sender puts a
 * random one in. Two orders of one amount to one receiver would otherwise be
 * the same transaction. A payment that is signed again keeps its reference.
 */
export type TransactionBuilder = (slot: { from: Address; nonce: number }) => Transaction;

/** Options of a {@link SafeSender}. */
export interface SafeSenderOptions {
  gateway: GatewayClient;
  /** The network that is paid on. Take it from the network's operator, not from the gateway. */
  chainId: ChainId;
  /** The account that pays. */
  from: Address;
  signer: TransactionSigner;
  store: SendStore;
  /** How long one call goes on, from when the payment is signed and stored, before it leaves it unknown, in milliseconds. 60000 when not set. */
  waitMs?: number;
  /** The first pause between two looks at a payment, in milliseconds. 1000 when not set. It grows to five times that. */
  pollMs?: number;
  /** How long to wait before the ids are read a second time, when the first time says that none is on the chain. 12000 when not set, which outlasts a cache on the way. */
  settleMs?: number;
  /** How long the store has to show what another tab of the browser wrote, before it counts as lost, in milliseconds. 3000 when not set. */
  staleMs?: number;
  /**
   * Go on without the locks and the database of a browser that refuses them, as
   * it does on a page in a sandbox. The app then sees to it that one tab at a time uses the store.
   * Without this such a call fails with the reason `lock_refused`.
   */
  withoutLocks?: boolean;
}

/** Options of one call of a {@link SafeSender}. */
export interface SendOptions extends CallOptions {
  /** As in {@link SafeSenderOptions}, for this call. */
  waitMs?: number;
}

/** Options of {@link SafeSender.recover}. */
export interface RecoverOptions extends CallOptions {
  /**
   * Makes a payment that uses a nonce up, for each nonce at which a lost payment may still commit: a small one to
   * another account of your own. Never a payment that somebody is owed. Without it nothing is spent or written, and the
   * error `not_settled` says how many are needed (`details.unsettled`).
   */
  settle?: TransactionBuilder;
  /** How long to wait for blocks, in milliseconds. As in {@link SafeSenderOptions} when not set. How long a person takes to approve does not count. */
  waitMs?: number;
  /**
   * Declare that the store was put back from an old copy, such as a backup, so that later payments are missing from a
   * record that reads well. It is then recovered like a lost one. The text stands for this one time that it was put back,
   * for example `restored on 31 December, 14:05`: note it, pass the same one until you have called
   * {@link SafeSender.confirmHistoryRead}. Take a new one after every restore, also when a note still stands: one that
   * came back with the copy can make this settle nothing. For a record that is not old it costs some 16 payments and
   * nothing else.
   */
  restored?: string;
}

/** What {@link SafeSender.recover} gives once nothing of the lost record can commit any more. */
export interface RecoveredStore {
  /** Every lost payment was signed at a nonce below this one, and each of those is used. The account's history shows which were made. */
  settledBelow: number;
  /** The names that the lost record still told of. There may have been more, so look for every order and not for these alone. */
  lost: string[];
}

/** What every case of an outcome tells. */
export interface SentPayment {
  /** The app's name for the payment. */
  name: string;
  /** The nonce it was signed at. */
  nonce: number;
  /** The id of every copy that was signed for it at that nonce, a replacement last. */
  txIds: Hex[];
}

/** A block holds the payment. */
export interface CommittedPayment extends SentPayment {
  /** The copy that the block holds. After a replacement it may be the first. */
  txId: Hex;
  height: number;
}

/** A block holds another payment in place of this one, signed with `replace`. The payment itself can no longer be made. */
export interface ReplacedPayment extends SentPayment {
  /** The transaction that the block holds. */
  txId: Hex;
  height: number;
  /** What was paid instead. */
  paid: TxBody;
}

/** It is not known what becomes of the payment. It may commit now or later. */
export interface UnknownPayment extends SentPayment {
  /** Whether a node said last that it holds the payment for a block. */
  waits: boolean;
  /** What stands in the way: a reason of the gateway or of the SDK, or the code of an error. None while it only waits. `time_up` when the time of the call ran out before it had learned more, and `aborted` when the app ended it. */
  reason?: KnownReason | Gateway.OtherText;
}

/** No node of the network can ever take the payment as it was signed. A registration that lost its name to another account ends so, with `name_taken`: no fee was paid. */
export interface RefusedPayment extends SentPayment {
  reason: KnownReason | Gateway.OtherText;
  detail: string;
}

/** Each of these needs a function in {@link SendOutcome.match}. */
export interface OutcomeCases<T> {
  /** It is paid, as the name was first asked to pay it: the same kind, receiver, amount, reference and terms. */
  committed(payment: CommittedPayment): T;
  /** It may still be paid. Show it as pending, with the `reason` if there is one, and call `resume`. Never pay it in another way. The way out of one that does not go through is `replace`. */
  unknown(payment: UnknownPayment): T;
  /** It is not paid and never will be as it is. To pay another in its place, `forget` the name and `send` the corrected payment. */
  refused(payment: RefusedPayment): T;
  /** It is not paid: another transaction used its nonce. Call `send` again with the same name to sign it at a new one. */
  cannotCommit(payment: SentPayment): T;
  /**
   * What `replace` signed was paid in its place. The receiver of that has what `paid` says and no more. Compare its
   * receiver, amount and reference with the order, and pay at most what is still owed, under a new name.
   */
  replaced(payment: ReplacedPayment): T;
}

type Case =
  | ({ outcome: 'committed' } & CommittedPayment)
  | ({ outcome: 'unknown' } & UnknownPayment)
  | ({ outcome: 'refused' } & RefusedPayment)
  | ({ outcome: 'cannotCommit' } & SentPayment)
  | ({ outcome: 'replaced' } & ReplacedPayment);

const CASES = ['committed', 'unknown', 'refused', 'cannotCommit', 'replaced'] as const;

/**
 * What became of a payment. It opens only through {@link match}, which takes a
 * function for each case, so no program can pass over the one that is unknown.
 */
export class SendOutcome {
  readonly #case: Case;

  /** Internal: the package exports the type alone. */
  constructor(found: Case) {
    this.#case = found;
  }

  /**
   * Call the function of the case it is, and give back what that gives.
   *
   * @throws {TypeError} when any of the five functions is missing, whichever case it is.
   */
  match<T>(cases: OutcomeCases<T>): T {
    for (const name of CASES) {
      if (typeof cases?.[name] !== 'function') {
        throw new TypeError(`match needs a function for '${name}': every payment can end in each of ${CASES.join(', ')}.`);
      }
    }
    const { outcome, ...payment } = this.#case;
    return (cases[outcome] as (payment: SentPayment) => T)(payment);
  }

  /** The case and what it holds, for a log. An amount is a decimal string here. */
  toJSON(): object {
    return JSON.parse(JSON.stringify(this.#case, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))) as object;
  }
}

/** One signed copy. */
interface Copy {
  id: Hex;
  raw: Hex;
  /** Whether it may have left the device. It is stored so before it leaves. */
  sent: boolean;
  /** Why no node can ever take it. */
  refused?: { reason: string; detail: string };
}

/** What the store holds of a payment at one nonce. */
interface Kept {
  name: string;
  nonce: number;
  /** What the name was made to pay: the bytes of that transaction at nonce 0, in hex. */
  asked: Hex;
  copies: Copy[];
  /** Set once the nonce is used: a block holds one of the copies, or holds something else. */
  over?: { committed: { id: Hex; height: number } } | 'cannotCommit';
}

/** How far the recovery of a lost record has come. */
interface Recovery {
  /** All nonces below this one are to be used. */
  below: number;
  /** Whether that is certain. A node that was behind can have made it too low. */
  sure: boolean;
  /** Whether they are used, and only the history is left to read. */
  done: boolean;
  /** The names that the lost record told of. */
  lost: { name: string }[];
  /** What the app calls the time that the store was put back, when it declared that. The same word goes on with this recovery. */
  restored?: string;
}

/** The record of an account on a chain. */
interface Ledger {
  v: 1;
  chainId: ChainId;
  from: Address;
  /** One more with each write, by which a tab tells a record that is not the last. */
  rev: number;
  /** No nonce below this one is signed at again: each was used by a payment that the app has made the sender forget. */
  floor: number;
  payments: Kept[];
  /** Set from when a lost record is recovered until the app has read the history. */
  recovering?: Recovery;
}

/** Where a payment stands. `signed`: no copy has left, or each that did is refused for good. `open`: a node may hold a copy. */
type State = 'signed' | 'open' | 'refused' | 'committed' | 'cannotCommit';

function stateOf({ over, copies }: Kept): State {
  if (typeof over === 'object') {
    return 'committed';
  }
  if (over === undefined && copies.some(({ sent, refused }) => sent && refused === undefined)) {
    return 'open';
  }
  // A replacement that never left does not keep a refused payment alive.
  return copies.some(({ refused }) => refused !== undefined) && copies.every(({ sent, refused }) => refused !== undefined || !sent) ? 'refused' : (over ?? 'signed');
}

/** What the lookup of every id at a nonce gives. */
type Look = { found: { id: Hex; height: number } } | 'none' | { doubt: string };
const isFound = (look: Look): look is { found: { id: Hex; height: number } } => typeof look === 'object' && 'found' in look;

/** One call. */
interface Run {
  /** Fires when the app ends the call, or when its time is up. */
  signal: AbortSignal;
  /** Start the time of the call, once the payment is stored: how long a person takes to approve it does not count. */
  startClock: () => void;
  /** Stop it while a person is asked. */
  stopClock: () => void;
  /** Why the call ends, in the word for the app. */
  why: () => 'aborted' | 'time_up';
  /** The payment as it is known to the call, once it may have left. */
  out?: Kept;
}

/** How long a call that is over has to end by itself, before it is answered for what does not. */
const GRACE_MS = 250;

/** How often a store is read again that does not show yet what another tab wrote. */
const STALE_LOOK_MS = 2;

const POLL_GROWTH = 1.5;

/**
 * What waits for what, by the name of the record and what is done to it. One
 * map for the whole app, also when it loads both builds of the package, since
 * two senders may reach one store through two objects.
 */
const QUEUES: Map<string, Promise<unknown>> = ((globalThis as Record<symbol, unknown>)[Symbol.for('@cerebral/sdk sends')] ??= new Map()) as never;

/**
 * Pays from one account through a gateway, and never twice.
 *
 * @example
 * ```typescript
 * const sender = new SafeSender({ gateway, chainId, from, signer: cerebral, store: AsyncStorage });
 * const outcome = await sender.send('order-42', (slot) => buildInstantPayment(chainId, { ...slot, to, amount: '1000000' }));
 * outcome.match({
 *   committed: ({ height }) => showPaid(height),
 *   unknown: () => showPending(), // and call sender.resume('order-42') later
 *   refused: ({ reason }) => showRefused(reason),
 *   cannotCommit: () => askToPayAgain(),
 *   replaced: ({ paid }) => showReplaced(paid),
 * });
 * ```
 */
export class SafeSender {
  private readonly gateway: GatewayClient;
  private readonly chainId: ChainId;
  private readonly from: Address;
  private readonly signer: TransactionSigner;
  private readonly store: SendStore;
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly settleMs: number;
  private readonly staleMs: number;
  private readonly withoutLocks: boolean;
  private readonly record: string;

  /** @throws {CerebralError} `invalid_argument` when an option is none of its kind or the gateway is of another network. */
  constructor(options: SafeSenderOptions) {
    this.gateway = options.gateway;
    this.chainId = checkChainId(options.chainId, 'chainId');
    this.from = parseAccount(options.from, 'from');
    this.signer = options.signer;
    this.store = options.store;
    if (typeof this.signer?.sign !== 'function') {
      throw CerebralError.invalidArgument('signer must have a sign method, as a CerebralClient has.');
    }
    if (typeof this.store?.getItem !== 'function' || typeof this.store.setItem !== 'function') {
      throw CerebralError.invalidArgument('store must have getItem and setItem, as localStorage and AsyncStorage have.');
    }
    if (this.gateway.chainId !== undefined && this.gateway.chainId !== this.chainId) {
      throw CerebralError.invalidArgument('gateway is a client of another network than chainId names.');
    }
    this.waitMs = checkTime(options.waitMs ?? 60_000, 'waitMs');
    this.pollMs = checkTime(options.pollMs ?? 1_000, 'pollMs');
    this.settleMs = checkTime(options.settleMs ?? 12_000, 'settleMs');
    this.staleMs = checkTime(options.staleMs ?? 3_000, 'staleMs');
    this.withoutLocks = options.withoutLocks === true;
    this.record = `cerebral-sends:${this.chainId}:${this.from}`;
  }

  /**
   * Pay, or go on with a payment of that name, until a block holds it or the time is up.
   *
   * Call it again with the same name as often as you like: it signs once, and
   * at a new nonce only when none of the copies before can commit any more. A
   * name stands for one payment. Take an order number, not a random one that a
   * restart forgets.
   *
   * @param name  The app's own name for the payment. It stays in the store and is never sent.
   * @param build Makes the transaction, for example with `buildInstantPayment`.
   * @throws {CerebralError} only while nothing new has been sent: for a wrong value, a signer that refuses, a store
   *   that fails (`not_stored`, `store_unreadable`), a gateway that does not answer, or a name that stands for another
   *   payment (`name_in_use`).
   */
  async send(name: string, build: TransactionBuilder, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, (run) => this.pay(name, build, run));
  }

  /**
   * Go on with a payment that was sent, without signing anything, for example after a restart.
   *
   * @throws {CerebralError} `invalid_argument` with the reason `unknown_name` when the store holds no such payment, and
   *   `not_sent` for one that was signed and never sent, which only `send` sends.
   */
  async resume(name: string, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, async (run) => this.goOn(await this.known(name), run));
  }

  /**
   * Sign another transaction in place of a payment that may still commit, at
   * the same nonce, so that only one of the two can. This is the way out of a
   * payment that stays unknown and does not go through: replace it by one that
   * can, and wait until either is in a block. It may still be the first: read
   * `txId` of the outcome. While a node holds the first it refuses the second
   * as `duplicate_slot`, and drops the first after some minutes.
   *
   * When what is signed here goes through, the outcome of the name is `replaced` from then on.
   *
   * @throws {CerebralError} `invalid_argument` with the reason `nothing_to_replace` for a payment that was refused, that
   *   cannot commit or that was never sent. Nothing of it is out then, and the message names the way on. For one that may
   *   be out it answers `unknown` with the reason instead, also when the store fails or a person does not approve (`not_signed`).
   */
  async replace(name: string, build: TransactionBuilder, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, async (run) => {
      let kept = await this.known(name);
      const state = stateOf(kept);
      if (state === 'committed') {
        return outcomeOf(kept);
      }
      if (state !== 'open') {
        const before = state === 'refused' ? undefined : await this.lookBack(name, run);
        if (before !== undefined) {
          return before;
        }
        throw misuse('nothing_to_replace', `Nothing of it can commit, so there is nothing to replace: the payment ${WAY_ON[state]}`);
      }
      run.out = kept;
      const { asked, nonce } = kept;
      let approving = false;
      try {
        const done = await this.take(kept, await this.look(kept, run));
        if (done !== undefined) {
          return done;
        }
        const added = await this.exclusive('signing', async () => {
          await this.checkChain(run);
          const tx = this.make(build, nonce, asked);
          checkOwnId(await this.load(), name, transactionId(tx)); // before a person is asked, and again where it is stored
          approving = true;
          const copy = await this.sign(tx, run);
          approving = false;
          const changed = await this.change(kept, (payment, ledger) => {
            if (payment.over === undefined && !payment.copies.some(({ id }) => id === copy.id)) {
              checkOwnId(ledger, name, copy.id);
              payment.copies.push(copy);
            }
          });
          return { changed, id: copy.id };
        }, run.signal);
        kept = added.changed;
        return kept.over === undefined ? await this.dispatch(kept, await this.note(kept, added.id, run), run, false) : outcomeOf(kept);
      } catch (error) {
        return unknownOf(kept, { reason: approving && !CerebralError.is(error) ? 'not_signed' : codeOf(error) });
      }
    });
  }

  /**
   * The names of the payments that were sent and may still commit. Call
   * {@link resume} with each when the app starts. One that was signed and never
   * sent is not among them: call {@link send} again for an order that has no outcome.
   */
  async unfinished(): Promise<string[]> {
    return (await this.load()).payments.filter((payment) => stateOf(payment) === 'open').map(({ name }) => name);
  }

  /**
   * Remove a payment that is over, or was never sent, from the store. `send`
   * then takes its name for a new payment, such as a corrected one after a
   * refusal. For one that cannot commit that is proven again first.
   *
   * @throws {CerebralError} `invalid_argument` with the reason `not_over` for one that was made or may still commit after all: resume it.
   */
  async forget(name: string, options: CallOptions = {}): Promise<void> {
    await this.within(name, options.signal, 0, async (run) => {
      const kept = latestIn(await this.load(), name);
      const notOver = (): CerebralError => misuse('not_over', 'The payment may still commit, or was made after all. Resume it until it is over, or it could be made a second time.');
      if (kept !== undefined && stateOf(kept) === 'open') {
        throw notOver();
      }
      if (kept !== undefined && stateOf(kept) !== 'committed' && (await this.lookBack(name, run)) !== undefined) {
        throw notOver();
      }
      await this.update((ledger) => {
        const its = ledger.payments.filter((payment) => payment.name === name);
        const used = its.filter(({ over }) => over !== undefined).map(({ nonce }) => nonce + 1);
        ledger.floor = Math.max(ledger.floor, ...used);
        ledger.payments = ledger.payments.filter((payment) => payment.name !== name);
      });
    });
  }

  /**
   * Begin a new record in place of one that is lost or damaged (`store_lost`,
   * `store_unreadable`), once nothing of the lost one can commit any more. The
   * app calls it on purpose. Nothing else ever begins a new one.
   *
   * What was lost cannot be asked about by name, and a lost copy that waits in
   * a node may still commit. It can do so only while its nonce is unused. So
   * this uses up every nonce at which one may have left, with payments of
   * `settle`, one after the other: at each nonce either the lost payment commits
   * or that one. Nonces that are used already need nothing.
   *
   * After it the account's history says of each order whether it was paid, for
   * good. Every other call fails with `history_not_read` until you have looked
   * for each order there and said so with {@link confirmHistoryRead}. Until then
   * this can be called again, for example after a restart: it gives the same
   * answer and spends nothing.
   *
   * A record that was put back from an old copy reads well, and nothing in it tells. Only the app can, with `restored`.
   *
   * @throws {CerebralError} with the reason `nothing_lost` for a record that reads and is the last that the sender knows
   *   of, which is left as it is, `recovery_begun` when `restored` meets a recovery that began without that text,
   *   or `not_settled` while a nonce is open. Call it again then: it goes on to the same nonce. Until it has ended, every other call fails with `store_lost`.
   */
  async recover(options: RecoverOptions = {}): Promise<RecoveredStore> {
    const waitMs = checkTime(options.waitMs ?? this.waitMs, 'waitMs');
    const { signal, settle, restored } = options;
    if (restored !== undefined && (typeof restored !== 'string' || restored === '')) {
      throw CerebralError.invalidArgument('restored must be a text of your own that stands for this one time that the store was put back.');
    }
    const at = { nonce: undefined as number | undefined, below: 0, sent: false, reason: '' };
    const work = async (run: Run): Promise<RecoveredStore> => {
      const last = await this.last();
      const old = await this.whatIsLeft(restored !== undefined);
      if (restored !== undefined && old.recovering !== undefined && old.recovering.restored !== restored) {
        throw misuse(
          'recovery_begun',
          'The record holds a recovery that has begun, and this call changed nothing. It may be as old as the record. Call recover without restored to end it, then confirmHistoryRead. Then send nothing, and call recover with restored again.',
        );
      }
      const word = restored ?? old.recovering?.restored;
      if (old.recovering?.done) {
        return { settledBelow: old.recovering.below, lost: old.names };
      }
      let rev = Math.max(old.rev, last.rev);
      at.below = Math.max(old.below, last.below ?? 0);
      // The browser's database knows how far the lost ones went. Where it does not, or may have been put back with the
      // record, a node says how far they can have gone.
      let sure = old.recovering?.sure ?? (last.below !== undefined && restored === undefined);
      let { damaged } = old;
      let begun = old.recovering;
      const write = (done: boolean): Promise<void> =>
        this.exclusive('record', async () => {
          rev += 1;
          begun = { below: at.below, sure, done, lost: old.names.map((name) => ({ name })), ...(word !== undefined && { restored: word }) };
          await this.write({ v: 1, chainId: this.chainId, from: this.from, rev, floor: at.below, payments: [], recovering: begun });
          if (damaged !== undefined) {
            // Kept for whoever looks into it. A store that has no room for it is no reason to stop.
            try {
              await this.store.setItem(`${this.record}:lost:${rev}`, damaged);
            } catch {
              // Nothing goes by it.
            }
            damaged = undefined;
          }
        });
      let signed: { nonce: number; copy: Copy } | undefined;
      for (run.startClock(); ; ) {
        try {
          await this.checkChain(run);
          const { nonce } = await this.gateway.getAccount(this.from, { signal: run.signal });
          at.nonce = nonce;
          if (!sure && signed !== undefined && signed.nonce < nonce) {
            // One of its own in a block shows that the chain was no further than there when this began.
            sure = isFound(await this.look({ name: '', nonce: signed.nonce, asked: '', copies: [signed.copy] }, run));
          }
          if (!sure) {
            at.below = Math.max(at.below, nonce + MAX_NONCES_AHEAD + 1);
          }
          if (nonce >= at.below) {
            await write(true);
            return { settledBelow: at.below, lost: old.names };
          }
          if (settle === undefined) {
            throw notSettled(at, 'Pass settle, which makes a small payment to another account of your own for each of them.');
          }
          if (begun?.below !== at.below || begun.sure !== sure) {
            // Stored before anything is spent. A call that is broken off goes on from it, and no other call pays meanwhile.
            await write(false);
          }
          if (signed?.nonce !== nonce) {
            run.stopClock();
            signed = { nonce, copy: await this.sign(this.make(settle, nonce), run) };
            run.startClock();
          }
          // It needs no record. However many are signed at one nonce, one at most commits, and none of them is owed to anybody.
          at.sent = true;
          const said = await this.submit(signed.copy.raw, run);
          at.reason = run.signal.aborted ? at.reason : said === 'waits' ? '' : said.reason;
        } catch (error) {
          if (run.signal.aborted || !mayPass(error)) {
            throw error;
          }
          at.reason = codeOf(error);
        }
        await pause(this.pollMs, run.signal);
      }
    };
    // Nothing new is signed meanwhile. What a call that runs has signed already is at a nonce that is used up here.
    return this.within('', signal, waitMs, (run) => this.exclusive('signing', () => work(run), run.signal)).catch((error: unknown) => {
      if (!CerebralError.is(error) || error.code !== CerebralErrorCode.Aborted) {
        throw error;
      }
      if (!signal?.aborted) {
        throw notSettled(at, `The time ran out${at.reason === '' ? '' : `, last with ${at.reason}`}.`);
      }
      throw new CerebralError(
        CerebralErrorCode.Aborted,
        `The recovery was ended by its signal. ${at.sent ? 'Payments of settle may have left and may still commit.' : 'It has sent nothing.'} A lost payment may still commit too: pay nothing again before recover has ended.`,
      );
    });
  }

  /**
   * Declare that you have looked for every order in the account's history since
   * the record was lost, and noted in your own records which are paid. It ends
   * the recovery: from then on `send` takes any name as a new one, and pays it.
   *
   * @param settledBelow What {@link recover} gave, so that this ends that recovery and no later one.
   * @throws {CerebralError} with the reason `other_recovery` for another one, or `store_lost` for one that has not ended.
   */
  async confirmHistoryRead(settledBelow: number): Promise<void> {
    await this.exclusive('record', async () => {
      const { recovering, ...ledger } = await this.load(true);
      if (recovering === undefined ? !(ledger.floor >= settledBelow) : recovering.below !== settledBelow) {
        throw misuse('other_recovery', 'The store holds no recovery that ended at this nonce. Call recover, and look for every order in the history after it.');
      }
      if (recovering !== undefined) {
        await this.write({ ...ledger, rev: ledger.rev + 1 });
      }
    });
  }

  /** What a lost record still tells. A record that reads and is the last is not lost, unless the app says that it is old. */
  private async whatIsLeft(isOld: boolean): Promise<{ rev: number; below: number; names: string[]; damaged?: string; recovering?: Recovery }> {
    const text = (await this.store.getItem(this.record)) ?? undefined;
    let reason: string | undefined;
    try {
      await this.load();
    } catch (error) {
      reason = codeOf(error);
      if (!['store_lost', 'store_unreadable', 'history_not_read'].includes(reason)) {
        throw error;
      }
    }
    if (reason === undefined && text !== undefined && !isOld) {
      throw misuse(
        'nothing_lost',
        'The record in the store reads and is the last one that the sender knows of. It was left as it is. That is no proof that nothing was lost: if the store was put back from a backup or another old copy, call recover with restored before you send anything.',
      );
    }
    if (text === undefined) {
      return { rev: 0, below: 0, names: [] };
    }
    // The names are read from the text, so that one that was cut off tells of them too. Quotes within a name are escaped in it.
    const names = [...text.matchAll(/"name":("(?:[^"\\]|\\.)*")/g)].flatMap(([, quoted]) => {
      try {
        return [JSON.parse(quoted as string) as string];
      } catch {
        return [];
      }
    });
    const left: Awaited<ReturnType<SafeSender['whatIsLeft']>> = { rev: 0, below: 0, names: [...new Set(names)] };
    if (reason === 'store_unreadable') {
      left.damaged = text;
    } else {
      const { rev, recovering } = await this.read();
      // One that is not the last says nothing of how far a later recovery came.
      if (recovering !== undefined && rev >= (await this.last()).rev) {
        left.recovering = recovering;
        left.below = recovering.below;
      }
    }
    try {
      const old = JSON.parse(text) as Partial<Ledger>;
      left.rev = isCount(old.rev) ? old.rev : 0;
      for (const payment of Array.isArray(old.payments) ? old.payments : []) {
        try {
          this.checkKept(payment);
          left.below = Math.max(left.below, leftBelow({ ...old, floor: 0, payments: [payment] } as Ledger));
        } catch {
          // Its nonce may be damaged, so it does not count.
        }
      }
    } catch {
      // Nothing more of it reads.
    }
    return left;
  }

  /** Run a call that ends with an outcome, and count it. */
  private async run(name: string, options: SendOptions, work: (run: Run) => Promise<SendOutcome>): Promise<SendOutcome> {
    if (typeof name !== 'string' || name === '') {
      throw CerebralError.invalidArgument('name must be a text that stands for this payment alone.');
    }
    const ended = (kept: Kept, reason: string): SendOutcome => unknownOf(kept, { reason });
    const waitMs = checkTime(options.waitMs ?? this.waitMs, 'waitMs');
    const outcome = await this.within(name, options.signal, waitMs, work, ended).catch(async (error: unknown) => {
      if (!CerebralError.is(error) || error.code !== CerebralErrorCode.Aborted) {
        throw error;
      }
      // It gave up before it had looked. To look needs no turn, and tells whether the payment may be out.
      const kept = await Promise.race([this.load().then((ledger) => latestIn(ledger, name)), pause(GRACE_MS).then(() => undefined)]);
      if (kept === undefined || stateOf(kept) !== 'open') {
        throw error;
      }
      return ended(kept, 'aborted'); // only the app ends a call that has not looked yet
    });
    measure('send', (outcome.toJSON() as Case).outcome);
    return outcome;
  }

  /**
   * Run a call: one at a time for each name, and for no longer than its time.
   *
   * A call that the app ends gets an answer even when the store or anything
   * else never gives one: `ended` when the payment may be out by then, and an
   * error when not. What still runs holds its place, since a write that comes
   * late must not fall on a newer record, and it sends nothing any more.
   */
  private async within<T>(name: string, signal: AbortSignal | undefined, waitMs: number, work: (run: Run) => Promise<T>, ended?: (kept: Kept, why: string) => T): Promise<T> {
    const controller = new AbortController();
    const end = (): void => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopClock = (): void => clearTimeout(timer);
    const run: Run = {
      signal: controller.signal,
      startClock: () => {
        stopClock();
        timer = setTimeout(end, waitMs);
      },
      stopClock,
      why: () => (signal?.aborted ? 'aborted' : 'time_up'),
    };
    if (signal?.aborted) {
      end();
    }
    signal?.addEventListener('abort', end, { once: true });
    const working = this.exclusive(`name:${name}`, () => work(run), controller.signal).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<T>((done, fail) => {
      const answer = (): void => {
        grace = setTimeout(() => (run.out === undefined || ended === undefined ? fail(endedEarly()) : done(ended(run.out, run.why()))), GRACE_MS);
      };
      if (controller.signal.aborted) {
        answer();
      }
      controller.signal.addEventListener('abort', answer, { once: true });
    });
    try {
      return await Promise.race([working, late]);
    } finally {
      clearTimeout(grace);
    }
  }

  /** What {@link send} does, by what the store holds of the name. */
  private async pay(name: string, build: TransactionBuilder, run: Run): Promise<SendOutcome> {
    const ledger = await this.load();
    const kept = latestIn(ledger, name);
    if (kept === undefined) {
      return this.signNew(name, (nonce) => this.make(build, nonce), undefined, run);
    }
    const state = stateOf(kept);
    run.out = state === 'open' ? kept : undefined;
    this.checkSame(kept, build);
    if (state !== 'signed' && state !== 'cannotCommit') {
      return this.goOn(kept, run);
    }
    if (state === 'signed' && !isHeld(ledger, kept)) {
      return this.dispatch(kept, await this.note(kept, (kept.copies[0] as Copy).id, run), run, false);
    }
    // The same payment again, its reference included, at a nonce that is free.
    const again = (nonce: number): Transaction => ({ ...decodeTransaction(hexToBytes(kept.asked)), nonce: BigInt(nonce) });
    return (await this.lookBack(name, run)) ?? this.signNew(name, again, kept.asked, run);
  }

  /** Go on with a payment by what the store says of it. */
  private async goOn(kept: Kept, run: Run): Promise<SendOutcome> {
    const state = stateOf(kept);
    if (state === 'committed' || state === 'refused') {
      return outcomeOf(kept);
    }
    if (state === 'open') {
      run.out = kept;
      return this.settle(kept, run, false);
    }
    const done = await this.take(kept, await this.look(kept, run));
    if (done === undefined && state === 'signed') {
      throw misuse('not_sent', 'The payment was signed and never sent. Call send with its name to send it, or forget to drop it.');
    }
    return done ?? outcomeOf(kept);
  }

  /**
   * Sign a payment at a nonce that is free, store it and send it. An earlier
   * one of the name that was signed and never sent gives way to it.
   *
   * @param make  The transaction at a nonce.
   * @param asked What the name was made to pay, when it has been before.
   */
  private async signNew(name: string, make: (nonce: number) => Transaction, asked: Hex | undefined, run: Run): Promise<SendOutcome> {
    const made = await this.exclusive('signing', async () => {
      if (isLive(await this.load(), name, asked)) {
        return undefined; // it was added since the call began
      }
      await this.checkChain(run);
      const { nonce: next } = await this.gateway.getAccount(this.from, { signal: run.signal });
      for (;;) {
        const ledger = await this.load();
        let nonce = freeNonce(ledger, next);
        let tx = make(nonce);
        // A kind that takes no reference may be the very transaction of another name. The next nonce sets them apart.
        while (isOthers(ledger, name, transactionId(tx))) {
          nonce = freeNonce(ledger, nonce + 1);
          tx = make(nonce);
        }
        const copy = await this.sign(tx, run);
        const kept: Kept = { name, nonce, asked: asked ?? contentOf(tx), copies: [copy] };
        const stored = await this.keep(kept, asked);
        if (stored === 'live') {
          return undefined;
        }
        if (stored === 'added') {
          // It holds its nonce once it is noted as sent, so that is done before the next payment takes one.
          return { kept, noted: await this.note(kept, copy.id, run) };
        }
      }
    }, run.signal);
    if (made !== undefined) {
      return this.dispatch(made.kept, made.noted, run, true);
    }
    const now = await this.known(name);
    return stateOf(now) === 'signed' ? this.dispatch(now, await this.note(now, (now.copies.at(-1) as Copy).id, run), run, false) : this.goOn(now, run);
  }

  /** Note in the store that a copy leaves: the payment as it then stands, or why the store did not take the note. */
  private async note(kept: Kept, id: Hex, run: Run): Promise<Kept | { failed: string }> {
    if (!kept.copies.every(isSound)) {
      throw this.unreadable(new Error('the signature of a copy does not verify'));
    }
    if (run.signal.aborted) {
      throw aborted(); // it stays signed, and nothing sends it by itself
    }
    run.out = kept; // from here on the store may say that it left
    try {
      return await this.change(kept, (payment) => {
        const copy = payment.copies.find((one) => one.id === id) as Copy;
        copy.sent = true;
        // The one that is wanted now is the one that goes on being sent.
        payment.copies = [...payment.copies.filter((one) => one !== copy), copy];
      });
    } catch (error) {
      return { failed: codeOf(error) };
    }
  }

  /** Send what was noted, and nothing else. */
  private async dispatch(kept: Kept, noted: Kept | { failed: string }, run: Run, isNew: boolean): Promise<SendOutcome> {
    // The store may hold a note that it did not confirm, and then the next `resume` sends it. So this is not certain either.
    return 'failed' in noted ? unknownOf(kept, { reason: noted.failed }) : this.settle(noted, run, isNew);
  }

  /**
   * Send the last copy that a node could take and look for every copy, over and over, until the payment is over, the
   * time is up, or a node refuses it twice for what will not pass by itself.
   *
   * @param isNew Whether nothing of it was ever sent, so that there is nothing to look for yet.
   */
  private async settle(kept: Kept, run: Run, isNew: boolean): Promise<SendOutcome> {
    let waits = false;
    let reason: string | undefined;
    /** What the last whole round learned. One that was cut short learned nothing. */
    let learned: { waits: boolean; reason?: string } | undefined;
    const learn = (): void => void (learned = { waits, ...(reason === undefined ? {} : { reason }) });
    let before: string | undefined;
    run.startClock();
    try {
      if (!kept.copies.every(isSound)) {
        // Damaged bytes are never sent. What became of the good ones can still be asked.
        return (await this.take(kept, await this.look(kept, run))) ?? unknownOf(kept, { reason: 'store_unreadable' });
      }
      for (let wait = this.pollMs, first = isNew; !run.signal.aborted; wait = Math.min(wait * POLL_GROWTH, this.pollMs * 5), first = false) {
        reason = undefined;
        if (!first && !waits) {
          // In doubt the chain comes first. At an address that serves another one nothing is learned of this payment.
          const strange = await this.isElsewhere(run);
          if (strange !== undefined) {
            reason = strange;
            waits = false;
            learn();
            break;
          }
        }
        if (!first) {
          const look = await this.look(kept, run);
          const done = await this.take(kept, look);
          if (done !== undefined) {
            return done;
          }
          reason = doubtOf(look);
        }
        const copy = kept.copies.filter(({ sent, refused }) => sent && refused === undefined).at(-1) as Copy;
        const gone = await this.load().then((ledger) => (stillSends(ledger, kept, copy.id) ? undefined : 'store_lost'), codeOf);
        if (gone !== undefined) {
          // A recovery may have begun, after which the app pays the order again. So this only looks from now on.
          reason = gone;
          waits = false;
          learn();
          await pause(wait, run.signal);
          continue;
        }
        const said = await this.submit(copy.raw, run);
        waits = said === 'waits';
        if (said !== 'waits') {
          reason = said.reason;
          if (said.refused && verdictOf(said.reason) === 'final') {
            kept = await this.markRefused(kept, copy.id, { reason: said.reason, detail: said.detail });
            if (stateOf(kept) !== 'open') {
              return outcomeOf(kept);
            }
          } else if (said.refused && said.reason === 'nonce_too_low') {
            const proof = await this.prove(kept, run, 2);
            const done = await this.take(kept, proof);
            if (done !== undefined) {
              return done;
            }
            if (proof === 'none') {
              await this.change(kept, (payment) => void (payment.over = 'cannotCommit')).catch(() => undefined);
              return outcomeOf({ ...kept, over: 'cannotCommit' });
            }
            reason = doubtOf(proof);
          } else if (said.refused && (said.reason === 'wrong_chain' || (verdictOf(said.reason) === 'state' && said.reason === before))) {
            learn();
            break; // the app has to act, and need not wait to hear why
          }
          before = said.refused ? said.reason : undefined;
        }
        if (!run.signal.aborted) {
          learn();
        }
        await pause(wait, run.signal);
      }
    } catch (error) {
      // The time is up. Bytes may have left, so this is no failure of the payment.
      if (!run.signal.aborted) {
        reason = codeOf(error);
        learn();
      }
    }
    return unknownOf(kept, learned ?? { reason: run.why() });
  }

  /** The outcome when a lookup found what used the nonce. It is true whether or not the store takes it: if not, the next call finds it again. */
  private async take(kept: Kept, look: Look): Promise<SendOutcome | undefined> {
    if (!isFound(look)) {
      return undefined;
    }
    const over = { committed: look.found };
    const its = kept.copies.find(({ id }) => id === look.found.id) as Copy;
    await this.change(kept, (payment) => {
      payment.over = over;
      if (!payment.copies.some(({ id }) => id === its.id)) {
        payment.copies.push(its); // a program that did not wait its turn has written over it
      }
    }).catch(() => undefined);
    return outcomeOf({ ...kept, over });
  }

  /**
   * Whether anything of ours used a nonce, by one node: that node must say
   * first that the nonce is used, and then that it knows none of the ids. A
   * node that is behind says that it is not, and proves nothing. `none` is the
   * proof that nothing signed at the nonce can commit.
   */
  private async prove(kept: Kept, run: Run, times: 1 | 2): Promise<Look> {
    for (let time = 1; ; time += 1) {
      try {
        // The gateway may have changed its network, on which no id of ours is found.
        await this.checkChain(run);
        const account = await this.gateway.getAccount(this.from, { signal: run.signal });
        if (account.nonce <= kept.nonce) {
          return { doubt: 'node_behind' };
        }
      } catch (error) {
        return { doubt: codeOf(error) };
      }
      const look = await this.look(kept, run);
      if (look !== 'none' || time === times) {
        return look;
      }
      await pause(this.settleMs, run.signal);
    }
  }

  /** Look for every id that was signed for a payment, all of them at its nonce. No other name has any of them. */
  private async look(kept: Kept, run: Run): Promise<Look> {
    let doubt: string | undefined;
    for (const { id } of kept.copies) {
      try {
        const tx = await this.gateway.getTransaction(id, { signal: run.signal });
        if (tx.kind === 'unknown') {
          doubt = 'unknown_kind';
          continue;
        }
        checkContent(this.chainId, tx, id, `/v1/tx/${id}`);
        return { found: { id, height: tx.height } };
      } catch (error) {
        // Only this one answer says that no block holds it.
        const { code, details } = error as CerebralError;
        if (!(code === CerebralErrorCode.GatewayError && details?.httpStatus === 404 && details.reason === 'tx_not_found')) {
          doubt = codeOf(error);
        }
      }
    }
    return doubt === undefined ? 'none' : { doubt };
  }

  /**
   * Before a name is signed for at a new nonce: prove again, of every earlier
   * attempt, that none of its copies can commit. An outcome when one did, or
   * when that cannot be told now.
   */
  private async lookBack(name: string, run: Run): Promise<SendOutcome | undefined> {
    for (const kept of (await this.load()).payments.filter((payment) => payment.name === name && !['refused', 'signed'].includes(stateOf(payment)))) {
      const proof = await this.prove(kept, run, 1);
      if (isFound(proof)) {
        return this.take(kept, proof);
      }
      if (proof !== 'none') {
        return unknownOf(kept, { reason: proof.doubt });
      }
    }
    return undefined;
  }

  /** Send bytes once. `refused` when the node judged this copy and did not take it. */
  private async submit(raw: Hex, run: Run): Promise<'waits' | { refused: boolean; reason: string; detail: string }> {
    try {
      const said = await this.gateway.submitTransaction(raw, { signal: run.signal });
      return said.waits ? 'waits' : { refused: true, reason: said.reason, detail: said.detail };
    } catch (error) {
      return { refused: false, reason: codeOf(error), detail: '' };
    }
  }

  /** Why the gateway can tell nothing of a payment of this chain, if it cannot. A read that fails says nothing of that. */
  private async isElsewhere(run: Run): Promise<string | undefined> {
    try {
      await this.checkChain(run);
      return undefined;
    } catch (error) {
      return CerebralError.is(error) && error.code === CerebralErrorCode.BadAnswer ? codeOf(error) : undefined;
    }
  }

  private async checkChain(run: Run): Promise<void> {
    const status = await this.gateway.getChainStatus({ signal: run.signal });
    if (status.chainId !== this.chainId) {
      throw new CerebralError(CerebralErrorCode.BadAnswer, 'The gateway serves another network than chainId names. Nothing was signed.', {
        details: { reason: 'wrong_chain' },
      });
    }
    checkInterface(status);
  }

  /**
   * Have the app's builder make the transaction, held to the slot it is for.
   * One that takes a reference and has none gets a random one, or that of the
   * payment the name was made for when it is the same but for the reference.
   */
  private make(build: TransactionBuilder, nonce: number, asked?: Hex): Transaction {
    const before = asked === undefined ? undefined : knownContent(asked);
    const tx = build({ from: this.from, nonce });
    if (tx.chainId !== this.chainId || tx.signer !== this.from || tx.nonce !== BigInt(nonce)) {
      throw CerebralError.invalidArgument('build must make a transaction for the chainId, the account and the nonce it is given.');
    }
    const { body } = tx;
    if ((body.type !== 'InstantPayment' && body.type !== 'Refund') || body.reference !== ZERO_REFERENCE) {
      return tx;
    }
    const same = before !== undefined && 'reference' in before.body && asideOf(before) === asideOf(tx);
    return { ...tx, body: { ...body, reference: same ? (before.body as { reference: Hex }).reference : randomReference() } };
  }

  /** Have a transaction signed, and check what comes back: it is what will be sent. */
  private async sign(tx: Transaction, run: Run): Promise<Copy> {
    checkBeforeSigning(tx);
    if (run.signal.aborted) {
      throw aborted(); // nobody is asked to approve for a call that has ended
    }
    // A signer that never answers must not hold up what waits behind it. What it signs after the call is over is dropped.
    const { signer, signature } = await until(run.signal, this.signer.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) }));
    const signed = { tx, signature };
    if (signer !== this.from || !verifySignedTx(signed)) {
      throw new CerebralError(
        CerebralErrorCode.SignatureInvalid,
        'The signer returned a signature of another account than the one that pays. It was dropped.',
        { details: { reason: 'enclave_signature_invalid' } },
      );
    }
    if (run.signal.aborted) {
      throw aborted(); // nothing is stored, so nothing will be sent
    }
    return { id: transactionId(tx), raw: bytesToHex(encodeSignedTx(signed)), sent: false };
  }

  /**
   * Refuse a build that makes another payment than the name was made for, since
   * neither may be taken for the other. One that gives no reference takes that
   * of the name.
   */
  private checkSame(kept: Kept, build: TransactionBuilder): void {
    let same: boolean;
    const asked = knownContent(kept.asked);
    try {
      const made = build({ from: this.from, nonce: kept.nonce });
      same = contentOf(made) === kept.asked || (asideOf(made) === asideOf(asked) && 'reference' in made.body && made.body.reference === ZERO_REFERENCE);
    } catch (error) {
      if (CerebralError.is(error) && error.details?.reason === 'reference_not_made') {
        same = false; // that of the name counts as made, so this is another
      } else if (['open', 'committed'].includes(stateOf(kept))) {
        return; // what is stored goes on as it is
      } else {
        throw error;
      }
    }
    if (!same) {
      throw misuse(
        'name_in_use',
        'The name stands for another payment already, which may have been made: resume it to see. Give each payment a name of its own, and the same reference each time.',
      );
    }
  }

  private async known(name: string): Promise<Kept> {
    const kept = latestIn(await this.load(), name);
    if (kept === undefined) {
      throw misuse('unknown_name', 'The store holds no payment of that name. If it should, do not pay again before you have read the history of the account.');
    }
    return kept;
  }

  /**
   * Store a new payment as signed and not sent, in place of one of the name
   * that was never sent. Nothing is added when the store has a live one of that
   * name by now, or has the transaction under another.
   */
  private async keep(kept: Kept, asked: Hex | undefined): Promise<'added' | 'live' | 'taken'> {
    let stored: 'added' | 'live' | 'taken' = 'added';
    await this.update((ledger) => {
      if (isLive(ledger, kept.name, asked)) {
        stored = 'live';
      } else if (isOthers(ledger, kept.name, (kept.copies[0] as Copy).id)) {
        stored = 'taken';
      } else {
        ledger.payments = [...ledger.payments.filter((payment) => payment.name !== kept.name || stateOf(payment) !== 'signed'), kept];
      }
    });
    return stored;
  }

  /** Change one payment in the store, and give it as it then is. */
  private async change(kept: Kept, how: (payment: Kept, ledger: Ledger) => void): Promise<Kept> {
    let changed: Kept | undefined;
    await this.update((ledger) => {
      changed = ledger.payments.find(({ name, nonce }) => name === kept.name && nonce === kept.nonce);
      if (changed === undefined) {
        throw this.unreadable(new Error('the payment is gone'));
      }
      how(changed, ledger);
    });
    return changed as unknown as Kept;
  }

  /** No node can ever take this copy. True whether or not the store takes it. */
  private async markRefused(kept: Kept, id: Hex, refused: { reason: string; detail: string }): Promise<Kept> {
    const mark = (payment: Kept): void => {
      payment.copies = payment.copies.map((copy) => (copy.id === id ? { ...copy, refused } : copy));
    };
    const marked = { ...kept };
    mark(marked);
    return this.change(kept, mark).catch(() => marked);
  }

  /** Read the record, change it and write it, with no other change in between. */
  private async update(change: (ledger: Ledger) => void): Promise<void> {
    await this.exclusive('record', async () => {
      const ledger = await this.load();
      change(ledger);
      await this.write({ ...ledger, rev: ledger.rev + 1 });
    });
  }

  /** Write the record, and see that the store keeps it and every tab can tell. */
  private async write(ledger: Ledger): Promise<void> {
    const text = JSON.stringify(ledger);
    let back: unknown;
    let cause: unknown;
    try {
      await this.store.setItem(this.record, text);
      back = await this.store.getItem(this.record);
      // Only once every tab can tell that there is a newer record does anything go by it.
      await this.tabs()?.set(this.record, noteOf(ledger));
    } catch (error) {
      cause = error;
      back = undefined;
    }
    if (back !== text) {
      throw new CerebralError(CerebralErrorCode.InvalidArgument, 'The store did not confirm what was written. This call has sent nothing of it, and nothing sends it by itself.', {
        cause,
        details: { reason: 'not_stored' },
      });
    }
  }

  /** What the tabs of the browser share, unless the app sees to it that there is one. */
  private tabs(): Revisions | undefined {
    return this.withoutLocks ? undefined : revisions();
  }

  /** What every tab knows of the last record. */
  private async last(): Promise<Last> {
    try {
      return (await this.tabs()?.get(this.record)) ?? { rev: 0 };
    } catch (cause) {
      throw lockRefused(cause);
    }
  }

  /** Let every tab know of a record, so that its loss shows. */
  private async tell(ledger: Ledger): Promise<void> {
    try {
      await this.tabs()?.set(this.record, noteOf(ledger));
    } catch (cause) {
      throw lockRefused(cause);
    }
  }

  /** The record of the account, the last one that any tab wrote. `settled` takes one of a recovery that waits for the app to read the history. */
  private async load(settled = false): Promise<Ledger> {
    const { rev } = await this.last();
    for (const end = Date.now() + this.staleMs; ; await pause(STALE_LOOK_MS)) {
      const ledger = await this.read();
      if (ledger.rev >= rev && (ledger.recovering === undefined || ledger.recovering.done)) {
        if (ledger.recovering !== undefined && !settled) {
          throw historyNotRead();
        }
        if (ledger.rev > rev) {
          await this.tell(ledger); // the tab that wrote it may have ended before it did
        }
        return ledger;
      }
      if (Date.now() > end) {
        throw storeLost(ledger.recovering !== undefined ? 'was being recovered, and that has not ended' : `has ${ledger.rev === 0 ? 'no record' : 'an old record'} of what was sent (${this.record}), and the browser's database knows of a newer one`);
      }
    }
  }

  /** The record as the store shows it. One that does not read is an error: taken for empty, payments in doubt would be made again. */
  private async read(): Promise<Ledger> {
    let text: string | null | undefined;
    try {
      text = await this.store.getItem(this.record);
      if (text === null || text === undefined) {
        return { v: 1, chainId: this.chainId, from: this.from, rev: 0, floor: 0, payments: [] };
      }
      const ledger = JSON.parse(text) as Ledger;
      if (ledger.v !== 1 || ledger.chainId !== this.chainId || ledger.from !== this.from || !Array.isArray(ledger.payments)) {
        throw new Error('it is of another version, chain or account');
      }
      if (!isCount(ledger.floor) || !isCount(ledger.rev)) {
        throw new Error('a number of it does not read');
      }
      ledger.payments.forEach((payment) => this.checkKept(payment));
      const { recovering } = ledger;
      if (
        recovering !== undefined &&
        !(
          isCount(recovering?.below) &&
          typeof recovering.sure === 'boolean' &&
          typeof recovering.done === 'boolean' &&
          (recovering.restored === undefined || typeof recovering.restored === 'string') &&
          Array.isArray(recovering.lost) &&
          recovering.lost.every((one) => typeof one?.name === 'string')
        )
      ) {
        throw new Error('how far it was recovered does not read');
      }
      return ledger;
    } catch (cause) {
      throw this.unreadable(cause);
    }
  }

  private unreadable(cause: unknown): CerebralError {
    return new CerebralError(
      CerebralErrorCode.InvalidArgument,
      `The store's record of what was sent does not read (${this.record}). It may hold payments that were made or can still commit, so do not delete it. This call has sent nothing. Pay nothing again before you have called recover.`,
      { cause, details: { reason: 'store_unreadable' } },
    );
  }

  private checkKept({ name, nonce, asked, copies, over }: Kept): void {
    if (typeof name !== 'string' || !isCount(nonce) || !Array.isArray(copies) || copies.length === 0) {
      throw new Error('a payment is not of its form');
    }
    const wants = decodeTransaction(hexToBytes(asked));
    if (wants.signer !== this.from || wants.chainId !== this.chainId || wants.nonce !== 0n) {
      throw new Error('what the payment was made for does not read');
    }
    for (const { id, raw, sent, refused } of copies) {
      const { tx } = readCopy(raw);
      if (transactionId(tx) !== id || tx.nonce !== BigInt(nonce) || tx.signer !== this.from || tx.chainId !== this.chainId) {
        throw new Error('a copy is not what the record says');
      }
      if (typeof sent !== 'boolean' || (refused !== undefined && typeof refused?.reason !== 'string')) {
        throw new Error('what became of a copy does not read');
      }
    }
    const committed = typeof over === 'object' ? over?.committed : undefined;
    if (over !== undefined && over !== 'cannotCommit' && !(copies.some(({ id }) => id === committed?.id) && isCount(committed?.height))) {
      throw new Error('how the payment ended does not read');
    }
  }

  /**
   * Run `work` once all that was asked under the same name before it has ended:
   * in this app by a queue, and in every tab of a browser by a lock of the
   * browser, where it has them. A call that `signal` ends while it waits gives
   * up its place, and its work is never done.
   */
  private exclusive<T>(name: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const queue = `${this.record}:${name}`;
    let started = false;
    const turn = (): Promise<T> => {
      if (signal?.aborted) {
        return Promise.reject(endedEarly());
      }
      const once = (): Promise<T> => {
        started = true;
        return work();
      };
      return this.withLock(queue, once, () => started, signal);
    };
    const mine = (QUEUES.get(queue) ?? Promise.resolve()).then(turn, turn);
    QUEUES.set(queue, mine);
    const clear = (): void => {
      if (QUEUES.get(queue) === mine) {
        QUEUES.delete(queue);
      }
    };
    mine.then(clear, clear);
    return signal === undefined ? mine : until(signal, mine, () => started);
  }

  /** Run `work` alone among the tabs of a browser. Without locks it runs at once. When the browser refuses one, the app is told. */
  private async withLock<T>(name: string, work: () => Promise<T>, started: () => boolean, signal: AbortSignal | undefined): Promise<T> {
    const { locks } = (globalThis as { navigator?: { locks?: Locks } }).navigator ?? {};
    if (this.withoutLocks || typeof locks?.request !== 'function') {
      return work();
    }
    try {
      return await locks.request(name, signal === undefined ? {} : { signal }, work);
    } catch (error) {
      if (started()) {
        throw error;
      }
      if (signal?.aborted) {
        throw endedEarly();
      }
      throw lockRefused(error);
    }
  }
}

/** What the sender uses of `navigator.locks`. */
interface Locks {
  request<T>(name: string, options: { signal?: AbortSignal }, work: () => Promise<T>): Promise<T>;
}

/** The way on from a payment of which nothing is out. */
const WAY_ON: Readonly<Record<'signed' | 'refused' | 'cannotCommit', string>> = {
  signed: 'was never sent. Call send again with its name to send it, or forget it.',
  refused: 'was refused for good. To pay another in its place, forget the name and send the corrected payment.',
  cannotCommit: 'cannot commit any more. Call send again with its name to pay it, or forget the name and send another payment.',
};

/** What the tabs are told of a record. A count of nonces that is not certain yet is no number for them. */
const noteOf = (ledger: Ledger): Last => ({ rev: ledger.rev, ...(ledger.recovering?.sure === false ? {} : { below: leftBelow(ledger) }) });

/** One above the highest nonce that anything of a record has used or may still use. */
function leftBelow({ floor, payments }: Ledger): number {
  return Math.max(floor, ...payments.filter(holdsNonce).map(({ nonce }) => nonce + 1));
}

function notSettled({ nonce, below }: { nonce: number | undefined; below: number }, why: string): CerebralError {
  // Until a node has told the account's nonce nobody knows how many are left.
  const left = nonce !== undefined && below > nonce ? below - nonce : undefined;
  const which = left === undefined ? '' : ` at the nonces ${nonce} to ${below - 1} of the account`;
  return new CerebralError(CerebralErrorCode.InvalidArgument, `A lost payment may still commit${which}. ${why} Pay nothing again before all of them are used, and call recover again.`, {
    details: { reason: 'not_settled', ...(left !== undefined && { unsettled: left }) },
  });
}

function historyNotRead(): CerebralError {
  return new CerebralError(
    CerebralErrorCode.InvalidArgument,
    'The record of what was sent was lost, so any order may have been paid. This call has sent nothing new. Call recover again, which gives the same answer and spends nothing. Look for every order in the history of the account, note which are paid, and then call confirmHistoryRead.',
    { details: { reason: 'history_not_read' } },
  );
}

function storeLost(what: string): CerebralError {
  return new CerebralError(
    CerebralErrorCode.InvalidArgument,
    `The store ${what}. Either it was cleared, or it lost what was written last, or this is another store than the one that was used, such as sessionStorage or one in memory. An account has one store. This call has sent nothing new. Pay nothing again before you have called recover on the right store.`,
    { details: { reason: 'store_lost' } },
  );
}

/** Whether the record still says that a copy leaves. */
const stillSends = ({ payments }: Ledger, { name, nonce }: Kept, id: Hex): boolean =>
  payments.some((payment) => payment.name === name && payment.nonce === nonce && payment.copies.some((copy) => copy.id === id && copy.sent));

/** The error of a page whose browser gives no lock, or no way to tell the other tabs what was written. */
function lockRefused(cause: unknown): CerebralError {
  return new CerebralError(
    CerebralErrorCode.PlatformUnsupported,
    'The browser gave no lock, or its database gave no answer to tell the other tabs of a payment, so another tab could pay at the same time. This call did nothing, and a payment sent before may still commit. Where one tab at a time uses the store, set withoutLocks.',
    { cause, details: { reason: 'lock_refused' } },
  );
}

/** The error of a call that the app ended before it knew more of the payment. */
function endedEarly(): CerebralError {
  return new CerebralError(
    CerebralErrorCode.Aborted,
    'The call was ended by its signal and has sent nothing. If the payment was sent before, it may still commit: resume it.',
  );
}

/** What `work` gives, or an error once the signal fires, unless `kept` says that it is to be waited for all the same. */
async function until<T>(signal: AbortSignal, work: Promise<T>, kept: () => boolean = () => false): Promise<T> {
  let end: () => void = () => undefined;
  const ended = new Promise<never>((_, fail) => {
    end = () => {
      if (!kept()) {
        fail(endedEarly());
      }
    };
  });
  if (signal.aborted) {
    end();
  }
  signal.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([work, ended]);
  } finally {
    signal.removeEventListener('abort', end);
  }
}

/** Whether a payment has used its nonce, or may still use it. */
const holdsNonce = (payment: Kept): boolean => payment.over !== undefined || stateOf(payment) === 'open';

const latestIn = ({ payments }: Ledger, name: string): Kept | undefined => payments.filter((payment) => payment.name === name).at(-1);

/** Whether a name has a payment that is made or may be. One that was signed and never sent gives way when the name was known before (`asked`). */
function isLive({ payments }: Ledger, name: string, asked: Hex | undefined): boolean {
  const over = asked === undefined ? ['refused', 'cannotCommit'] : ['refused', 'cannotCommit', 'signed'];
  return payments.some((payment) => payment.name === name && !over.includes(stateOf(payment)));
}

/** Whether another name has used the nonce of a payment, or may still use it. */
function isHeld({ payments }: Ledger, { name, nonce }: Kept): boolean {
  return payments.some((other) => other.name !== name && other.nonce === nonce && holdsNonce(other));
}

const isOthers = ({ payments }: Ledger, name: string, id: Hex): boolean =>
  payments.some((payment) => payment.name !== name && payment.copies.some((copy) => copy.id === id));

/** Refuse a replacement that is the very transaction of another name: what committed could not be told apart. */
function checkOwnId(ledger: Ledger, name: string, id: Hex): void {
  if (isOthers(ledger, name, id)) {
    throw misuse('id_in_use', 'Another payment in the store is this very transaction. Replace it by one that differs.');
  }
}

/** The lowest nonce from `least` that nothing of ours has used or may still use. One whose payment was refused, or never sent, is free. */
function freeNonce({ payments, floor }: Ledger, least: number): number {
  const taken = new Set(payments.filter(holdsNonce).map(({ nonce }) => nonce));
  let free = Math.max(least, floor);
  while (taken.has(free)) {
    free += 1;
  }
  return free;
}

/** What a transaction pays, whatever its nonce: its kind, receiver, amount, reference and terms, in one text. */
const contentOf = (tx: Transaction): Hex => bytesToHex(encodeTransaction({ ...tx, nonce: 0n }));
/** The transaction of a content. Its reference counts as made by this app, which signed it, so a builder may give it again after a restart. */
function knownContent(content: Hex): Transaction {
  const tx = decodeTransaction(hexToBytes(content));
  if ('reference' in tx.body && tx.body.reference !== ZERO_REFERENCE) {
    made(tx.body.reference);
  }
  return tx;
}
/** The same with the reference left aside. */
const asideOf = (tx: Transaction): Hex => contentOf({ ...tx, body: 'reference' in tx.body ? { ...tx.body, reference: ZERO_REFERENCE } : tx.body });
const isSound = ({ raw }: Copy): boolean => verifySignedTx(readCopy(raw));

/** The transaction of stored bytes, of either key scheme. Its signature is not checked here. */
function readCopy(raw: Hex): SignedTx {
  return decodeSignedTx(hexToBytes(raw), { enabledSchemes: [0, 1] });
}

const told = ({ name, nonce, copies }: Kept): SentPayment => ({ name, nonce, txIds: copies.map(({ id }) => id) });

function unknownOf(kept: Kept, how: { waits?: boolean; reason?: string }): SendOutcome {
  return new SendOutcome({ outcome: 'unknown', ...told(kept), waits: false, ...how });
}

/** The outcome of a payment that is over or refused, and unknown for any other. */
function outcomeOf(kept: Kept): SendOutcome {
  if (typeof kept.over === 'object') {
    const { id, height } = kept.over.committed;
    const { tx } = readCopy((kept.copies.find((copy) => copy.id === id) as Copy).raw);
    const paid = { ...told(kept), txId: id, height };
    return new SendOutcome(contentOf(tx) === kept.asked ? { outcome: 'committed', ...paid } : { outcome: 'replaced', ...paid, paid: tx.body });
  }
  const refused = kept.copies.filter((copy) => copy.refused !== undefined).at(-1)?.refused;
  if (stateOf(kept) === 'refused' && refused !== undefined) {
    return new SendOutcome({ outcome: 'refused', ...told(kept), ...refused });
  }
  return kept.over === 'cannotCommit' ? new SendOutcome({ outcome: 'cannotCommit', ...told(kept) }) : unknownOf(kept, {});
}

const doubtOf = (look: Look): string | undefined => (typeof look === 'object' && 'doubt' in look ? look.doubt : undefined);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The word for a fault: its reason, or the code of its error. */
function codeOf(error: unknown): string {
  return CerebralError.is(error) ? (error.details?.reason ?? error.code) : 'error';
}

function misuse(reason: string, message: string): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { details: { reason } });
}

function checkTime(ms: number, label: string): number {
  if (!Number.isFinite(ms) || ms < 0) {
    throw CerebralError.invalidArgument(`${label} must be a number of milliseconds from 0.`);
  }
  return ms;
}
