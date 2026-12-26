/**
 * Signed transactions of cerebral-node ADR-011: one layout with a kind tag.
 *
 * ```text
 * version u16 = 2, chain_id [32], kind u8, signer (scheme u8, key [32]),
 * nonce u64, body (per kind, fixed length), signature (scheme u8, 64 bytes)
 * ```
 *
 * The signer signs the bytes before the signature under the domain tag
 * `cerebral:tx:v2` (the enclave hashes `tag || 0x00 || bytes` and signs the
 * digest), and that digest is the transaction id. Every kind has one fixed
 * length, so the decoder knows the length from the kind byte alone.
 *
 * This module mirrors `cerebral-state/src/tx.rs` byte for byte and is checked
 * against the node's golden vectors in `vectors/node/transactions.json`.
 * Every assigned kind encodes and decodes. A node built from the commit
 * `node.generated.ts` names applies every kind but the two reserved ones, once
 * the genesis file of its network enables it.
 */

import {
  ACCOUNT_BYTES,
  DecodeError,
  Reader,
  SCHEME_ED25519,
  SCHEME_P256,
  SIGNATURE_BYTES,
  U128_MAX,
  U64_MAX,
  Writer,
  bytesToHex,
  checkUnsigned,
  fixedBytes,
  hexToBytes,
} from './codec.js';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToNumberLE, concatBytes, equalBytes } from '@noble/curves/utils';
import { sha512 } from '@noble/hashes/sha2';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { HashTag, domainHash, utf8Bytes } from './hash.js';
import type { Address, Hex, SignedTransaction } from './types.js';

/** Transaction layout version. */
export const TX_VERSION = 2;

/** Bytes of the header: version, chain id, kind, signer, nonce. */
export const TX_HEADER_BYTES = 2 + 32 + 1 + ACCOUNT_BYTES + 8;

/** Offset of the kind byte. */
export const TX_KIND_OFFSET = 34;

/**
 * Kind tags of ADR-011. A tag is never renumbered or reused. `IdentityAttest`
 * and `NameRegister` are reserved: they encode, and no genesis file enables
 * them yet.
 */
export const TxKind = {
  InstantPayment: 0x01,
  Refund: 0x02,
  ProtectedPayment: 0x10,
  ReversalRequest: 0x11,
  ReversalAccept: 0x12,
  ReversalRefuse: 0x13,
  DisputeResolve: 0x14,
  MandateCreate: 0x20,
  MandateCollect: 0x21,
  MandateCancel: 0x22,
  IdentityAttest: 0x30,
  NameRegister: 0x40,
} as const;

/** Name of a transaction kind. */
export type TxKindName = keyof typeof TxKind;

/** Body of an `InstantPayment` (0x01): a payment final at commit. */
export interface InstantPaymentBody {
  type: 'InstantPayment';
  /** Recipient address. */
  to: Address;
  /** Amount in the smallest unit. */
  amount: bigint;
  /** 32-byte opaque reference; all zero for none. */
  reference: Hex;
}

/** Body of a `Refund` (0x02) of an earlier payment by its receiver. */
export interface RefundBody {
  type: 'Refund';
  paymentId: Hex;
  to: Address;
  amount: bigint;
  reference: Hex;
}

/** Body of a `ProtectedPayment` (0x10), held for a window the sender picks. */
export interface ProtectedPaymentBody {
  type: 'ProtectedPayment';
  to: Address;
  amount: bigint;
  windowBlocks: bigint;
  reference: Hex;
}

/** Body of a `ReversalRequest` (0x11). */
export interface ReversalRequestBody {
  type: 'ReversalRequest';
  paymentId: Hex;
  reference: Hex;
}

/** Body of a `ReversalAccept` (0x12). */
export interface ReversalAcceptBody {
  type: 'ReversalAccept';
  paymentId: Hex;
}

/** Body of a `ReversalRefuse` (0x13). */
export interface ReversalRefuseBody {
  type: 'ReversalRefuse';
  paymentId: Hex;
  reference: Hex;
}

/** Body of a `DisputeResolve` (0x14). */
export interface DisputeResolveBody {
  type: 'DisputeResolve';
  paymentId: Hex;
  amountToSender: bigint;
  reference: Hex;
}

