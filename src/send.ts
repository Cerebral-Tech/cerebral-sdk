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
 * R2. Bytes leave only once the record says that they do, read back from the store. Until then nothing sends them by itself.
 * R3. All copies of a payment are signed at one nonce, so that one of them at most can commit.
 * R4. A name is signed for at another nonce only when no earlier copy can commit: each was refused as no node ever
 *     takes it, or its nonce is proven used by something else, and that proof is taken again just before.
 * R5. A nonce is proven used by one node, which says so itself and then knows none of the ids signed at it. Any other
 *     answer, and none, proves nothing.
 * R6. Only a reason that follows from the bytes and the genesis file calls a copy refused.
 * R7. A nonce that was used is not signed at again, also when its payment was forgotten.
 * R8. A record that does not read is an error and never an empty one.
 * R9. Once bytes may have left, a call ends with an outcome, and never with an error that reads like a failure.
 *
 * What they rest on: the store keeps what it has read back, one running app
 * uses it at a time, and the gateway is one node and does not lie.
 */

import { checkBeforeSigning } from './build.js';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type * as Gateway from './gateway.generated.js';
import {
  aborted,
  checkContent,
  checkInterface,
  pause,
  type CallOptions,
  type GatewayClient,
  type KnownReason,
} from './gateway.js';
import { checkChainId, parseAccount } from './intent.js';
import { measure } from './measure.js';
import { decodeSignedTx, encodeSignedTx, encodeTransaction, transactionId, verifySignedTx, ZERO_REFERENCE, type SignedTx, type Transaction } from './tx.js';
import { DomainTag, type Address, type ChainId, type Hex, type SignPayload, type SignedPayload } from './types.js';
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

/** Makes the transaction of a payment for the account and the nonce it is given. It may be called more than once, and must always make the same payment. */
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
}

/** Options of one call of a {@link SafeSender}. */
export interface SendOptions extends CallOptions {
  /** As in {@link SafeSenderOptions}, for this call. */
  waitMs?: number;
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

/** It is not known what becomes of the payment. It may commit now or later. */
export interface UnknownPayment extends SentPayment {
  /** Whether a node said last that it holds the payment for a block. */
  waits: boolean;
  /** What stands in the way: a reason of the gateway or of the SDK, or the code of an error. None while it only waits. */
  reason?: KnownReason | Gateway.OtherText;
}

/** No node of the network can ever take the payment as it was signed. */
export interface RefusedPayment extends SentPayment {
  reason: KnownReason | Gateway.OtherText;
  detail: string;
}

/** Each of these needs a function in {@link SendOutcome.match}. */
export interface OutcomeCases<T> {
  /** It is paid. */
  committed(payment: CommittedPayment): T;
  /** It may still be paid. Show it as pending, with the `reason` if there is one, and call `resume`. Never pay it in another way. The way out of one that does not go through is `replace`. */
  unknown(payment: UnknownPayment): T;
  /** It is not paid and never will be as it is. Call `replace` with one that the network takes. */
  refused(payment: RefusedPayment): T;
  /** It is not paid: another transaction used its nonce. Call `send` again with the same name to sign it at a new one. */
  cannotCommit(payment: SentPayment): T;
}

type Case =
  | ({ outcome: 'committed' } & CommittedPayment)
  | ({ outcome: 'unknown' } & UnknownPayment)
  | ({ outcome: 'refused' } & RefusedPayment)
  | ({ outcome: 'cannotCommit' } & SentPayment);

const CASES = ['committed', 'unknown', 'refused', 'cannotCommit'] as const;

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
   * @throws {TypeError} when any of the four functions is missing, whichever case it is.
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

  /** The case and what it holds, for a log. */
  toJSON(): object {
    return { ...this.#case };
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
  copies: Copy[];
  /** Set once the nonce is used: a block holds one of the copies, or holds something else. */
  over?: { committed: { id: Hex; height: number } } | 'cannotCommit';
}

/** The record of an account on a chain. */
interface Ledger {
  v: 1;
  chainId: ChainId;
  from: Address;
  /** No nonce below this one is signed at again: each was used by a payment that the app has made the sender forget. */
  floor: number;
  payments: Kept[];
}

/** Where a payment stands. `signed`: no copy has left, or each that did is refused for good. `open`: a node may hold a copy. */
type State = 'signed' | 'open' | 'refused' | 'committed' | 'cannotCommit';

function stateOf({ over, copies }: Kept): State {
  if (typeof over === 'object') {
    return 'committed';
  }
  if (copies.every(({ refused }) => refused !== undefined)) {
    return 'refused';
  }
  if (over !== undefined) {
    return over;
  }
  return copies.some(({ sent, refused }) => sent && refused === undefined) ? 'open' : 'signed';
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
}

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
   *   `not_sent` for one that was signed and never sent, which only `send` or `replace` sends.
   */
  async resume(name: string, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, async (run) => this.goOn(await this.known(name), run));
  }

