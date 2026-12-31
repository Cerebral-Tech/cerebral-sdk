/**
 * A lookup of a name, and what a device remembers of names.
 *
 * The rules for a wallet (NW1 to NW8 of ADR-011) are in the shape of the
 * result: the account of a name comes only with what its payer must know, and
 * a payer who never confirmed it gets it from `confirm` alone.
 */

import { badAnswer } from './answers.js';
import { decodeAddress } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type { NameRecord } from './gateway.generated.js';
import { isClose, isNameForm, looksOf, readingOf } from './names.js';
import type { SendStore } from './send.js';
import type { Address, ChainId, Hex } from './types.js';

/** What stands against a name that is looked up for the first time. Show each. */
export type NameWarning =
  /** It was registered less than seven days ago. */
  | { kind: 'recent'; registeredAt: number }
  /** This device saw it free before, at this height, in this or another way to write it. A stranger who saw that lookup may have taken it. */
  | { kind: 'seen_free'; atHeight: number }
  /** It looks like a name that was confirmed here, and is another. */
  | { kind: 'looks_like_one_you_know'; known: string }
  /** It holds a name that was confirmed here, or is held by it, or differs from it by one letter or a swap. Such as `corner-shop-pay` after `corner-shop`. */
  | { kind: 'close_to_one_you_know'; known: string };

/** What an app says that its person did before it confirms an account. Each part is a claim of the app, which no code can check. */
export interface NameCheck {
  /**
   * How the person compared the whole of `accountToCheck` with the payee's own: beside them (`in_person`), or over a
   * channel that they had before this payment and that did not bring them the name (`channel_known_before`). A message
   * or an invoice that brought the name is no such channel, since whoever wrote it could give the account too.
   *
   * Compare the whole account, best by a scan. Never ask for its last characters: a stranger can make an account that
   * ends as another one does.
   */
  comparedWithPayee: 'in_person' | 'channel_known_before';
  /** The warnings that the person was shown: all that the lookup gave. An empty list when it gave none. */
  warningsShown: readonly NameWarning[];
}

/** Each of these needs a function in {@link NameLookup.match}. */
export interface NameCases<T> {
  /** The person confirmed this name before, and the chain still gives the same account. Pay `account`, and show it beside the name. */
  known(payee: { name: string; account: Address }): T;
  /**
   * A block holds the name, and nobody confirmed it on this device. Show the `warnings` and `accountToCheck`, and have
   * the person compare it with the payee another way: in person, or over a channel that they knew before. Call `confirm`
   * once they have, and say which. It keeps the account with the name, and gives the account to pay.
   */
  first(payee: {
    name: string;
    accountToCheck: Address;
    warnings: NameWarning[];
    /** The height of the block that registered it, and the height of the answer. */
    registeredAt: number;
    height: number;
    txId: Hex;
    /**
     * @throws {CerebralError} `invalid_argument` with the reason `not_compared` or `warnings_not_shown` when the check
     *   does not say so, `not_stored` when the memory did not keep it, or
     *   `name_changed` when another account was confirmed for the name, or for one that reads the same, meanwhile. Pay nobody then.
     */
    confirm(check: NameCheck): Promise<Address>;
  }): T;
  /** The chain gives another account than the one that was confirmed, or none, or says that the network has no names. No name moves, so the answer is false. Pay nobody, and ask another gateway. */
  changed(found: { name: string; kept: Address; given: Address | null }): T;
  /** No block holds the name, so there is nobody to pay. `lookAlike` is a warning: it may be the stranger who took a name that reads the same. Never offer it as the name that was meant. */
  free(found: { name: string; lookAlike: { kind: 'another_name_reads_the_same'; registered: string } | null }): T;
  /** The network takes no names, or its node is older than they are. */
  noNames(): T;
}

type Case = { [K in keyof NameCases<never>]: { lookup: K; with: Parameters<NameCases<never>[K]>[0] } }[keyof NameCases<never>];
const CASES = ['known', 'first', 'changed', 'free', 'noNames'] as const;