/** Body of a `MandateCreate` (0x20), a debit-order mandate. */
export interface MandateCreateBody {
  type: 'MandateCreate';
  payee: Address;
  capPerPeriod: bigint;
  periodBlocks: bigint;
  termBlocks: bigint;
  reference: Hex;
}

/** Body of a `MandateCollect` (0x21). */
export interface MandateCollectBody {
  type: 'MandateCollect';
  mandateId: Hex;
  amount: bigint;
  reference: Hex;
}

/** Body of a `MandateCancel` (0x22). */
export interface MandateCancelBody {
  type: 'MandateCancel';
  mandateId: Hex;
}

/** Body of the reserved `IdentityAttest` (0x30). */
export interface IdentityAttestBody {
  type: 'IdentityAttest';
  subject: Address;
  commitment: Hex;
  expiresAt: bigint;
}

/** Body of the reserved `NameRegister` (0x40). */
export interface NameRegisterBody {
  type: 'NameRegister';
  name: Hex;
}

/** The kind and fields of a transaction. */
export type TxBody =
  | InstantPaymentBody
  | RefundBody
  | ProtectedPaymentBody
  | ReversalRequestBody
  | ReversalAcceptBody
  | ReversalRefuseBody
  | DisputeResolveBody
  | MandateCreateBody
  | MandateCollectBody
  | MandateCancelBody
  | IdentityAttestBody
  | NameRegisterBody;

/** An unsigned transaction. */
export interface Transaction {
  /** Chain identifier of the network, 32 bytes hex. See the README on where it comes from. */
  chainId: Hex;
  /** The account that signs and pays. */
  signer: Address;
  /** The signer's next nonce. */
  nonce: bigint;
  /** Kind and fields. */
  body: TxBody;
}

/** A transaction with its Ed25519 signature. */
export interface SignedTx {
  /** The signed fields. */
  tx: Transaction;
  /** 64-byte Ed25519 signature, hex. */
  signature: Hex;
}

/**
 * Reason codes of ADR-011 that the SDK decoder can return. The decoder stops
 * before the signature itself, which {@link verifySignedTx} checks (the rest of
 * rule G6); the ledger rules stay the node's to judge.
 */
export type TxRefusalReason =
  | 'bad_tx_encoding'
  | 'unknown_kind'
  | 'kind_not_enabled'
  | 'wrong_chain'
  | 'signature_invalid';

/** Chain parameters a transaction is checked against while decoding. */
export interface TxRules {
  /** Chain identifier of the network (rule G5). When set, another chain is refused. */
  chainId?: Hex;
  /** Kind tags the network enables (rule G3). When set, any other kind is refused. */
  enabledKinds?: readonly number[];
}

type FieldType = 'account' | 'bytes32' | 'u64' | 'u128';

const FIELD_BYTES: Record<FieldType, number> = { account: ACCOUNT_BYTES, bytes32: 32, u64: 8, u128: 16 };

/** Field order of every kind, as in the kind table of ADR-011. */
const LAYOUT: Record<TxKindName, ReadonlyArray<readonly [string, FieldType]>> = {
  InstantPayment: [
    ['to', 'account'],
    ['amount', 'u128'],
    ['reference', 'bytes32'],
  ],
  Refund: [
    ['paymentId', 'bytes32'],
    ['to', 'account'],
    ['amount', 'u128'],
    ['reference', 'bytes32'],
  ],
  ProtectedPayment: [
    ['to', 'account'],
    ['amount', 'u128'],
    ['windowBlocks', 'u64'],
    ['reference', 'bytes32'],
  ],
  ReversalRequest: [
    ['paymentId', 'bytes32'],
    ['reference', 'bytes32'],
  ],
  ReversalAccept: [['paymentId', 'bytes32']],
  ReversalRefuse: [
    ['paymentId', 'bytes32'],
    ['reference', 'bytes32'],
  ],
  DisputeResolve: [
    ['paymentId', 'bytes32'],
    ['amountToSender', 'u128'],
    ['reference', 'bytes32'],
  ],
  MandateCreate: [
    ['payee', 'account'],
    ['capPerPeriod', 'u128'],
    ['periodBlocks', 'u64'],
    ['termBlocks', 'u64'],
    ['reference', 'bytes32'],
  ],
  MandateCollect: [
    ['mandateId', 'bytes32'],
    ['amount', 'u128'],
    ['reference', 'bytes32'],
  ],
  MandateCancel: [['mandateId', 'bytes32']],
  IdentityAttest: [
    ['subject', 'account'],
    ['commitment', 'bytes32'],
    ['expiresAt', 'u64'],
  ],
  NameRegister: [['name', 'bytes32']],
};

