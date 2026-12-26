/**
 * Domain-separated hashing, matching `cerebral_crypto::domain_hash`.
 *
 * Every Cerebral hash and signature input is `SHA-256(tag || 0x00 || bytes)`.
 * The `0x00` separator keeps two different `(tag, bytes)` pairs from
 * concatenating to the same input.
 */

import { sha256 } from '@noble/hashes/sha2';

const utf8 = new TextEncoder();

/**
 * Domain tags the SDK hashes under. Values mirror `cerebral_crypto::DomainTag`
 * on the node side and never change once assigned.
 */
export const HashTag = {
  /** Transaction id and signing preimage (ADR-011). */
  Transaction: 'cerebral:tx:v2',
  /** Salted payment reference (ADR-011, rule PD3). */
  Reference: 'cerebral:reference:v1',
  /** Chain identifier: the hash of a network's genesis bytes (ADR-010, genesis and membership file). */
  Genesis: 'cerebral:genesis:v1',
  /** Block hash: the hash of a block's encoding (ADR-010). */
  Block: 'cerebral:block:v1',
  /** Consensus envelope v2, which a validator signs, its commit of a block among them (ADR-010). */
  Envelope: 'cerebral:envelope:v2',
} as const;

/**
 * Hash `bytes` under a domain tag: `SHA-256(tag || 0x00 || bytes)`.
 *
 * @param tag   The domain tag, an ASCII string such as `cerebral:tx:v2`.
 * @param bytes The bytes to hash.
 * @returns The 32-byte digest.
 */
export function domainHash(tag: string, bytes: Uint8Array): Uint8Array {
  const tagBytes = utf8.encode(tag);
  const input = new Uint8Array(tagBytes.length + 1 + bytes.length);
  input.set(tagBytes, 0);
  input[tagBytes.length] = 0;
  input.set(bytes, tagBytes.length + 1);
  return sha256(input);
}

/** UTF-8 bytes of a string. */
export function utf8Bytes(text: string): Uint8Array {
  return utf8.encode(text);
}
