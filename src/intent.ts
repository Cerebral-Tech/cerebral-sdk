/**
 * Checks of the values an app passes in, for the modules that take them. An
 * error names the field and its rule and never holds the value, which may be
 * what a user typed: messages reach logs. Internal: the package does not export
 * this module.
 */

import { U128_MAX, U64_MAX, bytesToHex, decodeAddress, fixedBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type { Address, Balance, ChainId, Hex } from './types.js';

/** The all-zero chain identifier, a placeholder rather than a network. */
export const ZERO_CHAIN_ID = '00'.repeat(32);

/** Normalise a chain identifier, refusing a wrong length and the all-zero value. */
export function checkChainId(chainId: ChainId, label: string): ChainId {
  const normalised = parseHex32(chainId, label);
  if (normalised === ZERO_CHAIN_ID) {
    throw CerebralError.invalidArgument(
      `${label} is all zero, a placeholder rather than a network. Set it to the chain identifier of the network (the hash of its genesis file).`,
    );
  }
  return normalised;
}

/**
 * An address, an encoded account of either scheme, in lower case with no prefix. A name in its place gets words that
 * lead to the lookup, since a payer signs an account and never a name (row ND4 of ADR-011).
 */
export function parseAccount(value: Address, label: string): Address {
  if (typeof value === 'string' && value.length <= 32 && /^[a-z][a-z0-9-]*$/.test(value)) {
    throw new CerebralError(
      CerebralErrorCode.InvalidArgument,
      `${label} must be an account, and this reads as a name. Nothing is signed for a name: look it up with getName of GatewayClient, have the person check the account, and pass that account.`,
      { details: { reason: 'name_in_place_of_account' } },
    );
  }
  return bytesToHex(decodeAddress(value, label));
}

/** 32 bytes of hex, such as a transaction id, in lower case with no prefix. */
export function parseHex32(value: Hex, label: string): Hex {
  return bytesToHex(fixedBytes(value, 32, label));
}

/** An amount, a decimal string from 0 to the `u128` maximum. */
export function parseAmount(value: Balance, label: string): bigint {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw CerebralError.invalidArgument(`${label} must be a non-negative decimal integer string.`);
  }
  const amount = BigInt(value);
  if (amount > U128_MAX) {
    throw CerebralError.invalidArgument(`${label} exceeds its maximum of ${U128_MAX.toString()}.`);
  }
  return amount;
}

/** A nonce, a height or a count of blocks, from 0 to the `u64` maximum. */
export function parseU64(value: number | bigint, label: string): bigint {
  const count = Number.isSafeInteger(value) ? BigInt(value) : value;
  if (typeof count !== 'bigint' || count < 0n || count > U64_MAX) {
    throw CerebralError.invalidArgument(
      `${label} must be an integer from 0 to ${U64_MAX.toString()}; pass one above 2^53 - 1 as a bigint.`,
    );
  }
  return count;
}