const KIND_BY_TAG = new Map<number, TxKindName>(
  (Object.entries(TxKind) as Array<[TxKindName, number]>).map(([name, tag]) => [tag, name]),
);

/**
 * Bytes of a signed transaction of `kind` with every account at scheme 0
 * (the byte column of the ADR-011 kind table).
 */
export function signedTxLength(kind: TxKindName): number {
  const body = LAYOUT[kind].reduce((n, [, type]) => n + FIELD_BYTES[type], 0);
  return TX_HEADER_BYTES + body + SIGNATURE_BYTES;
}

/** Length of the longest kind (`Refund`, 254 bytes). */
export const MAX_TX_BYTES = Math.max(...(Object.keys(TxKind) as TxKindName[]).map(signedTxLength));

/** Length of the shortest kind (173 bytes). */
export const MIN_TX_BYTES = Math.min(...(Object.keys(TxKind) as TxKindName[]).map(signedTxLength));

/**
 * The bytes the signer signs: every field before the signature. These are
 * the bytes passed to the enclave with the domain tag `cerebral:tx:v2`.
 *
 * @throws {CerebralError} `invalid_argument` if a field is malformed or out of range.
 */
export function encodeTransaction(tx: Transaction): Uint8Array {
  const w = new Writer();
  writeTransaction(w, tx);
  return w.bytes();
}

/**
 * The transaction id: `SHA-256("cerebral:tx:v2" || 0x00 || signing bytes)`,
 * which is also the digest the signer signs.
 *
 * @throws {CerebralError} `invalid_argument` if a field is malformed or out of range.
 */
export function transactionId(tx: Transaction): Hex {
  return bytesToHex(domainHash(HashTag.Transaction, encodeTransaction(tx)));
}

/**
 * The signed bytes the node accepts at `POST /v1/submit_tx` (hex-encoded as
 * `{ "tx": "<hex>" }`): the transaction then its signature.
 *
 * @throws {CerebralError} `invalid_argument` if a field or the signature is malformed.
 */
export function encodeSignedTx(signed: SignedTx): Uint8Array {
  const w = new Writer();
  writeTransaction(w, signed.tx);
  w.ed25519Signature(fixedBytes(signed.signature, 64, 'signature'));
  return w.bytes();
}

/**
 * The kind of the signed transaction `bytes` begin with, which fixes its length
 * (see {@link signedTxLength}): the version, then the kind tag, judged in the
 * node's order (rules G1 and G2). Internal: the package does not export it.
 *
 * @throws {CerebralError} `invalid_argument` with `details.reason` `bad_tx_encoding`
 *   or `unknown_kind`, as {@link decodeSignedTx} names them.
 */
export function signedTxKind(bytes: Uint8Array): TxKindName {
  if (bytes.length < TX_KIND_OFFSET + 1) {
    throw refused('bad_tx_encoding', `the input has ${bytes.length} bytes, shorter than a transaction header`);
  }
  const version = (bytes[0] as number) | ((bytes[1] as number) << 8);
  if (version !== TX_VERSION) {
    throw refused('bad_tx_encoding', `transaction version ${version} is not ${TX_VERSION}`);
  }
  const tag = bytes[TX_KIND_OFFSET] as number;
  const kind = KIND_BY_TAG.get(tag);
  if (kind === undefined) {
    throw refused('unknown_kind', `kind tag 0x${hex2(tag)} has no assigned kind`);
  }
  return kind;
}

