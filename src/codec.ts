/**
 * Byte-level codec shared by every Cerebral wire type the SDK handles.
 *
 * The layout rules mirror `cerebral_consensus_core::codec` in cerebral-node
 * (ADR-010, format revision):
 *
 * - Integers are fixed-width little-endian.
 * - A fixed array (a digest, a reference) is its raw bytes.
 * - A byte string is its `u64` length, then its bytes; a list is its `u64`
 *   count, then its items.
 * - A public key or a signature is a one-byte scheme, then the key or the
 *   64 signature bytes. Scheme 0 is Ed25519. Scheme 1 (ECDSA P-256) is
 *   assigned and refused, and every other scheme value is unknown and refused.
 *
 * The {@link Reader} is strict: it never reads past the end of its input and
 * names the field it was reading when it fails. Callers that decode a whole
 * value check {@link Reader.finish} so trailing bytes are refused.
 *
 * This module never touches private-key material; it only moves public bytes.
 */

import { CerebralError } from './errors.js';
import type { Hex } from './types.js';

/** Scheme byte of an Ed25519 key or signature. */
export const SCHEME_ED25519 = 0;
/**
 * Scheme byte of an ECDSA P-256 key or signature. Assigned, and refused before
 * every key and signature this SDK reads, as cerebral-node refuses it in every
 * account field at the commit `node.generated.ts` names, whether or not its
 * genesis file enables it.
 */
export const SCHEME_P256 = 1;
/** Bytes of an encoded Ed25519 account: the scheme byte then the 32-byte public key. */
export const ACCOUNT_BYTES = 33;
/** Bytes of an encoded Ed25519 signature: the scheme byte then 64 bytes. */
export const SIGNATURE_BYTES = 65;

const KEY_BYTES = 32;
const RAW_SIGNATURE_BYTES = 64;
const HEX_RE = /^[0-9a-f]*$/;

/** Largest value of a `u64`. */
export const U64_MAX = (1n << 64n) - 1n;
/** Largest value of a `u128`. */
export const U128_MAX = (1n << 128n) - 1n;

/**
 * Normalise a hex string: strip an optional `0x` prefix and lower-case it.
 *
 * @param hex   The hex string to normalise.
 * @param label Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the value is not even-length hex.
 */
