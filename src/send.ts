/**
 * Sending without paying twice.
 *
 * An answer can get lost, and a refusal speaks only of the copy it answers. A
 * program that takes either for a failure signs the payment again at the next
 * nonce, and both go through. `SafeSender` does the steps of `x-send-safely` in
 * the gateway's contract instead. What it rests on:
 *
 * - The id of a transaction is known before it is sent, so what became of it can always be asked.
 * - The network takes one transaction for each nonce of an account.
 *
 * Its rules, which every change here must keep:
 *
 * 1. Bytes are in the app's store, and read back from it, before they are sent.
 * 2. For one payment, a new nonce is signed at only after a node has said that
 *    the old nonce is used and every id that was signed at it has answered
 *    `tx_not_found` after that.
 * 3. Nothing is called over that can still commit. A fault, an answer that is
 *    not understood and an answer that never comes all leave it unknown.
 * 4. Once bytes may have left, a call ends with an outcome and never throws.
 */

import { checkBeforeSigning } from './build.js';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type * as Gateway from './gateway.generated.js';
import { SUBMIT_REASONS } from './gateway.generated.js';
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

/** The node refused the payment each time it was sent, so no node took it. */
export interface RefusedPayment extends SentPayment {
  reason: KnownReason | Gateway.OtherText;
  detail: string;
}

/** Each of these needs a function in {@link SendOutcome.match}. */
export interface OutcomeCases<T> {
  /** It is paid. */
  committed(payment: CommittedPayment): T;
  /** It may still be paid. Show it as pending and call `resume`. Never pay it in another way. */
  unknown(payment: UnknownPayment): T;
  /** It was not taken. Mend the cause and call `send` again with the same name, or leave it. */
  refused(payment: RefusedPayment): T;
  /** Another transaction used its nonce. Call `send` again with the same name, which signs it at a new one, or leave it. */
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
}

/** What the store holds of a payment at one nonce. */
interface Kept {
  name: string;
  nonce: number;
  copies: Copy[];
  /** `open`: a node may hold a copy. The others are those of the outcome. */
  state: 'open' | 'refused' | 'committed' | 'cannotCommit';
  /** Of a committed one. */
  txId?: Hex;
  height?: number;
  /** Of a refused one. */
  reason?: string;
  detail?: string;
}

/** The record of an account on a chain. */
interface Ledger {
  v: 1;
  chainId: ChainId;
  from: Address;
  payments: Kept[];
}

/** What the lookup of every id at a nonce gives. */
type Look = { found: { id: Hex; height: number } } | 'none' | { doubt: string };

/** One call. */
interface Run {
  /** Fires when the app ends the call, or when its time is up. */
  signal: AbortSignal;
  /** Start the time of the call, once the payment is stored: how long a person takes to approve it does not count. */
  startClock: () => void;
}

const KNOWN_SUBMIT_REASONS: ReadonlySet<string> = new Set(SUBMIT_REASONS);
const POLL_GROWTH = 1.5;