  /**
   * Sign another transaction in place of one that stays unknown, at the same
   * nonce, so that only one of the two can commit. This is the way out of a
   * payment that does not go through: replace it by one that can, and wait
   * until either is in a block. It may still be the first: read `txId` of the
   * outcome. While a node holds the first it refuses the second as
   * `duplicate_slot`, and drops the first after some minutes.
   *
   * One that was refused or cannot commit is replaced at a new nonce, once that is proven again.
   *
   * @throws {CerebralError} as {@link send} does.
   */
  async replace(name: string, build: TransactionBuilder, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, async (run) => {
      let kept = await this.known(name);
      const look = await this.look(kept, run);
      if (isFound(look)) {
        await this.markFound(kept.nonce, look.found).catch(() => undefined);
        kept = settledAs(kept, look.found);
      }
      const state = stateOf(kept);
      if (state === 'committed') {
        return outcomeOf(kept);
      }
      if (state === 'refused' || state === 'cannotCommit') {
        return (await this.lookBack(name, run)) ?? this.signNew(name, build, run);
      }
      const made = await this.exclusive('signing', async () => {
        await this.checkChain(run);
        const copy = await this.sign(build, kept.nonce, run);
        const changed = await this.change(kept, (payment) => {
          if (payment.over === undefined && !payment.copies.some(({ id }) => id === copy.id)) {
            payment.copies.push(copy);
          }
        });
        return { changed, id: copy.id };
      });
      return made.changed.over === undefined ? this.dispatch(made.changed, await this.note(made.changed, made.id), run, false) : outcomeOf(made.changed);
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
   * Remove a payment that is over, or was never sent, from the store. `send` then takes its name for a new payment.
   *
   * @throws {CerebralError} `invalid_argument` with the reason `not_over` for one that may still commit.
   */
  async forget(name: string): Promise<void> {
    await this.exclusive(`name:${name}`, () =>
      this.update((ledger) => {
        const its = ledger.payments.filter((payment) => payment.name === name);
        if (its.some((payment) => stateOf(payment) === 'open')) {
          throw misuse('not_over', 'The payment may still commit. Resume it until it is over, or it could be made a second time.');
        }
        const used = its.filter(({ over }) => over !== undefined).map(({ nonce }) => nonce + 1);
        ledger.floor = Math.max(ledger.floor, ...used);
        ledger.payments = ledger.payments.filter((payment) => payment.name !== name);
      }),
    );
  }

  /** Run a call: one at a time for each name, for no longer than its time, and counted. */
  private async run(name: string, options: SendOptions, work: (run: Run) => Promise<SendOutcome>): Promise<SendOutcome> {
    if (typeof name !== 'string' || name === '') {
      throw CerebralError.invalidArgument('name must be a text that stands for this payment alone.');
    }
    const waitMs = checkTime(options.waitMs ?? this.waitMs, 'waitMs');
    return this.exclusive(`name:${name}`, async () => {
      const controller = new AbortController();
      const end = (): void => controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (options.signal?.aborted) {
        end();
      }
      options.signal?.addEventListener('abort', end, { once: true });
      try {
        const outcome = await work({ signal: controller.signal, startClock: () => void (timer = setTimeout(end, waitMs)) });
        measure('send', (outcome.toJSON() as Case).outcome);
        return outcome;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', end);
      }
    });
  }

  /** What {@link send} does, by what the store holds of the name. */
  private async pay(name: string, build: TransactionBuilder, run: Run): Promise<SendOutcome> {
    const kept = await this.latest(name);
    if (kept === undefined) {
      return this.signNew(name, build, run);
    }
    const { id } = this.copyLike(kept, build);
    const state = stateOf(kept);
    if (state === 'signed') {
      return this.dispatch(kept, await this.note(kept, id), run, false);
    }
    return state === 'cannotCommit' ? ((await this.lookBack(name, run)) ?? this.signNew(name, build, run)) : this.goOn(kept, run);
  }

  /** Go on with a payment by what the store says of it. */
  private async goOn(kept: Kept, run: Run): Promise<SendOutcome> {
    const state = stateOf(kept);
    if (state === 'committed' || state === 'refused') {
      return outcomeOf(kept);
    }
    if (state === 'open') {
      return this.settle(kept, run, false);
    }
    const done = await this.take(kept, await this.look(kept, run));
    if (done === undefined && state === 'signed') {
      throw misuse('not_sent', 'The payment was signed and never sent. Call send with its name to send it, or forget to drop it.');
    }
    return done ?? outcomeOf(kept);
  }

  /** Sign a payment at a nonce that is free, store it and send it. */
  private async signNew(name: string, build: TransactionBuilder, run: Run): Promise<SendOutcome> {
    const made = await this.exclusive('signing', async () => {
      const now = await this.live(name);
      if (now !== undefined) {
        return { kept: now, added: undefined }; // it was added since the call began
      }
      await this.checkChain(run);
      const copy = await this.sign(build, await this.freeNonce(run), run);
      const { kept, added } = await this.keep(name, copy);
      // It holds its nonce once it is noted as sent, so that is done before the next payment takes one.
      return { kept, added: added === undefined ? undefined : await this.note(kept, added) };
    });
    return made.added === undefined ? this.pay(name, build, run) : this.dispatch(made.kept, made.added, run, true);
  }

  /** Note in the store that a copy leaves: the payment as it then stands, or why the store did not take the note. */
  private async note(kept: Kept, id: Hex): Promise<Kept | { failed: string }> {
    this.checkSignatures(kept);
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
    let before: string | undefined;
    this.checkSignatures(kept);
    run.startClock();
    try {
      for (let wait = this.pollMs, first = isNew; !run.signal.aborted; wait = Math.min(wait * POLL_GROWTH, this.pollMs * 5), first = false) {
        reason = undefined;
        if (!first) {
          const look = await this.look(kept, run);
          const done = await this.take(kept, look);
          if (done !== undefined) {
            return done;
          }
          reason = doubtOf(look);
        }
        const copy = kept.copies.filter(({ sent, refused }) => sent && refused === undefined).at(-1) as Copy;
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
              await this.markUsed(kept.nonce).catch(() => undefined);
              return outcomeOf({ ...kept, over: 'cannotCommit' });
            }
            reason = doubtOf(proof);
          } else if (said.refused && verdictOf(said.reason) === 'state' && said.reason === before) {
            break; // the app has to act, and need not wait to hear why
          }
          before = said.refused ? said.reason : undefined;
        }
        await pause(wait, run.signal);
      }
    } catch (error) {
      // The time is up. Bytes may have left, so this is no failure of the payment.
      reason ??= run.signal.aborted ? undefined : codeOf(error);
    }
    return unknownOf(kept, { waits, ...(reason === undefined ? {} : { reason }) });
  }

  /** The outcome when a lookup found what used the nonce. It is true whether or not the store takes it: if not, the next call finds it again. */
  private async take(kept: Kept, look: Look): Promise<SendOutcome | undefined> {
    if (!isFound(look)) {
      return undefined;
    }
    await this.markFound(kept.nonce, look.found).catch(() => undefined);
    return outcomeOf(settledAs(kept, look.found));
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

  /** Look for every id of a payment, and for every other that the store holds of its nonce, whichever payment it was for. */
  private async look(kept: Kept, run: Run): Promise<Look> {
    const ids = new Set(kept.copies.map(({ id }) => id));
    try {
      const { payments } = await this.load();
      payments.filter(({ nonce }) => nonce === kept.nonce).forEach(({ copies }) => copies.forEach(({ id }) => ids.add(id)));
    } catch (error) {
      return { doubt: codeOf(error) };
    }
    let doubt: string | undefined;
    for (const id of ids) {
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
    for (const kept of (await this.load()).payments.filter((payment) => payment.name === name && stateOf(payment) !== 'refused')) {
      const proof = await this.prove(kept, run, 1);
      if (isFound(proof)) {
        if (kept.copies.some(({ id }) => id === proof.found.id)) {
          return this.take(kept, proof);
        }
      } else if (proof !== 'none') {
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

  private async checkChain(run: Run): Promise<void> {
    const status = await this.gateway.getChainStatus({ signal: run.signal });
    if (status.chainId !== this.chainId) {
      throw new CerebralError(CerebralErrorCode.BadAnswer, 'The gateway serves another network than chainId names. Nothing was signed.', {
        details: { reason: 'wrong_chain' },
      });
    }
    checkInterface(status);
  }

  /** The lowest nonce that nothing of ours has used or may still use. One whose payment was refused, or never sent, is free. */
  private async freeNonce(run: Run): Promise<number> {
    const account = await this.gateway.getAccount(this.from, { signal: run.signal });
    const { payments, floor } = await this.load();
    const taken = new Set(payments.filter((payment) => payment.over !== undefined || stateOf(payment) === 'open').map(({ nonce }) => nonce));
    let free = Math.max(account.nonce, floor);
    while (taken.has(free)) {
      free += 1;
    }
    return free;
  }

  /** Have the transaction built and signed, each checked: what comes back is what will be sent. */
  private async sign(build: TransactionBuilder, nonce: number, run: Run): Promise<Copy> {
    const tx = build({ from: this.from, nonce });
    if (tx.chainId !== this.chainId || tx.signer !== this.from || tx.nonce !== BigInt(nonce)) {
      throw CerebralError.invalidArgument('build must make a transaction for the chainId, the account and the nonce it is given.');
    }
    checkBeforeSigning(tx);
    const { signer, signature } = await this.signer.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });
    const signed = { tx, signature };
    if (signer !== this.from || !verifySignedTx(signed)) {
      throw new CerebralError(
        CerebralErrorCode.SignatureInvalid,
        'The signer returned a signature that is not of the account that pays. Nothing was stored or sent.',
        { details: { reason: 'enclave_signature_invalid' } },
      );
    }
    if (run.signal.aborted) {
      throw aborted(); // nothing is stored, so nothing will be sent
    }
    return { id: transactionId(tx), raw: bytesToHex(encodeSignedTx(signed)), sent: false };
  }

  /**
   * The last copy that says what `build` makes, its reference aside. A build
   * that makes another payment than the name stands for is refused, since
   * neither may be taken for the other.
   */
  private copyLike(kept: Kept, build: TransactionBuilder): Copy {
    const says = (tx: Transaction): string => bytesToHex(encodeTransaction({ ...tx, body: withoutReference(tx.body) }));
    let wanted: string;
    try {
      wanted = says(build({ from: this.from, nonce: kept.nonce }));
    } catch (error) {
      if (CerebralError.is(error) && error.details?.reason === 'reference_not_made') {
        return kept.copies.at(-1) as Copy; // a reference that an earlier run of the app made; what is stored is sent as it is
      }
      throw error;
    }
    const copy = kept.copies.filter(({ raw }) => says(readCopy(raw).tx) === wanted).at(-1);
    if (copy === undefined) {
      throw misuse('name_in_use', 'The name stands for another payment already. Give each payment a name of its own, or call replace.');
    }
    return copy;
  }

  private async latest(name: string): Promise<Kept | undefined> {
    return latestIn(await this.load(), name);
  }

  /** The payment that a name stands for, unless it is over without having been made. */
  private async live(name: string): Promise<Kept | undefined> {
    return liveIn(await this.load(), name);
  }

  private async known(name: string): Promise<Kept> {
    const kept = await this.latest(name);
    if (kept === undefined) {
      throw misuse('unknown_name', 'The store holds no payment of that name. If it should, do not pay again before you have read the history of the account.');
    }
    return kept;
  }

  /** Store a new payment as signed and not sent. When the store has one of that name by now, that one stands and nothing is added. */
  private async keep(name: string, copy: Copy): Promise<{ kept: Kept; added: Hex | undefined }> {
    let kept: Kept = { name, nonce: Number(readCopy(copy.raw).tx.nonce), copies: [copy] };
    let added: Hex | undefined = copy.id;
    await this.update((ledger) => {
      const now = liveIn(ledger, name);
      if (now === undefined) {
        ledger.payments.push(kept);
      } else {
        kept = now;
        added = undefined;
      }
    });
    return { kept, added };
  }

  /** Change one payment in the store, and give it as it then is. */
  private async change(kept: Kept, how: (payment: Kept) => void): Promise<Kept> {
    let changed: Kept | undefined;
    await this.update(({ payments }) => {
      // The last one: an attempt that was refused leaves its nonce to the next of the same name.
      changed = payments.filter(({ name, nonce }) => name === kept.name && nonce === kept.nonce).at(-1);
      if (changed === undefined) {
        throw this.unreadable(new Error('the payment is gone'));
      }
      how(changed);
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

  /** A block holds `found`, so nothing else that was signed at its nonce can commit. */
  private async markFound(nonce: number, found: { id: Hex; height: number }): Promise<void> {
    await this.update((ledger) => {
      ledger.payments = ledger.payments.map((payment) => (payment.nonce === nonce ? settledAs(payment, found) : payment));
    });
  }

  /** Something that is not ours used the nonce, so nothing that was signed at it can commit. */
  private async markUsed(nonce: number): Promise<void> {
    await this.update((ledger) => {
      ledger.payments = ledger.payments.map((payment) => (payment.nonce === nonce && payment.over === undefined ? { ...payment, over: 'cannotCommit' } : payment));
    });
  }

  /** Read the record, change it and write it, with no other change in between. */
  private async update(change: (ledger: Ledger) => void): Promise<void> {
    await this.exclusive('record', async () => {
      const ledger = await this.load();
      change(ledger);
      const text = JSON.stringify(ledger);
      let back: unknown;
      let cause: unknown;
      try {
        await this.store.setItem(this.record, text);
        back = await this.store.getItem(this.record);
      } catch (error) {
        cause = error;
      }
      if (back !== text) {
        throw new CerebralError(CerebralErrorCode.InvalidArgument, 'The store did not confirm the record of the payment. Nothing was sent, and nothing will be until you call send again.', {
          cause,
          details: { reason: 'not_stored' },
        });
      }
    });
  }

  /** The record of the account. One that does not read is an error: taken for empty, payments in doubt would be made again. */
  private async load(): Promise<Ledger> {
    let text: string | null | undefined;
    try {
      text = await this.store.getItem(this.record);
      if (text === null || text === undefined) {
        return { v: 1, chainId: this.chainId, from: this.from, floor: 0, payments: [] };
      }
      const ledger = JSON.parse(text) as Ledger;
      if (ledger.v !== 1 || ledger.chainId !== this.chainId || ledger.from !== this.from || !isCount(ledger.floor) || !Array.isArray(ledger.payments)) {
        throw new Error('it is of another version, chain or account');
      }
      ledger.payments.forEach((payment) => this.checkKept(payment));
      return ledger;
    } catch (cause) {
      throw this.unreadable(cause);
    }
  }

  private unreadable(cause: unknown): CerebralError {
    return new CerebralError(
      CerebralErrorCode.InvalidArgument,
      `The store's record of what was sent does not read (${this.record}). Do not delete it: it may hold payments that can still commit. Nothing was sent.`,
      { cause, details: { reason: 'store_unreadable' } },
    );
  }

  private checkKept({ name, nonce, copies, over }: Kept): void {
    if (typeof name !== 'string' || !isCount(nonce) || !Array.isArray(copies) || copies.length === 0) {
      throw new Error('a payment is not of its form');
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

  /** Bytes that were damaged in the store would be refused, and the payment stay in doubt. */
  private checkSignatures({ copies }: Kept): void {
    if (!copies.every(({ raw }) => verifySignedTx(readCopy(raw)))) {
      throw this.unreadable(new Error('the signature of a copy does not verify'));
    }
  }

  /** Run `work` once all that was asked under the same name before it has ended. */
  private async exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
    const queue = `${this.record}:${name}`;
    const before = QUEUES.get(queue) ?? Promise.resolve();
    const mine = before.then(work, work);
    QUEUES.set(queue, mine);
    try {
      return await mine;
    } finally {
      if (QUEUES.get(queue) === mine) {
        QUEUES.delete(queue);
      }
    }
  }
}

const latestIn = ({ payments }: Ledger, name: string): Kept | undefined => payments.filter((payment) => payment.name === name).at(-1);

function liveIn(ledger: Ledger, name: string): Kept | undefined {
  return ledger.payments.filter((payment) => payment.name === name && !['refused', 'cannotCommit'].includes(stateOf(payment))).at(-1);
}

/** The transaction of stored bytes, of either key scheme. Its signature is not checked here. */
function readCopy(raw: Hex): SignedTx {
  return decodeSignedTx(hexToBytes(raw), { enabledSchemes: [0, 1] });
}

function withoutReference(body: Transaction['body']): Transaction['body'] {
  return 'reference' in body ? { ...body, reference: ZERO_REFERENCE } : body;
}

/** The payment once a block holds `found` at its nonce. */
function settledAs(kept: Kept, found: { id: Hex; height: number }): Kept {
  return { ...kept, over: kept.copies.some(({ id }) => id === found.id) ? { committed: found } : 'cannotCommit' };
}

const told = ({ name, nonce, copies }: Kept): SentPayment => ({ name, nonce, txIds: copies.map(({ id }) => id) });

function unknownOf(kept: Kept, how: { waits?: boolean; reason?: string }): SendOutcome {
  return new SendOutcome({ outcome: 'unknown', ...told(kept), waits: false, ...how });
}

/** The outcome of a payment that is over or refused, and unknown for any other. */
function outcomeOf(kept: Kept): SendOutcome {
  if (typeof kept.over === 'object') {
    const { id, height } = kept.over.committed;
    return new SendOutcome({ outcome: 'committed', ...told(kept), txId: id, height });
  }
  const refused = kept.copies.at(-1)?.refused;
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