/**
 * Decode exactly one signed transaction, refusing what the node refuses
 * before it checks the signature, with the same reason code:
 *
 * - `bad_tx_encoding`: a version other than 2, a length other than the fixed
 *   length of the kind (trailing bytes, truncation, oversize input), a
 *   reference of another length, or an unknown or disabled key scheme.
 * - `unknown_kind`: a kind tag with no assigned kind.
 * - `kind_not_enabled`: with `rules.enabledKinds`, a kind left out.
 * - `wrong_chain`: with `rules.chainId`, another chain identifier.
 * - `signature_invalid`: a signature scheme byte of 1, which cannot match the
 *   signer's scheme 0 (rule G6). The node judges this byte after the chain
 *   identifier, so a transaction for another chain is `wrong_chain` first.
 *   Both signature schemes are 64 bytes, so the byte never changes the
 *   length check.
 *
 * The decoder does not verify the signature itself; {@link verifySignedTx}
 * runs the rest of rule G6.
 *
 * @param bytes The signed transaction bytes.
 * @param rules Optional chain identifier and enabled kinds to check.
 * @throws {CerebralError} `invalid_argument` with `details.reason` set to the refusal code.
 */
export function decodeSignedTx(bytes: Uint8Array, rules: TxRules = {}): SignedTx {
  if (!(bytes instanceof Uint8Array)) {
    throw CerebralError.invalidArgument('decodeSignedTx takes a Uint8Array; decode hex with hexToBytes first.');
  }
  // Rules G1 to G3 on the header, in the node's order.
  const kind = signedTxKind(bytes);
  const tag = TxKind[kind];
  if (rules.enabledKinds && !rules.enabledKinds.includes(tag)) {
    throw refused('kind_not_enabled', `kind ${kind} (0x${hex2(tag)}) is not enabled on this network`);
  }
  // Rule G4: the fixed length of the kind, then every field.
  const expected = signedTxLength(kind);
  if (bytes.length !== expected) {
    throw refused('bad_tx_encoding', `a ${kind} has ${expected} bytes, the input has ${bytes.length}`);
  }
  const { signed, signatureScheme } = asRefusal(() => readSignedTx(new Reader(bytes), kind));
  // Rule G5.
  if (rules.chainId !== undefined) {
    const want = bytesToHex(fixedBytes(rules.chainId, 32, 'chainId'));
    if (signed.tx.chainId !== want) {
      throw refused('wrong_chain', `the transaction is for chain ${signed.tx.chainId}, not ${want}`);
    }
  }
  // Rule G6, the scheme byte: the signature's scheme must equal the signer's,
  // which is scheme 0 for every account this SDK reads.
  if (signatureScheme !== SCHEME_ED25519) {
    throw refused('signature_invalid', `a scheme ${signatureScheme} signature cannot match a scheme 0 signer`);
  }
  return signed;
}

/**
 * Read the bytes a signer signs, a transaction without its signature, as
 * {@link encodeTransaction} writes them. The client reads so what it asks the
 * enclave to sign. Internal: the package does not export it.
 *
 * @throws {CerebralError} `invalid_argument` with `details.reason` `bad_tx_encoding`
 *   or `unknown_kind`, as {@link decodeSignedTx} names them.
 */
export function decodeTransaction(bytes: Uint8Array): Transaction {
  const kind = signedTxKind(bytes);
  return asRefusal(() => {
    const r = new Reader(bytes);
    const tx = readTransaction(r, kind);
    r.finish('transaction');
    return tx;
  });
}

/** Run a read, its failure turned into the node's refusal of bytes that are no transaction. */
function asRefusal<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof DecodeError) {
      throw refused('bad_tx_encoding', error.message);
    }
    throw error;
  }
}

/** A salted reference with the salt that proves it. */
export interface SaltedReference {
  /** The 16-byte salt, hex. Keep it with the text to prove the reference later. */
  salt: Hex;
  /** The 32-byte reference, hex. Pass it as a transfer's `reference`. */
  reference: Hex;
}

/**
 * The salted reference of ADR-011 rule PD3: the hash under
 * `cerebral:reference:v1` of a 16-byte salt followed by the UTF-8 text. Use it
 * to bind a payment to an invoice number or similar without publishing the
 * text on chain.
 *
 * Called with the text alone, it draws a random 16-byte salt from
 * `crypto.getRandomValues` and returns it with the reference. Called with an
 * explicit salt, it returns the reference only, which reproduces a reference
 * from a stored salt to prove it.
 *
 * @throws {CerebralError} `platform_unsupported` if the runtime has no
 *   `crypto.getRandomValues` (on React Native, install a polyfill such as
 *   `react-native-get-random-values`).
 */
export function saltedReference(text: string): SaltedReference;
/**
 * @param salt 16 bytes, hex.
 * @param text The reference text.
 * @returns The 32-byte reference, hex.
 */
