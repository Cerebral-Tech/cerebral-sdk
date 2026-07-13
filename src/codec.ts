/**
 * Deterministic encoding of the Cerebral transfer wire format.
 *
 * The node accepts a transfer as the hex-encoded canonical bincode of a
 * `SignedTransfer` (fixed-int, little-endian). This module reproduces that
 * encoding in pure TypeScript with no dependencies. The layout is public
 * (ADR-001) and mirrors `cerebral-state::canonical_transfer_bytes` and the
 * `SignedTransfer` struct on the node side:
 *
 * ```text
 * Transfer        = from[32] || to[32] || amount(u128 LE, 16) || nonce(u64 LE, 8)   // 88 bytes
 * SignedTransfer  = Transfer(88) || signer[32] || signature[64]                     // 184 bytes
 * ```
 *
 * The signature itself is produced by the enclave. This module never touches
 * private-key material; it only concatenates public bytes.
 */

import { CerebralError } from './errors.js';
import type { Hex, TransferIntent } from './types.js';

const ADDRESS_BYTES = 32;
const SIGNATURE_BYTES = 64;
const CANONICAL_TRANSFER_BYTES = 88;
const U128_MAX = (1n << 128n) - 1n;
const U64_MAX = (1n << 64n) - 1n;
const HEX_RE = /^[0-9a-f]*$/;
const DECIMAL_RE = /^[0-9]+$/;

/**
 * Normalise a hex string: strip an optional `0x` prefix and lower-case it.
 *
 * @param hex   The hex string to normalise.
 * @param label Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the value is not even-length hex.
 */
export function normaliseHex(hex: Hex, label = 'value'): Hex {
  const stripped = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  const lower = stripped.toLowerCase();
  if (lower.length % 2 !== 0) {
    throw CerebralError.invalidArgument(
      `${label} must have an even number of hex digits; got ${lower.length} digits.`,
    );
  }
  if (!HEX_RE.test(lower)) {
    throw CerebralError.invalidArgument(
      `${label} must be a hex string (characters 0-9, a-f, optional 0x prefix).`,
    );
  }
  return lower;
}

/**
 * Decode a hex string to bytes.
 *
 * @param hex   The hex string to decode.
 * @param label Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the value is not valid hex.
 */
export function hexToBytes(hex: Hex, label = 'value'): Uint8Array {
  const normalised = normaliseHex(hex, label);
  const out = new Uint8Array(normalised.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(normalised.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Encode bytes as a lower-case hex string with no `0x` prefix. */
export function bytesToHex(bytes: Uint8Array): Hex {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Decode a hex address and assert it is exactly 32 bytes.
 *
 * @param hex   The address hex.
 * @param label Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the address is not 32 bytes.
 */
export function decodeAddress(hex: Hex, label: string): Uint8Array {
  const bytes = hexToBytes(hex, label);
  if (bytes.length !== ADDRESS_BYTES) {
    throw CerebralError.invalidArgument(
      `${label} must be a ${ADDRESS_BYTES}-byte hex string (${ADDRESS_BYTES * 2} hex digits); got ${bytes.length} bytes.`,
    );
  }
  return bytes;
}

/**
 * Parse a decimal string into a BigInt within an inclusive range.
 *
 * @param value The decimal string.
 * @param max   Inclusive upper bound.
 * @param label Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the value is not a decimal integer in range.
 */
function parseUnsigned(value: string, max: bigint, label: string): bigint {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) {
    throw CerebralError.invalidArgument(
      `${label} must be a non-negative decimal integer string; got ${JSON.stringify(value)}.`,
    );
  }
  const parsed = BigInt(value);
  if (parsed > max) {
    throw CerebralError.invalidArgument(`${label} exceeds its maximum of ${max.toString()}.`);
  }
  return parsed;
}

/** Encode a BigInt as little-endian bytes of the given width. */
function toLeBytes(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let remaining = value;
  for (let i = 0; i < width; i++) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return out;
}

/**
 * Produce the canonical transfer bytes the enclave signs under
 * {@link import('./types.js').DomainTag.Transfer}.
 *
 * Matches `cerebral-state::canonical_transfer_bytes`: 88 bytes of
 * `from || to || amount(u128 LE) || nonce(u64 LE)`.
 *
 * @param intent The transfer to encode.
 * @returns The 88-byte canonical encoding.
 * @throws {CerebralError} `invalid_argument` if any field is out of range.
 */
export function canonicalTransferBytes(intent: TransferIntent): Uint8Array {
  const from = decodeAddress(intent.from, 'from');
  const to = decodeAddress(intent.to, 'to');
  const amount = parseUnsigned(intent.amount, U128_MAX, 'amount');
  const nonce = parseUnsigned(nonceToString(intent.nonce), U64_MAX, 'nonce');

  const out = new Uint8Array(CANONICAL_TRANSFER_BYTES);
  out.set(from, 0);
  out.set(to, 32);
  out.set(toLeBytes(amount, 16), 64);
  out.set(toLeBytes(nonce, 8), 80);
  return out;
}

/** Convert a nonce number to a decimal string, rejecting non-integers up front. */
function nonceToString(nonce: number): string {
  if (!Number.isInteger(nonce) || nonce < 0) {
    throw CerebralError.invalidArgument(
      `nonce must be a non-negative integer; got ${JSON.stringify(nonce)}.`,
    );
  }
  return nonce.toString();
}

/** Inputs to {@link encodeSignedTransfer}. */
export interface EncodeSignedTransferArgs {
  /** The transfer being authorised. */
  intent: TransferIntent;
  /** Signer address (32-byte hex) returned by the enclave. */
  signer: Hex;
  /** ed25519 signature (64-byte hex) returned by the enclave. */
  signature: Hex;
}

/**
 * Encode a signed transfer into the 184-byte canonical form the node accepts.
 *
 * Matches the bincode layout of `cerebral-state::SignedTransfer`:
 * `Transfer(88) || signer(32) || signature(64)`.
 *
 * @param args Transfer intent plus the enclave-produced signer and signature.
 * @returns The 184-byte canonical encoding.
 * @throws {CerebralError} `invalid_argument` if the signer or signature is the wrong length.
 */
export function encodeSignedTransfer(args: EncodeSignedTransferArgs): Uint8Array {
  const transfer = canonicalTransferBytes(args.intent);
  const signer = decodeAddress(args.signer, 'signer');
  const signature = hexToBytes(args.signature, 'signature');
  if (signature.length !== SIGNATURE_BYTES) {
    throw CerebralError.invalidArgument(
      `signature must be a ${SIGNATURE_BYTES}-byte hex string (${SIGNATURE_BYTES * 2} hex digits); got ${signature.length} bytes.`,
    );
  }

  const out = new Uint8Array(transfer.length + ADDRESS_BYTES + SIGNATURE_BYTES);
  out.set(transfer, 0);
  out.set(signer, transfer.length);
  out.set(signature, transfer.length + ADDRESS_BYTES);
  return out;
}