/** What a lookup found. It opens only through {@link match}, so no program can pass over a case. */
export class NameLookup {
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
  match<T>(cases: NameCases<T>): T {
    for (const name of CASES) {
      if (typeof cases?.[name] !== 'function') {
        throw new TypeError(`match needs a function for '${name}': every lookup can end in each of ${CASES.join(', ')}.`);
      }
    }
    return (cases[this.#case.lookup] as (found: unknown) => T)(this.#case.with);
  }

  /** The case and the name, for a log. It leaves out the account, which nobody may have confirmed. */
  toJSON(): object {
    const found = this.#case.with;
    return { lookup: this.#case.lookup, ...(found === undefined ? {} : { name: found.name }) };
  }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** How far behind a node may be to be told from a gateway that lies: a day of blocks of a second. */
const BEHIND = 86_400;
/** Names seen free that are kept, the newest. */
const MAX_FREE = 200;

/** What a device remembers of the names of a chain, each list the oldest first. A name can be `constructor`, so these are no objects. */
interface Memory {
  /** The account that a person confirmed, and the height of the block that registered it. */
  confirmed: Map<string, Confirmed>;
  /** The height a name was last seen free at, by its reading: whoever takes it in one way to write it takes it in each. */
  free: Map<string, number>;
}

interface Confirmed {
  account: Address;
  registeredAt: number;
}

/** What a store is busy with. A second change to it waits, since each reads and then writes. */
const BUSY = new WeakMap<SendStore, Promise<unknown>>();

/** The memory of names of a chain, in an app's store. */
export class NameMemory {
  private readonly record: string;

  constructor(
    private readonly store: SendStore,
    chainId: ChainId,
  ) {
    this.record = `cerebral-names:${chainId}`;
  }

  /** Say what a checked answer means to this device. */
  async judge(answer: NameRecord, blockMs: number): Promise<NameLookup> {
    const { name, height, account, registeredAt, txId, similar } = answer;
    return this.alone(async () => {
      const memory = await this.load();
      const kept = memory.confirmed.get(name);
      if (kept) {
        if (account === kept.account) {
          return new NameLookup({ lookup: 'known', with: { name, account } });
        }
        if (account === null && similar === null && isBehind(height, kept)) {
          throw behind(height, kept.registeredAt);
        }
        return new NameLookup({ lookup: 'changed', with: { name, kept: kept.account, given: account } });
      }
      // One account at most has a name of each reading (row NR6), and no name moves. So a confirmed name proves these false.
      const alike = nameThatReads(memory, name);
      if (alike !== undefined && similar !== alike[0]) {
        if (account === null && similar === null && isBehind(height, alike[1])) {
          throw behind(height, alike[1].registeredAt);
        }
        throw contradiction(name, 'a name that reads the same was confirmed on this device, and no two names read the same');
      }
      if (account === null || registeredAt === null || txId === null) {
        // Where one that reads the same is registered, this one is not to be had either.
        if (similar === null) {
          memory.free.delete(readingOf(name));
          memory.free.set(readingOf(name), height);
          await this.save({ ...memory, free: new Map([...memory.free].slice(-MAX_FREE)) });
        }
        return new NameLookup({ lookup: 'free', with: { name, lookAlike: similar === null ? null : { kind: 'another_name_reads_the_same', registered: similar } } });
      }
      const warnings: NameWarning[] = [];
      if ((height - registeredAt) * blockMs < WEEK_MS) {
        warnings.push({ kind: 'recent', registeredAt });
      }
      const atHeight = memory.free.get(readingOf(name));
      if (atHeight !== undefined) {
        warnings.push({ kind: 'seen_free', atHeight });
      }
      for (const known of memory.confirmed.keys()) {
        if (looksOf(known) === looksOf(name)) {
          warnings.push({ kind: 'looks_like_one_you_know', known });
        } else if (isClose(known, name)) {
          warnings.push({ kind: 'close_to_one_you_know', known });
        }
      }
      const all = [...warnings]; // the app can change the list that it gets
      const confirm = async (check: NameCheck): Promise<Address> => {
        checkClaims(check, all);
        return this.confirm(name, { account, registeredAt });
      };
      return new NameLookup({ lookup: 'first', with: { name, accountToCheck: account, warnings, registeredAt, height, txId, confirm } });
    });
  }

  /** Say what an answer without names means: a name that was confirmed here proves it false. */
  async judgeNone(name: string): Promise<NameLookup> {
    return this.alone(async () => {
      const { confirmed } = await this.load();
      const kept = confirmed.get(name);
      if (kept) {
        return new NameLookup({ lookup: 'changed', with: { name, kept: kept.account, given: null } });
      }
      if (confirmed.size > 0) {
        throw contradiction(name, 'it says that the network has no names, and one was confirmed on this device');
      }
      return new NameLookup({ lookup: 'noNames', with: undefined });
    });
  }

  private confirm(name: string, found: Confirmed): Promise<Address> {
    return this.alone(async () => {
      const memory = await this.load();
      const before = nameThatReads(memory, name);
      if (before && (before[0] !== name || before[1].account !== found.account)) {
        throw failed('name_changed', 'Another account was confirmed for this name, or for one that reads the same, meanwhile. Pay nobody, and look the name up again.');
      }
      memory.confirmed.set(name, found);
      memory.free.delete(readingOf(name));
      await this.save(memory);
      return found.account;
    });
  }

  /** Run `work` once what the store was busy with is over. */
  private alone<T>(work: () => Promise<T>): Promise<T> {
    const turn = (BUSY.get(this.store) ?? Promise.resolve()).then(work, work);
    BUSY.set(this.store, turn.catch(() => undefined));
    return turn;
  }

  private async load(): Promise<Memory> {
    const text = (await this.store.getItem(this.record)) ?? undefined;
    if (text === undefined) {
      return { confirmed: new Map(), free: new Map() };
    }
    try {
      return read(text);
    } catch (cause) {
      throw failed(
        'names_unreadable',
        `The record ${this.record} of the store does not read. The names that were confirmed are lost with it. Remove the record to begin a new one, and have each payee checked again.`,
        cause,
      );
    }
  }

  /** Write, and read back: a person must not be told that a payee is kept who is not. */
  private async save({ confirmed, free }: Memory): Promise<void> {
    const text = JSON.stringify({ confirmed: [...confirmed].map(([name, { account, registeredAt }]) => [name, account, registeredAt]), free: [...free] });
    let back: unknown;
    let cause: unknown;
    try {
      await this.store.setItem(this.record, text);
      back = await this.store.getItem(this.record);
    } catch (error) {
      cause = error;
    }
    if (back !== text) {
      throw failed('not_stored', 'The store did not keep what this device knows of names, so nothing was confirmed. Pay nobody by this name.', cause);
    }
  }
}

function read(text: string): Memory {
  const { confirmed, free } = JSON.parse(text) as { confirmed: unknown[][]; free: unknown[][] };
  const height = (value: unknown): number => {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new Error('no height');
    }
    return value as number;
  };
  const named = (name: unknown): string => {
    // By its form alone: a rule that a later version adds must not cost a person every payee that they confirmed.
    if (!isNameForm(name)) {
      throw new Error('no name');
    }
    return name;
  };
  const accounts = confirmed.map(([name, account, at]) => {
    decodeAddress(account as Address, 'account');
    return [named(name), { account: account as Address, registeredAt: height(at) }] as const;
  });
  const memory = { confirmed: new Map(accounts), free: new Map(free.map(([name, at]) => [readingOf(named(name)), height(at)] as const)) };
  if (memory.confirmed.size !== confirmed.length) {
    throw new Error('a name with two accounts');
  }
  return memory;
}

/** The confirmed name that reads as `name` does, itself included. */
function nameThatReads({ confirmed }: Memory, name: string): [string, Confirmed] | undefined {
  return [...confirmed].find(([one]) => readingOf(one) === readingOf(name));
}

/** Whether a node that knows no such name may be from before its block. Further back it is no node to go by, and a false height must not make every later node one that is behind. */
const isBehind = (height: number, { registeredAt }: Confirmed): boolean => height < registeredAt && registeredAt - height <= BEHIND;

function checkClaims(check: NameCheck | undefined, warnings: readonly NameWarning[]): void {
  const { comparedWithPayee, warningsShown } = check ?? ({} as Partial<NameCheck>);
  if (comparedWithPayee !== 'in_person' && comparedWithPayee !== 'channel_known_before') {
    throw failed('not_compared', "comparedWithPayee must be 'in_person' or 'channel_known_before': have the person compare the whole account with the payee first. Anybody can take a name.");
  }
  const shown = Array.isArray(warningsShown) ? (warningsShown as NameWarning[]) : [];
  const about = (one: NameWarning): string => `${one?.kind} ${'known' in one ? one.known : ''}`;
  if (!Array.isArray(warningsShown) || !warnings.every((one) => shown.some((other) => about(other) === about(one)))) {
    throw failed('warnings_not_shown', 'warningsShown must hold each warning that the lookup gave, once the person has seen it.');
  }
}

function contradiction(name: string, what: string): CerebralError {
  return badAnswer(`/v1/names/${name}`, what, 'contradicts_confirmed_name');
}

function behind(height: number, known: number): CerebralError {
  return new CerebralError(
    CerebralErrorCode.BadAnswer,
    `The gateway's node is at height ${height}, before the block ${known} that registered this name. Ask again later, or ask another gateway.`,
    { details: { reason: 'node_behind' } },
  );
}

function failed(reason: string, message: string, cause?: unknown): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { cause, details: { reason } });
}