export function saltedReference(salt: Hex, text: string): Hex;
export function saltedReference(saltOrText: string, text?: string): Hex | SaltedReference {
  if (text === undefined) {
    const salt = bytesToHex(randomBytes(16));
    return { salt, reference: made(saltedReference(salt, saltOrText)) };
  }
  const saltBytes = fixedBytes(saltOrText, 16, 'salt');
  const textBytes = utf8Bytes(text);
  const input = new Uint8Array(saltBytes.length + textBytes.length);
  input.set(saltBytes, 0);
  input.set(textBytes, saltBytes.length);
  return bytesToHex(domainHash(HashTag.Reference, input));
}

/**
 * A random 32-byte reference (ADR-011 rule PD3), hex. Use it when the
 * reference only has to tell payments apart.
 *
 * @throws {CerebralError} `platform_unsupported` if the runtime has no `crypto.getRandomValues`.
 */
export function randomReference(): Hex {
  return made(bytesToHex(randomBytes(32)));
}

/**
 * The references this process made, by {@link randomReference} or by
 * {@link saltedReference} called with the text alone, so under a salt it drew:
 * the newest {@link MAX_MADE_REFERENCES} of them. Any other reference may be
 * the hash of a personal value that can be guessed, which looks like any other
 * 32 bytes. One reproduced from a stored salt is not among them, since that
 * salt may not be random. The set belongs to the loaded module: a second copy
 * of the package, such as the CommonJS one beside the ES module, has its own.
 * Internal: the package does not export it.
 */
export const MADE_REFERENCES = new Set<Hex>();

/** How many made references are kept, the oldest dropped first. */
export const MAX_MADE_REFERENCES = 65_536;

function made(reference: Hex): Hex {
  MADE_REFERENCES.add(reference);
  if (MADE_REFERENCES.size > MAX_MADE_REFERENCES) {
    MADE_REFERENCES.delete(MADE_REFERENCES.values().next().value as Hex);
  }
  return reference;
}

/**
 * Why a reference is neither of the two values ADR-011 rule PD3 allows, 32
 * random bytes or a salted hash:
 *
 * - `reads_as_text`: its bytes, the zero bytes left out, are UTF-8 text with no
 *   control character but a tab, a line feed or a carriage return. Zero bytes
 *   pad a short text, and stand beside each letter of ASCII text in UTF-16.
 * - `zero_padded`: 8 or more of its bytes in a row are zero, the mark of a
 *   short value, such as a number, padded to 32 bytes.
 */
export type ReferenceProblem = 'reads_as_text' | 'zero_padded';

const REFERENCE_PROBLEM: Record<ReferenceProblem, string> = {
  reads_as_text: 'reads as text',
  zero_padded: 'holds 8 or more zero bytes in a row, the mark of a short value padded to 32 bytes',
};

/** 8 zero bytes in a row, in hex and counted from a whole byte. */
const ZERO_RUN = /^(?:..)*(?:00){8}/;

/** Every control character but the tab, the line feed and the carriage return. */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * Check that a reference may be one that ADR-011 rule PD3 allows, and return it
 * as lowercase hex. All zero, the value for none, passes, and so does every
 * reference in {@link MADE_REFERENCES}, whatever its bytes. It finds text and
 * padded values alone: no check can tell a hash of a personal value from a
 * salted one. Internal: the package does not export it.
 *
 * @throws {CerebralError} `invalid_argument` for a value that is not 32 bytes, or with
 *   `details.reason` `not_opaque` and `details.detail` a {@link ReferenceProblem}. The
 *   message never holds the value, which may be personal data, since messages reach logs.
 */
export function checkOpaqueReference(value: Hex): Hex {
  const reference = bytesToHex(fixedBytes(value, 32, 'reference'));
  const problem = referenceProblem(reference);
  if (problem !== undefined) {
    throw new CerebralError(
      CerebralErrorCode.InvalidArgument,
      `reference ${REFERENCE_PROBLEM[problem]}. A block is public and permanent, so a reference is 32 random bytes or a salted hash (ADR-011 rule PD3): pass randomReference(), or the reference of saltedReference(text), and keep the text and its salt in the app.`,
      { details: { reason: 'not_opaque', detail: problem } },
    );
  }
  return reference;
}

