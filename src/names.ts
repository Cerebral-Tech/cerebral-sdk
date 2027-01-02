/**
 * The name of an account: what it may hold, by rows NR1 to NR4 of ADR-011, and
 * how it reads. Rows NR5 (`account_has_name`) and NR6 (`name_taken`) need the
 * chain, so they stay the node's to judge.
 */

import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { parseHex32 } from './intent.js';
import { RULE_REASONS } from './node.generated.js';
import type { Hex } from './types.js';

/**
 * What a person must read before they register a name. Show it, in their own
 * language, beside the field and before the button. It cannot be made up for
 * later: a block is public and permanent.
 */
export const HANDLE_RULE =
  'A name is public and permanent. It leads to every payment of this account, past and future. Nobody can change or remove it. Never use a legal name, a birth date, a phone number or an identity number, nor the name or brand of someone else.';

/** Why no account can take a name: rows NR1 to NR4, in the order in which they are checked. */
export type NameRefusalReason = (typeof RULE_REASONS)['NR1' | 'NR2' | 'NR3' | 'NR4'];

/** Bytes a name takes in a transaction, the zeros after it included. */
const NAME_BYTES = 32;

/** The form of a name alone, row NR1. An answer is held to this and to no other row. */
export const isNameForm = (value: unknown): value is string => typeof value === 'string' && value.length <= NAME_BYTES && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value);

/** How a name reads to the chain, which gives one reading to one account: no hyphens, `0` as `o` and `1` as `l`. */
export const readingOf = (name: string): string => name.replace(/-/g, '').replace(/0/g, 'o').replace(/1/g, 'l');

/** How a name looks to a person in a hurry (rule NW5). The chain takes two names that look alike, so a wallet warns. */
export const looksOf = (name: string): string =>
  readingOf(name).replace(/i/g, 'l').replace(/5/g, 's').replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd');

/** From how many letters on a name is long enough that one like it is no chance. */
const LONG = 6;

/** Whether one name is in the other, or differs by one letter or by two that changed places. Short names are not close to any. */
export const isClose = (one: string, other: string): boolean => [readingOf, looksOf].some((form) => isNear(form(one), form(other)));

function isNear(one: string, other: string): boolean {
  const [short, long] = one.length <= other.length ? [one, other] : [other, one];
  if (short.length < LONG) {
    return false;
  }
  if (long.includes(short)) {
    return true;
  }
  let at = 0;
  while (short[at] === long[at]) {
    at += 1;
  }
  if (short.length < long.length) {
    return short.slice(at) === long.slice(at + 1);
  }
  const swapped = short[at] === long[at + 1] && short[at + 1] === long[at];
  return short.slice(at + 1) === long.slice(at + 1) || (swapped && short.slice(at + 2) === long.slice(at + 2));
}

/**
 * Check that an account could take a name, as a person types it. It asks no
 * network, so it does not say whether the name is free.
 *
 * It cannot tell a person's name from a handle. Show {@link HANDLE_RULE}.
 *
 * @throws {CerebralError} `invalid_argument` with a {@link NameRefusalReason}, which is the node's. The message does not hold the name.
 */
export function checkName(name: string): void {
  if (!isNameForm(name)) {
    throw refusal('NR1', 'a name is 1 to 32 characters of a to z, 0 to 9 and the hyphen, with no hyphen first, last or beside another');
  }
  if (!/[a-z]/.test(name)) {
    throw refusal('NR2', 'a name holds a letter');
  }
  if (/^[0-9]/.test(name)) {
    throw refusal('NR3', 'a name begins with a letter');
  }
  const digits = name.replace(/[^0-9]/g, '').length;
  if (digits > 4) {
    throw refusal('NR4', 'a name holds four digits at most, so that it is no phone number, date or identity number');
  }
  const bare = name.replace(/-/g, '');
  if (digits > 0 && (/^[0-9a-f]{8,}$/.test(bare) || /^o[ol][0-9a-fol]*$/.test(readingOf(name)))) {
    throw refusal('NR4', 'a name with a digit in it must not read as a part of an account');
  }
}

/** The bytes of a name in a transaction, in hex. */
export function nameToHex(name: string): Hex {
  checkName(name);
  const bytes = new Uint8Array(NAME_BYTES);
  bytes.set(Array.from(name, (letter) => letter.charCodeAt(0)));
  return bytesToHex(bytes);
}

/**
 * The name in the `name` of a `NameRegister` body, which is hex.
 *
 * @throws {CerebralError} `invalid_argument`, as {@link checkName}, for bytes that are no name.
 */
export function nameFromHex(hex: Hex): string {
  const bytes = hexToBytes(parseHex32(hex, 'name'));
  const end = bytes.indexOf(0);
  const text = end < 0 ? bytes : bytes.subarray(0, end);
  // What follows the first zero must be zeros, and a name is ASCII: any other byte is refused as a letter that no name has.
  const name = bytes.subarray(text.length).some((byte) => byte !== 0) ? '' : String.fromCharCode(...text);
  checkName(name);
  return name;
}

function refusal(rule: 'NR1' | 'NR2' | 'NR3' | 'NR4', what: string): CerebralError {
  const reason = RULE_REASONS[rule];
  return new CerebralError(CerebralErrorCode.InvalidArgument, `No account can take this name: ${what} (ADR-011 rule ${rule}).`, { details: { reason } });
}
