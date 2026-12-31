/**
 * A lookup of a name, and what a device remembers of names.
 *
 * The rules for a wallet (NW1 to NW8 of ADR-011) are in the shape of the
 * result: the account of a name comes only with what its payer must know, and
 * a payer who never confirmed it gets it from `confirm` alone.
 */

import { decodeAddress } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type { NameRecord } from './gateway.generated.js';
import { checkName, looksOf } from './names.js';
import type { SendStore } from './send.js';
import type { Address, ChainId, Hex } from './types.js';

/** What stands against a name that is looked up for the first time. Show each. */
export type NameWarning =
  /** It was registered less than seven days ago. */
  | { kind: 'recent'; registeredAt: number }
  /** This device saw it free before, at this height. A stranger who saw that lookup may have taken it. */
  | { kind: 'seen_free'; atHeight: number }
  /** It looks like a name that was confirmed here, and is another. */
  | { kind: 'looks_like_one_you_know'; known: string };

/** Each of these needs a function in {@link NameLookup.match}. */
export interface NameCases<T> {
  /** The person confirmed this name before, and the chain still gives the same account. Pay `account`, and show it beside the name. */
  known(payee: { name: string; account: Address }): T;
  /**
   * A block holds the name, and nobody confirmed it on this device. Show the `warnings` and `accountToCheck`, and have
   * the person compare it with the payee another way: in person, or over a channel that they knew before. Call `confirm`
   * once they have. It keeps the account with the name, and gives the account to pay.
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
     * @throws {CerebralError} `invalid_argument` with the reason `not_stored` when the memory did not keep it, or
     *   `name_changed` when another account was confirmed for the name meanwhile. Pay nobody then.
     */
    confirm(): Promise<Address>;
  }): T;
  /** The chain gives another account than the one that was confirmed, or none. No name moves, so the answer is false. Pay nobody, and ask another gateway. */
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
/** Names seen free that are kept, the newest. */
const MAX_FREE = 200;

/** What a device remembers of the names of a chain, each list the oldest first. A name can be `constructor`, so these are no objects. */
interface Memory {
  /** The account that a person confirmed, and the height it was confirmed at. */
  confirmed: Map<string, { account: Address; height: number }>;
  /** The height a name was last seen free at. */
  free: Map<string, number>;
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
        if (account === null && height < kept.height) {
          throw behind(height, kept.height);
        }
        return new NameLookup({ lookup: 'changed', with: { name, kept: kept.account, given: account } });
      }
      if (account === null || registeredAt === null || txId === null) {
        memory.free.delete(name);
        memory.free.set(name, height);
        await this.save({ ...memory, free: new Map([...memory.free].slice(-MAX_FREE)) });
        return new NameLookup({ lookup: 'free', with: { name, lookAlike: similar === null ? null : { kind: 'another_name_reads_the_same', registered: similar } } });
      }
      const warnings: NameWarning[] = [];
      if ((height - registeredAt) * blockMs < WEEK_MS) {
        warnings.push({ kind: 'recent', registeredAt });
      }
      const atHeight = memory.free.get(name);
      if (atHeight !== undefined) {
        warnings.push({ kind: 'seen_free', atHeight });
      }
      for (const known of memory.confirmed.keys()) {
        if (looksOf(known) === looksOf(name)) {
          warnings.push({ kind: 'looks_like_one_you_know', known });
        }
      }
      const confirm = (): Promise<Address> => this.confirm(name, account, height);
      return new NameLookup({ lookup: 'first', with: { name, accountToCheck: account, warnings, registeredAt, height, txId, confirm } });
    });
  }

  private confirm(name: string, account: Address, height: number): Promise<Address> {
    return this.alone(async () => {
      const memory = await this.load();
      const before = memory.confirmed.get(name);
      if (before && before.account !== account) {
        throw failed('name_changed', 'Another account was confirmed for this name meanwhile. Pay nobody, and look the name up again.');
      }
      memory.confirmed.set(name, { account, height });
      memory.free.delete(name);
      await this.save(memory);
      return account;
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
    const text = JSON.stringify({ confirmed: [...confirmed].map(([name, { account, height }]) => [name, account, height]), free: [...free] });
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
    checkName(name as string);
    return name as string;
  };
  const accounts = confirmed.map(([name, account, at]) => {
    decodeAddress(account as Address, 'account');
    return [named(name), { account: account as Address, height: height(at) }] as const;
  });
  const memory = { confirmed: new Map(accounts), free: new Map(free.map(([name, at]) => [named(name), height(at)] as const)) };
  if (memory.confirmed.size !== confirmed.length) {
    throw new Error('a name with two accounts');
  }
  return memory;
}

function behind(height: number, known: number): CerebralError {
  return new CerebralError(
    CerebralErrorCode.BadAnswer,
    `The gateway's node is at height ${height}, before the height ${known} at which this name was confirmed. Ask again later, or ask another gateway.`,
    { details: { reason: 'node_behind' } },
  );
}

function failed(reason: string, message: string, cause?: unknown): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { cause, details: { reason } });
}