function referenceProblem(reference: Hex): ReferenceProblem | undefined {
  if (reference === ZERO_REFERENCE || MADE_REFERENCES.has(reference)) {
    return undefined;
  }
  try {
    const text = decodeURIComponent(reference.replace(/../g, (byte) => (byte === '00' ? '' : `%${byte}`)));
    if (!CONTROL_CHARACTER.test(text)) {
      return 'reads_as_text';
    }
  } catch {
    // The bytes are no UTF-8, so no text.
  }
  return ZERO_RUN.test(reference) ? 'zero_padded' : undefined;
}

/**
 * Whether `signed.signature` is a valid Ed25519 signature by `signed.tx.signer`
 * over the transaction id, the check the node runs as rule G6. It applies the
 * node's verification rule (cerebral-node ADR-010 note 17), so it accepts
 * exactly the signatures the node accepts: see {@link verifyEd25519Strict}.
 */
export function verifySignedTx(signed: SignedTx): boolean {
  try {
    return verifyEd25519Strict(
      fixedBytes(signed.signature, 64, 'signature'),
      domainHash(HashTag.Transaction, encodeTransaction(signed.tx)),
      fixedBytes(signed.tx.signer, 32, 'signer'),
    );
  } catch (error) {
    if (CerebralError.is(error)) {
      throw error;
    }
    return false;
  }
}

/**
 * Strict RFC 8032 Ed25519 verification, the rule of cerebral-node
 * (`verify_strict` of ed25519-dalek behind `cerebral_crypto::verify_under_tag`):
 *
 * - the public key and `R` are canonical encodings of points (y below the
 *   field prime, no sign bit on x = 0);
 * - neither the public key nor `R` has small order, so the identity and the
 *   all-zero key sign nothing;
 * - `s` is below the group order;
 * - `R` equals the encoding of `[s]B - [k]A`, the cofactorless equation, so a
 *   torsion component added to `R` fails.
 *
 * noble's own check (with `zip215: false`) covers the encodings, `s` and a
 * small-order key, and uses the cofactored equation, which accepts an order-8
 * component on `R`. The checks after it close that gap and refuse a small-order
 * `R`, which the cofactored equation also accepts under some keys. Internal: the
 * package does not export it.
 */
export function verifyEd25519Strict(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (!ed25519.verify(signature, message, publicKey, { zip215: false })) {
    return false;
  }
  const { Point } = ed25519;
  const rBytes = signature.subarray(0, 32);
  const A = Point.fromBytes(publicKey, false);
  const R = Point.fromBytes(rBytes, false);
  if (A.isSmallOrder() || R.isSmallOrder()) {
    return false;
  }
  if (!equalBytes(A.toBytes(), publicKey) || !equalBytes(R.toBytes(), rBytes)) {
    return false;
  }
  const n = Point.CURVE().n;
  const s = bytesToNumberLE(signature.subarray(32, 64));
  if (s >= n) {
    return false;
  }
  const k = bytesToNumberLE(sha512(concatBytes(rBytes, publicKey, message))) % n;
  const expected = Point.BASE.multiplyUnsafe(s).subtract(A.multiplyUnsafe(k));
  return equalBytes(expected.toBytes(), rBytes);
}

/** Why an address cannot receive funds, in the order the node checks a key. */
export type UnspendableAddressReason = 'not_a_point' | 'non_canonical' | 'small_order';

const UNSPENDABLE_ADDRESS: Record<UnspendableAddressReason, string> = {
  not_a_point: 'it is not an Ed25519 point (most often a typo or a truncated copy)',
  non_canonical: 'it encodes its point non-canonically (y at or above the field prime, or the sign bit set on x = 0)',
  small_order: 'it is a point of small order, such as the all-zero or the identity placeholder',
};

/**
 * Check that `address` can receive funds that someone can later spend, and
 * return it as lowercase hex.
 *
 * The node verifies every signature under a strict rule (cerebral-node
 * ADR-010 note 17): a key must be a canonically encoded Ed25519 point of large
 * order. The node still accepts a payment to any 32 bytes, but funds sent to an
 * address that fails the rule can never be spent, because no key signs for it.
 * This check refuses such an address before signing. It never refuses a
 * spendable address: every key an enclave derives passes it.
 *
 * @param address The receiving address, 32-byte hex.
 * @param label   Field name used in error messages, such as `to` or `payee`.
 * @param scheme  The account scheme of the address (0, Ed25519, the only one this SDK takes).
 * @throws {CerebralError} `invalid_argument` naming the reason in the message, with
 *   `details.reason` set to an {@link UnspendableAddressReason}, or for a scheme
 *   this SDK cannot check.
 */