/** The queues of each store, by the store itself, so that two senders over one store share them. */
const QUEUES = new WeakMap<object, Map<string, Promise<unknown>>>();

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
    return this.run(name, options, async (run) => {
      const kept = await this.latest(name);
      if (kept !== undefined) {
        this.checkSame(kept, build);
        if (kept.state !== 'cannotCommit') {
          return this.goOn(kept, run, true);
        }
        // What was proven once is asked again before anything is signed.
        const before = await this.lookBack(name, run);
        if (before !== undefined) {
          return before;
        }
      }
      const made = await this.exclusive('signing', async () => {
        await this.checkChain(run);
        const nonce = await this.freeNonce(run);
        const copy = await this.sign(build, nonce, run);
        return this.keep(name, nonce, copy);
      });
      return this.settle(made, run, true);
    });
  }

  /**
   * Go on with a payment without signing anything, for example after a restart.
   *
   * @throws {CerebralError} `invalid_argument` with the reason `unknown_name` when the store holds no such payment.
   */
  async resume(name: string, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, async (run) => this.goOn(await this.known(name), run, false));
  }

  /**
   * Sign another transaction in place of a payment that is not over, at the
   * same nonce, so that only one of the two can commit. It may still be the
   * first: read `txId` of the outcome. While a node holds the first it refuses
   * the second, so this helps once the first has been dropped or never arrived.
   *
   * @throws {CerebralError} as {@link send} does.
   */
  async replace(name: string, build: TransactionBuilder, options: SendOptions = {}): Promise<SendOutcome> {
    return this.run(name, options, async (run) => {
      const kept = await this.known(name);
      const look = await this.look(kept.nonce, run);
      if (typeof look === 'object' && 'found' in look) {
        await this.markFound(kept.nonce, look.found).catch(() => undefined);
      }
      const now = await this.known(name);
      if (now.state === 'committed' || now.state === 'cannotCommit') {
        return outcomeOf(now);
      }
      if (await this.isBlocked(now)) {
        return outcomeOf({ ...now, ...BLOCKED });
      }
      const wasRefused = now.state === 'refused';
      const made = await this.exclusive('signing', async () => {
        await this.checkChain(run);
        const copy = await this.sign(build, now.nonce, run);
        return this.change(now, (payment) => {
          payment.state = 'open';
          if (!payment.copies.some(({ id }) => id === copy.id)) {
            payment.copies.push(copy);
          }
        });
      });
      return this.settle(made, run, wasRefused);
    });
  }

  /** The names of the payments that may still commit. Call {@link resume} with each when the app starts. */
  async unfinished(): Promise<string[]> {
    const { payments } = await this.load();
    return payments.filter(({ state }) => state === 'open').map(({ name }) => name);
  }

  /**
   * Remove a payment that is over from the store. `send` then takes its name for a new payment.
   *
   * @throws {CerebralError} `invalid_argument` with the reason `not_over` for one that may still commit.
   */
  async forget(name: string): Promise<void> {
    await this.exclusive(`name:${name}`, () =>
      this.update((ledger) => {
        if (ledger.payments.some((payment) => payment.name === name && payment.state === 'open')) {
          throw misuse('not_over', 'The payment may still commit. Resume it until it is over, or it could be made a second time.');
        }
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

  /** Go on with a payment by what the store says of it. `again` is whether one that was refused is sent again. */
  private async goOn(kept: Kept, run: Run, again: boolean): Promise<SendOutcome> {
    if (kept.state === 'committed') {
      return outcomeOf(kept);
    }
    // Bytes that were damaged in the store would be refused for ever, and the payment stay in doubt.
    if (kept.state !== 'cannotCommit' && !kept.copies.every(({ raw }) => verifySignedTx(readCopy(raw)))) {
      throw this.unreadable(new Error('the signature of a copy does not verify'));
    }
    if (kept.state === 'open') {
      return this.settle(kept, run, false);
    }
    // Another payment may have used the nonce since, and a refused one is then over.
    const look = await this.look(kept.nonce, run);
    if (typeof look === 'object' && 'found' in look) {
      await this.markFound(kept.nonce, look.found).catch(() => undefined);
      return outcomeOf(settledAs(kept, look.found));
    }
    if (kept.state === 'cannotCommit' || !again) {
      return outcomeOf(kept);
    }
    if (await this.isBlocked(kept)) {
      return outcomeOf({ ...kept, ...BLOCKED });
    }
    const open = await this.change(kept, (payment) => {
      payment.state = 'open';
    });
    return this.settle(open, run, true);
  }

  /**
   * Send the last copy and look for every copy, over and over, until the payment is over or the time is up.
   *
   * @param clean Whether every copy that was ever sent was refused each time, or none was sent. Then a refusal
   *   means that no node holds it. Any other answer, and none, ends that for good.
   */
  private async settle(kept: Kept, run: Run, clean: boolean): Promise<SendOutcome> {
    const last = kept.copies.at(-1) as Copy;
    let waits = false;
    let reason: string | undefined;
    const unknown = (): SendOutcome =>
      new SendOutcome({ outcome: 'unknown', ...told(kept), waits, ...(reason === undefined ? {} : { reason }) });
    /** Take what a lookup found, or note what stood in the way. */
    const take = async (look: Look): Promise<SendOutcome | undefined> => {
      if (typeof look === 'object' && 'found' in look) {
        // It is true whether or not the store takes it. If not, the next call finds it again.
        await this.markFound(kept.nonce, look.found).catch(() => undefined);
        return outcomeOf(settledAs(kept, look.found));
      }
      if (typeof look === 'object') {
        reason = look.doubt;
      }
      return undefined;
    };
    run.startClock();
    try {
      for (let wait = this.pollMs; !run.signal.aborted; wait = Math.min(wait * POLL_GROWTH, this.pollMs * 5)) {
        reason = undefined;
        if (!clean) {
          const done = await take(await this.look(kept.nonce, run));
          if (done !== undefined) {
            return done;
          }
        }
        const said = await this.submit(last.raw, run);
        waits = said === 'waits';
        if (said !== 'waits') {
          reason = said.reason;
          if (said.refused && clean && said.reason !== 'nonce_too_low') {
            const { reason: why, detail } = said;
            await this.change(kept, (payment) => Object.assign(payment, { state: 'refused', reason: why, detail })).catch(() => undefined);
            return outcomeOf({ ...kept, state: 'refused', reason: why, detail });
          }
          if (said.refused && said.reason === 'nonce_too_low') {
            clean = false;
            const proof = await this.prove(kept.nonce, run);
            const done = await take(proof);
            if (done !== undefined) {
              return done;
            }
            if (proof === 'none') {
              await this.markUsed(kept.nonce).catch(() => undefined);
              return outcomeOf({ ...kept, state: 'cannotCommit' });
            }
          }
        }
        clean = false;
        await pause(wait, run.signal);
      }
    } catch (error) {
      // The time is up, or the store failed. Bytes may have left, so this is no failure of the payment.
      reason ??= run.signal.aborted ? undefined : codeOf(error);
    }
    return unknown();
  }

  /** After `nonce_too_low`: whether any of ours is what used the nonce. `none` is the proof that none can commit. */
  private async prove(nonce: number, run: Run): Promise<Look> {
    for (let time = 1; ; time += 1) {
      try {
        // The gateway may have changed its network, on which no id of ours is found.
        await this.checkChain(run);
      } catch (error) {
        return { doubt: codeOf(error) };
      }
      const look = await this.look(nonce, run);
      if (look !== 'none' || time === 2) {
        return look;
      }
      await pause(this.settleMs, run.signal);
    }
  }

  /** Look for every id that was signed at a nonce, whichever payment it was for. */
  private async look(nonce: number, run: Run): Promise<Look> {
    let copies: Copy[];
    try {
      copies = (await this.load()).payments.filter((payment) => payment.nonce === nonce).flatMap((payment) => payment.copies);
    } catch (error) {
      return { doubt: codeOf(error) };
    }
    let doubt: string | undefined;
    for (const { id } of copies) {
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

  /** Before a name that could not commit is signed for again: an outcome when any of its copies is on the chain after all, or that cannot be told. */
  private async lookBack(name: string, run: Run): Promise<SendOutcome | undefined> {
    const attempts = (await this.load()).payments.filter((payment) => payment.name === name);
    for (const kept of attempts) {
      const look = await this.look(kept.nonce, run);
      if (typeof look === 'object' && 'found' in look && kept.copies.some(({ id }) => id === look.found.id)) {
        await this.markFound(kept.nonce, look.found).catch(() => undefined);
        return outcomeOf(settledAs(kept, look.found));
      }
      if (typeof look === 'object' && 'doubt' in look) {
        return new SendOutcome({ outcome: 'unknown', ...told(kept), waits: false, reason: look.doubt });
      }
    }
    return undefined;
  }

  /** Send bytes once. `refused` only for a refusal that this SDK knows: the node judged this copy and did not take it. */
  private async submit(raw: Hex, run: Run): Promise<'waits' | { refused: boolean; reason: string; detail: string }> {
    try {
      const said = await this.gateway.submitTransaction(raw, { signal: run.signal });
      return said.waits ? 'waits' : { refused: KNOWN_SUBMIT_REASONS.has(said.reason), reason: said.reason, detail: said.detail };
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

  /** The lowest nonce that no payment of ours has used or may still use. One whose payment was refused is free. */
  private async freeNonce(run: Run): Promise<number> {
    const [{ nonce }, { payments }] = [await this.gateway.getAccount(this.from, { signal: run.signal }), await this.load()];
    const taken = new Set(payments.filter(({ state }) => state !== 'refused').map((payment) => payment.nonce));
    let free = nonce;
    while (taken.has(free)) {
      free += 1;
    }
    return free;
  }

  /** Whether another payment of ours may still use the nonce of this one. */
  private async isBlocked(kept: Kept): Promise<boolean> {
    const { payments } = await this.load();
    return payments.some(({ name, nonce, state }) => name !== kept.name && nonce === kept.nonce && state === 'open');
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
    return { id: transactionId(tx), raw: bytesToHex(encodeSignedTx(signed)) };
  }

  /** Refuse a build that makes another payment than the name stands for: neither may be taken for the other. */
  private checkSame(kept: Kept, build: TransactionBuilder): void {
    let made: Transaction;
    try {
      made = build({ from: this.from, nonce: kept.nonce });
    } catch (error) {
      if (CerebralError.is(error) && error.details?.reason === 'reference_not_made') {
        return; // a reference that an earlier run of the app made; what is stored is sent as it is
      }
      throw error;
    }
    const says = (tx: Transaction): string => bytesToHex(encodeTransaction({ ...tx, body: withoutReference(tx.body) }));
    if (!kept.copies.some(({ raw }) => says(readCopy(raw).tx) === says(made))) {
      throw misuse('name_in_use', 'The name stands for another payment already. Give each payment a name of its own, or call replace.');
    }
  }

  private async latest(name: string): Promise<Kept | undefined> {
    return (await this.load()).payments.filter((payment) => payment.name === name).at(-1);
  }

  private async known(name: string): Promise<Kept> {
    const kept = await this.latest(name);
    if (kept === undefined) {
      throw misuse('unknown_name', 'The store holds no payment of that name. If it should, do not pay again before you have read the history of the account.');
    }
    return kept;
  }

  /** Store a new payment. It counts as open from here on, since the app may end before it knows what became of it. */
  private async keep(name: string, nonce: number, copy: Copy): Promise<Kept> {
    const kept: Kept = { name, nonce, copies: [copy], state: 'open' };
    await this.update((ledger) => void ledger.payments.push(kept));
    return kept;
  }

  /** Change one payment in the store, and give it as it then is. */
  private async change(kept: Kept, how: (payment: Kept) => void): Promise<Kept> {
    let changed = kept;
    await this.update(({ payments }) => {
      changed = payments.find(({ name, nonce }) => name === kept.name && nonce === kept.nonce) as Kept;
      how(changed);
    });
    return changed;
  }

  /** A block holds `found`, so nothing else that was signed at its nonce can commit. */
  private async markFound(nonce: number, found: { id: Hex; height: number }): Promise<void> {
    await this.update(({ payments }) => {
      for (const payment of payments.filter((one) => one.nonce === nonce)) {
        Object.assign(payment, settledAs(payment, found));
      }
    });
  }

  /** Something that is not ours used the nonce, so nothing that was signed at it can commit. */
  private async markUsed(nonce: number): Promise<void> {
    await this.update(({ payments }) => {
      for (const payment of payments.filter((one) => one.nonce === nonce)) {
        payment.state = 'cannotCommit';
      }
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
        throw new CerebralError(CerebralErrorCode.InvalidArgument, 'The store did not keep the record of the payment. Nothing was sent.', {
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
        return { v: 1, chainId: this.chainId, from: this.from, payments: [] };
      }
      const ledger = JSON.parse(text) as Ledger;
      if (ledger.v !== 1 || ledger.chainId !== this.chainId || ledger.from !== this.from || !Array.isArray(ledger.payments)) {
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

  private checkKept({ name, nonce, copies, state, txId, height }: Kept): void {
    const states = ['open', 'refused', 'committed', 'cannotCommit'];
    if (typeof name !== 'string' || !states.includes(state) || !Array.isArray(copies) || copies.length === 0) {
      throw new Error('a payment is not of its form');
    }
    if (state === 'committed' && !(copies.some(({ id }) => id === txId) && Number.isSafeInteger(height))) {
      throw new Error('a committed payment names no copy');
    }
    for (const { id, raw } of copies) {
      const { tx } = readCopy(raw);
      if (transactionId(tx) !== id || tx.nonce !== BigInt(nonce) || tx.signer !== this.from || tx.chainId !== this.chainId) {
        throw new Error('a copy is not what the record says');
      }
    }
  }

  /** Run `work` once all that was asked under the same name before it has ended. */
  private async exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
    let queues = QUEUES.get(this.store);
    if (queues === undefined) {
      queues = new Map();
      QUEUES.set(this.store, queues);
    }
    const queue = `${this.record}:${name}`;
    const before = queues.get(queue) ?? Promise.resolve();
    const mine = before.then(work, work);
    queues.set(queue, mine);
    try {
      return await mine;
    } finally {
      if (queues.get(queue) === mine) {
        queues.delete(queue);
      }
    }
  }
}

/** What stands in the way of a refused payment while another one waits at its nonce, in the node's own word. */
const BLOCKED = { state: 'refused', reason: 'duplicate_slot', detail: 'another payment of the account waits at this nonce' } as const;

/** The transaction of stored bytes, of either key scheme. Its signature is not checked here. */
function readCopy(raw: Hex): SignedTx {
  return decodeSignedTx(hexToBytes(raw), { enabledSchemes: [0, 1] });
}

function withoutReference(body: Transaction['body']): Transaction['body'] {
  return 'reference' in body ? { ...body, reference: ZERO_REFERENCE } : body;
}

/** The payment once a block holds `found` at its nonce. */
function settledAs(kept: Kept, { id, height }: { id: Hex; height: number }): Kept {
  return kept.copies.some((copy) => copy.id === id) ? { ...kept, state: 'committed', txId: id, height } : { ...kept, state: 'cannotCommit' };
}

const told = ({ name, nonce, copies }: Kept): SentPayment => ({ name, nonce, txIds: copies.map(({ id }) => id) });

/** The outcome of a payment that is over, or refused. */
function outcomeOf(kept: Kept): SendOutcome {
  switch (kept.state) {
    case 'committed':
      return new SendOutcome({ outcome: 'committed', ...told(kept), txId: kept.txId as Hex, height: kept.height as number });
    case 'refused':
      return new SendOutcome({ outcome: 'refused', ...told(kept), reason: kept.reason ?? '', detail: kept.detail ?? '' });
    case 'cannotCommit':
      return new SendOutcome({ outcome: 'cannotCommit', ...told(kept) });
    case 'open':
      return new SendOutcome({ outcome: 'unknown', ...told(kept), waits: false });
  }
}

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