export function normaliseHex(hex: Hex, label = 'value'): Hex {
  if (typeof hex !== 'string') {
    throw CerebralError.invalidArgument(`${label} must be a hex string; got ${typeof hex}.`);
  }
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
 * Decode hex that must hold exactly `length` bytes.
 *
 * @param hex    The hex string.
 * @param length Required byte length.
 * @param label  Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the value is not hex of that length.
 */
export function fixedBytes(hex: Hex, length: number, label: string): Uint8Array {
  const bytes = hexToBytes(hex, label);
  if (bytes.length !== length) {
    throw CerebralError.invalidArgument(
      `${label} must be a ${length}-byte hex string (${length * 2} hex digits); got ${bytes.length} bytes.`,
    );
  }
  return bytes;
}

/**
 * Decode a hex address and assert it is exactly 32 bytes.
 *
 * An address is the Ed25519 public key of the account. On the wire it is
 * preceded by its scheme byte, which the encoder adds.
 *
 * @param hex   The address hex.
 * @param label Field name used in error messages.
 * @throws {CerebralError} `invalid_argument` if the address is not 32 bytes.
 */
export function decodeAddress(hex: Hex, label: string): Uint8Array {
  return fixedBytes(hex, KEY_BYTES, label);
}

/**
 * Check an unsigned integer against its width.
 *
 * @throws {CerebralError} `invalid_argument` if the value is not a bigint in `[0, max]`.
 */
export function checkUnsigned(value: bigint, max: bigint, label: string): bigint {
  if (typeof value !== 'bigint') {
    throw CerebralError.invalidArgument(`${label} must be a bigint; got ${typeof value}.`);
  }
  if (value < 0n || value > max) {
    throw CerebralError.invalidArgument(
      `${label} must be between 0 and ${max.toString()}.`,
    );
  }
  return value;
}

/** Why a {@link Reader} refused its input. Carried as the error's `reason` detail. */
export type DecodeFailure = 'truncated' | 'scheme_disabled' | 'scheme_unknown' | 'trailing_bytes' | 'version' | 'count';

/** Error raised by a {@link Reader}. Callers map it to the refusal reason of their type. */
export class DecodeError extends Error {
  /**
   * @param failure What went wrong.
   * @param what    The field being read.
   * @param detail  What was wrong with it, where the failure alone does not say.
   */
  constructor(
    readonly failure: DecodeFailure,
    readonly what: string,
    detail = `${failure} while reading ${what}`,
  ) {
    super(detail);
    this.name = 'DecodeError';
    Object.setPrototypeOf(this, DecodeError.prototype);
  }
}

/** Appends fields in the node's layout. */
export class Writer {
  private readonly parts: number[] = [];

  /** One byte. */
  u8(value: number): void {
    this.uint(BigInt(value), 1, 0xffn);
  }

  /** A little-endian `u16`. */
  u16(value: number): void {
    this.uint(BigInt(value), 2, 0xffffn);
  }

  /** A little-endian `u32`. */
  u32(value: number): void {
    if (!Number.isInteger(value)) {
      throw new RangeError(`value ${value} is not an integer`);
    }
    this.uint(BigInt(value), 4, 0xffffffffn);
  }

  /** A little-endian `u64`. */
  u64(value: bigint): void {
    this.uint(value, 8, U64_MAX);
  }

  /** A little-endian `u128`. */
  u128(value: bigint): void {
    this.uint(value, 16, U128_MAX);
  }

  /** Raw bytes with no length prefix. */
  raw(bytes: Uint8Array): void {
    for (const b of bytes) {
      this.parts.push(b);
    }
  }

  /** An Ed25519 public key behind its scheme byte. */
  ed25519Key(key: Uint8Array): void {
    if (key.length !== KEY_BYTES) {
      throw new RangeError(`an Ed25519 key has ${KEY_BYTES} bytes, got ${key.length}`);
    }
    this.u8(SCHEME_ED25519);
    this.raw(key);
  }

  /** An Ed25519 signature behind its scheme byte. */
  ed25519Signature(signature: Uint8Array): void {
    if (signature.length !== RAW_SIGNATURE_BYTES) {
      throw new RangeError(
        `an Ed25519 signature has ${RAW_SIGNATURE_BYTES} bytes, got ${signature.length}`,
      );
    }
    this.u8(SCHEME_ED25519);
    this.raw(signature);
  }

  /** The bytes written so far. */
  bytes(): Uint8Array {
    return Uint8Array.from(this.parts);
  }

  private uint(value: bigint, width: number, max: bigint): void {
    if (value < 0n || value > max) {
      throw new RangeError(`value ${value.toString()} does not fit ${width} bytes`);
    }
    let rest = value;
    for (let i = 0; i < width; i++) {
      this.parts.push(Number(rest & 0xffn));
      rest >>= 8n;
    }
  }
}

/** Reads fields in the node's layout, refusing to read past the end. */
export class Reader {
  private offset = 0;

  /** @param input The bytes to read. */
  constructor(private readonly input: Uint8Array) {}

  /** Bytes not yet read. */
  remaining(): number {
    return this.input.length - this.offset;
  }

  /** The next `n` bytes, or as many as remain, without reading them. */
  peek(n: number): Uint8Array {
    return this.input.slice(this.offset, this.offset + n);
  }

  /** `n` bytes. */
  take(n: number, what: string): Uint8Array {
    if (n > this.remaining()) {
      throw new DecodeError('truncated', what);
    }
    const out = this.input.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  /** One byte. */
  u8(what: string): number {
    return this.take(1, what)[0] as number;
  }

  /** A little-endian `u16`. */
  u16(what: string): number {
    return Number(this.uint(2, what));
  }

  /** A little-endian `u32`. */
  u32(what: string): number {
    return Number(this.uint(4, what));
  }

  /** A little-endian `u64`. */
  u64(what: string): bigint {
    return this.uint(8, what);
  }

  /** A little-endian `u128`. */
  u128(what: string): bigint {
    return this.uint(16, what);
  }

  /** A version field, a `u16` that must equal `expected`. */
  version(expected: number, what: string): void {
    const got = this.u16(what);
    if (got !== expected) {
      throw new DecodeError('version', what, `${what} ${got} is not ${expected}`);
    }
  }

  /**
   * The count of a list of at most `max` items, each at least `minItem` bytes
   * long. It is checked against the bytes that remain before any item is read,
   * so a forged count makes a reader do no work.
   */
  lenPrefix(max: number, minItem: number, what: string): number {
    const count = this.u64(what);
    if (count > BigInt(max)) {
      throw new DecodeError('count', what, `${what}: a count of ${count} is over the limit of ${max}`);
    }
    if (count * BigInt(minItem) > BigInt(this.remaining())) {
      throw new DecodeError('count', what, `${what}: a count of ${count} is more than the remaining ${this.remaining()} bytes can hold`);
    }
    return Number(count);
  }

  /** A byte string of at most `max` bytes. */
  varBytes(max: number, what: string): Uint8Array {
    return this.take(this.lenPrefix(max, 1, what), what);
  }

  /** A list of at most `max` items, each at least `minItem` bytes long and read by `item`, which is given its position. */
  seq<T>(max: number, minItem: number, what: string, item: (index: number) => T): T[] {
    const items: T[] = [];
    for (let left = this.lenPrefix(max, minItem, what); left > 0; left--) {
      items.push(item(items.length));
    }
    return items;
  }

  /** An Ed25519 public key behind its scheme byte. */
  ed25519Key(what: string): Uint8Array {
    this.scheme(what);
    return this.take(KEY_BYTES, what);
  }

  /** An Ed25519 signature behind its scheme byte. */
  ed25519Signature(what: string): Uint8Array {
    this.scheme(what);
    return this.take(RAW_SIGNATURE_BYTES, what);
  }

  /** Refuse trailing bytes. */
  finish(what: string): void {
    if (this.remaining() !== 0) {
      throw new DecodeError('trailing_bytes', what);
    }
  }

  private scheme(what: string): void {
    const scheme = this.u8(what);
    if (scheme === SCHEME_ED25519) {
      return;
    }
    throw new DecodeError(scheme === SCHEME_P256 ? 'scheme_disabled' : 'scheme_unknown', what);
  }

  private uint(width: number, what: string): bigint {
    const bytes = this.take(width, what);
    let value = 0n;
    for (let i = width - 1; i >= 0; i--) {
      value = (value << 8n) | BigInt(bytes[i] as number);
    }
    return value;
  }
}