export function checkReceivingAddress(address: Address, label: string, scheme: number = SCHEME_ED25519): Address {
  if (scheme === SCHEME_P256) {
    throw CerebralError.invalidArgument(
      `${label} is a scheme 1 (P-256) account, which this SDK does not take; send to a scheme 0 (Ed25519) address.`,
    );
  }
  if (scheme !== SCHEME_ED25519) {
    throw CerebralError.invalidArgument(`${label} has account scheme ${scheme}, which is not assigned.`);
  }
  const bytes = fixedBytes(address, 32, label);
  const reason = ed25519AddressProblem(bytes);
  const hex = bytesToHex(bytes);
  if (reason !== undefined) {
    throw new CerebralError(
      CerebralErrorCode.InvalidArgument,
      `${label} ${hex} cannot receive funds: ${UNSPENDABLE_ADDRESS[reason]}. No key can sign for it under the network's verification rule, so a payment there could never be spent. Use the address the recipient enrolled.`,
      { details: { reason } },
    );
  }
  return hex;
}

/** The node's key checks of `VerifyingKey::from_bytes`, in its order. */
function ed25519AddressProblem(bytes: Uint8Array): UnspendableAddressReason | undefined {
  let point;
  try {
    // ZIP 215 decoding accepts a non-canonical y, so the next check can name it.
    point = ed25519.Point.fromBytes(bytes, true);
  } catch {
    return 'not_a_point';
  }
  if (!equalBytes(point.toBytes(), bytes)) {
    return 'non_canonical';
  }
  if (point.isSmallOrder()) {
    return 'small_order';
  }
  return undefined;
}

/**
 * The {@link SignedTransaction} view of a signed `InstantPayment`, the shape
 * `signTransfer` returns.
 *
 * @throws {CerebralError} `invalid_argument` if the transaction is another kind.
 */
export function toSignedTransaction(signed: SignedTx): SignedTransaction {
  const { tx, signature } = signed;
  if (tx.body.type !== 'InstantPayment') {
    throw CerebralError.invalidArgument(
      `A SignedTransaction holds an InstantPayment; this transaction is a ${tx.body.type}.`,
    );
  }
  return {
    chainId: tx.chainId,
    from: tx.signer,
    to: tx.body.to,
    amount: tx.body.amount.toString(),
    nonce: tx.nonce,
    reference: tx.body.reference,
    signer: tx.signer,
    signature,
    txId: transactionId(tx),
    raw: bytesToHex(encodeSignedTx(signed)),
  };
}

/**
 * Serialise a {@link SignedTransaction} to JSON, with `nonce` as a decimal
 * string (`JSON.stringify` cannot write a bigint). Read it back with
 * {@link deserialiseSignedTransaction}.
 */
export function serialiseSignedTransaction(signed: SignedTransaction): string {
  return JSON.stringify({ ...signed, nonce: signed.nonce.toString() });
}

/**
 * Read a {@link SignedTransaction} written by {@link serialiseSignedTransaction}.
 *
 * Every field is rebuilt from `raw`, which is decoded strictly and whose
 * signature is verified; the other stored fields must agree with it.
 *
 * @throws {CerebralError} `invalid_argument` if the JSON is malformed, `raw` is
 *   refused, or a field disagrees with `raw`; `signature_invalid` if the
 *   signature fails.
 */
export function deserialiseSignedTransaction(json: string): SignedTransaction {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new CerebralError(CerebralErrorCode.InvalidArgument, 'The stored transaction is not valid JSON.', { cause });
  }
  if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { raw?: unknown }).raw !== 'string') {
    throw CerebralError.invalidArgument('The stored transaction must be an object with a raw hex field.');
  }
  const stored = parsed as Record<string, unknown>;
  const signed = decodeSignedTx(hexToBytes(stored['raw'] as string, 'raw'));
  if (!verifySignedTx(signed)) {
    throw new CerebralError(
      CerebralErrorCode.SignatureInvalid,
      'The stored transaction carries a signature that does not verify for its signer.',
      { details: { reason: 'signature_invalid' } },
    );
  }
  const rebuilt = toSignedTransaction(signed);
  for (const [field, value] of Object.entries(rebuilt)) {
    const want = typeof value === 'bigint' ? value.toString() : value;
    if (stored[field] !== want) {
      throw CerebralError.invalidArgument(
        `The stored transaction's ${field} does not match its raw bytes; the record was altered.`,
      );
    }
  }
  return rebuilt;
}

function randomBytes(n: number): Uint8Array {
  const crypto = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (typeof crypto?.getRandomValues !== 'function') {
    throw new CerebralError(
      CerebralErrorCode.PlatformUnsupported,
      'This runtime has no crypto.getRandomValues. On React Native, import a polyfill such as react-native-get-random-values before the SDK.',
    );
  }
  return crypto.getRandomValues(new Uint8Array(n));
}

function writeTransaction(w: Writer, tx: Transaction): void {
  const kind = tx.body?.type;
  if (typeof kind !== 'string' || !Object.hasOwn(LAYOUT, kind)) {
    throw CerebralError.invalidArgument(
      `body.type must name a transaction kind (${Object.keys(TxKind).join(', ')}).`,
    );
  }
  w.u16(TX_VERSION);
  w.raw(fixedBytes(tx.chainId, 32, 'chainId'));
  w.u8(TxKind[kind as TxKindName]);
  w.ed25519Key(fixedBytes(tx.signer, 32, 'signer'));
  w.u64(checkUnsigned(tx.nonce, U64_MAX, 'nonce'));
  const body = tx.body as unknown as Record<string, unknown>;
  for (const [name, type] of LAYOUT[kind as TxKindName]) {
    const value = body[name];
    const label = `body.${name}`;
    switch (type) {
      case 'account':
        w.ed25519Key(fixedBytes(value as Hex, 32, label));
        break;
      case 'bytes32':
        w.raw(fixedBytes(value as Hex, 32, label));
        break;
      case 'u64':
        w.u64(checkUnsigned(value as bigint, U64_MAX, label));
        break;
      case 'u128':
        w.u128(checkUnsigned(value as bigint, U128_MAX, label));
        break;
    }
  }
}

/** Read the fields before the signature: the header, then the body of `kind`. */
function readTransaction(r: Reader, kind: TxKindName): Transaction {
  r.u16('transaction version');
  const chainId = bytesToHex(r.take(32, 'chain id'));
  r.u8('transaction kind');
  const signer = bytesToHex(r.ed25519Key('signer'));
  const nonce = r.u64('nonce');
  const body: Record<string, unknown> = { type: kind };
  for (const [name, type] of LAYOUT[kind]) {
    const what = `transaction body ${name}`;
    switch (type) {
      case 'account':
        body[name] = bytesToHex(r.ed25519Key(what));
        break;
      case 'bytes32':
        body[name] = bytesToHex(r.take(32, what));
        break;
      case 'u64':
        body[name] = r.u64(what);
        break;
      case 'u128':
        body[name] = r.u128(what);
        break;
    }
  }
  return { chainId, signer, nonce, body: body as unknown as TxBody };
}

/**
 * Read the fields and the signature, keeping the signature's scheme byte for
 * rule G6. An unassigned scheme byte fails a decode check (rule G4); scheme 0
 * and scheme 1 are both 64 bytes and are judged after rule G5.
 */
function readSignedTx(r: Reader, kind: TxKindName): { signed: SignedTx; signatureScheme: number } {
  const tx = readTransaction(r, kind);
  const signatureScheme = r.u8('signature scheme');
  if (signatureScheme !== SCHEME_ED25519 && signatureScheme !== SCHEME_P256) {
    throw new DecodeError('scheme_unknown', 'signature scheme');
  }
  const signature = bytesToHex(r.take(64, 'signature'));
  r.finish('signed transaction');
  return { signed: { tx, signature }, signatureScheme };
}

function refused(reason: TxRefusalReason, detail: string): CerebralError {
  return new CerebralError(
    CerebralErrorCode.InvalidArgument,
    `The node would refuse this transaction (${reason}): ${detail}.`,
    { details: { reason, detail } },
  );
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0');
}

/** Hex of 32 zero bytes: the reference value for none. */
export const ZERO_REFERENCE: Hex = '00'.repeat(32);

