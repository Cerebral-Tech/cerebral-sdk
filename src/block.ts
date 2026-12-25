/**
 * Blocks, block sync requests and block payload v2 of cerebral-node (ADR-010,
 * format revision; ADR-011, block payload framing).
 *
 * ```text
 * block              parent [32], height u64, proposer_index u32, payload (u64 length, bytes)
 * block request      from_height u64, to_height u64
 * block payload v2   version u16 = 2, height u64, parent_hash [32],
 *                    transactions (u64 count, then each at the fixed length of its kind),
 *                    post_root [32]
 * ```
 *
 * The block hash is the hash of a block's encoding under `cerebral:block:v1`.
 *
 * The layouts are those of `cerebral-consensus-core` (the block) and
 * `cerebral-state` (block sync, the payload) at the commit `node.generated.ts`
 * names, held byte for byte to the node's golden vectors. Every decoder refuses
 * what the node's decoder refuses: another version, a list count above what the
 * remaining bytes can hold, a truncated field, a key or signature scheme other
 * than 0, input over its size limit, and bytes after the value. That refusal is
 * a {@link CerebralError} whose `details.reason` is `bad_block_encoding`. A
 * transaction of a payload that fails is refused with its own reason code (see
 * {@link decodeSignedTx}), its position named in `details.index`.
 *
 * The functions that throw "not built yet" come with queue row A11's next slices.
 */

import { DecodeError, Reader, U64_MAX, Writer, bytesToHex, checkUnsigned, fixedBytes, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { HashTag, domainHash } from './hash.js';
import { checkChainId } from './intent.js';
import {
  BLOCK_PAYLOAD_VERSION,
  BLOCK_REQUEST_BYTES,
  COMMIT_CERTIFICATE_VERSION,
  ENVELOPE_VERSION,
  MAX_BLOCK_RESPONSE_BYTES,
  MAX_BLOCKS_PER_RESPONSE,
  MAX_CERTIFICATE_SIGNERS,
  MAX_FRAME_BYTES,
  PHASE_CER_COMMIT,
} from './node.generated.js';
import {
  MIN_TX_BYTES,
  TX_HEADER_BYTES,
  decodeSignedTx,
  encodeSignedTx,
  signedTxKind,
  signedTxLength,
  type SignedTx,
} from './tx.js';
import type { ChainId, Hex } from './types.js';

export {
  BLOCK_PAYLOAD_VERSION,
  BLOCK_REQUEST_BYTES,
  COMMIT_CERTIFICATE_VERSION,
  ENVELOPE_VERSION,
  MAX_BLOCK_RESPONSE_BYTES,
  MAX_BLOCKS_PER_RESPONSE,
  MAX_CERTIFICATE_SIGNERS,
  MAX_FRAME_BYTES,
  PHASE_CER_COMMIT,
};

function notBuilt(name: string, ..._inputs: unknown[]): Error {
  return new Error(`A11: ${name} is not built yet`);
}

const DIGEST_BYTES = 32;
const U32_MAX = 0xffffffff;

/** A consensus block: a link to its parent and an opaque payload. */
export interface Block {
  /** Hash of the parent block, 32 bytes hex. The genesis block takes the chain identifier. */
  parent: Hex;
  /** Height (the node's round): 0 for genesis, then one more per committed block. */
  height: bigint;
  /** The proposer's index in the validator set. */
  proposerIndex: number;
  /** The payload bytes, hex: a block payload v2, which a {@link VerifiedBlock} holds decoded. */
  payload: Hex;
}

/** One validator's commit in a certificate. */
export interface CertificateSigner {
  /** The validator's index in the validator set sorted by id. */
  index: number;
  /** Its 64-byte Ed25519 signature over the commit envelope, hex. */
  signature: Hex;
}

/**
 * A commit certificate v2: the commits of the validators that finalised a
 * block. It shows that a quorum committed the block only once
 * {@link verifyCommittedBlock} has checked it against the network.
 */
export interface CommitCertificate {
  /** The network the commits were signed for. */
  chainId: Hex;
  /** Height of the certified block. */
  height: bigint;
  /** The view the commits were made in. */
  view: bigint;
  /** Hash of the certified block. */
  digest: Hex;
  /** The commits, in ascending order of validator index with no index twice. */
  signers: CertificateSigner[];
}

/** A block with the commit certificate that finalised it, as stored and synced. */
export interface CommittedBlock {
  /** The block. */
  block: Block;
  /** Its commit certificate. */
  certificate: CommitCertificate;
}

/** A block sync request for a range of committed heights, both ends included. */
export interface BlockRequest {
  /** First height requested. */
  fromHeight: bigint;
  /** Last height requested. */
  toHeight: bigint;
}

/** A block sync response: committed blocks in ascending height, possibly none. */
export interface BlockResponse {
  /** The committed blocks, at most {@link MAX_BLOCKS_PER_RESPONSE}. */
  blocks: CommittedBlock[];
}

/** The contents of a block's payload, version 2. */
export interface BlockPayload {
  /** Height of the block, as in the block. */
  height: bigint;
  /** Hash of the parent block, as in the block. */
  parentHash: Hex;
  /** The signed transactions, applied in this order. */
  transactions: SignedTx[];
  /** The state root the proposer claims after the transactions. */
  postRoot: Hex;
}

/** A validator of a network's genesis file. */
export interface Validator {
  /** Its id: the 32-byte Ed25519 public key it signs with, hex. */
  id: Hex;
  /** Its trust weight, a `u64`. Every validator of a testnet holds 1, the unit weight. */
  trust: bigint;
}

/** What a reader of blocks takes from a network's genesis file. */
export interface Network {
  /** The chain identifier, 32 bytes hex. */
  readonly chainId: ChainId;
  /** The genesis validators in any order. A certificate's signer index is a position in this set sorted by id. */
  readonly validators: readonly Readonly<Validator>[];
  /** The kind tags the genesis file enables (`enabled_kinds`). */
  readonly enabledKinds: readonly number[];
}

/** The chain rules every transaction of a block payload is decoded under. */
export interface PayloadRules {
  /** The chain identifier (rule G5). */
  chainId: ChainId;
  /** The kind tags the network enables (rule G3). */
  enabledKinds: readonly number[];
}

/** A committed block whose certificate passed {@link verifyCommittedBlock}, with its payload decoded. */
export interface VerifiedBlock extends CommittedBlock {
  /** The block's payload, decoded under the network's chain identifier and enabled kinds. */
  payload: BlockPayload;
}

/** A block sync response whose every block was verified. */
export interface VerifiedBlockResponse {
  /** The verified blocks, in the order of the response. */
  blocks: VerifiedBlock[];
}

/** Check a committed block's certificate against `network`, as the node's `verify_certificate` does (ADR-010 rules C1, C2 and Q1). */
export function verifyCommittedBlock(committed: CommittedBlock, network: Network): void {
  throw notBuilt('verifyCommittedBlock', committed, network);
}

/** Decode exactly one committed block of at most {@link MAX_FRAME_BYTES}, check its certificate against `network` with {@link verifyCommittedBlock}, and decode its payload under the network's chain identifier and enabled kinds. */
export function decodeCommittedBlock(bytes: Uint8Array, network: Network): VerifiedBlock {
  throw notBuilt('decodeCommittedBlock', bytes, network);
}

/** Decode exactly one block sync response of at most {@link MAX_BLOCK_RESPONSE_BYTES} that answers `request`, and verify each of its blocks as {@link decodeCommittedBlock} does. */
export function decodeBlockResponse(bytes: Uint8Array, network: Network, request: BlockRequest): VerifiedBlockResponse {
  throw notBuilt('decodeBlockResponse', bytes, network, request);
}

/**
 * The encoding of a block sync request (16 bytes).
 *
 * @throws {CerebralError} `invalid_argument` if a height is outside `u64`.
 */
export function encodeBlockRequest(request: BlockRequest): Uint8Array {
  const w = new Writer();
  w.u64(checkUnsigned(request.fromHeight, U64_MAX, 'request.fromHeight'));
  w.u64(checkUnsigned(request.toHeight, U64_MAX, 'request.toHeight'));
  return w.bytes();
}

/**
 * Decode exactly one block sync request.
 *
 * @throws {CerebralError} `invalid_argument` with `details.reason` `bad_block_encoding`.
 */
export function decodeBlockRequest(bytes: Uint8Array): BlockRequest {
  return decodeExact(bytes, BLOCK_REQUEST_BYTES, 'block request', (r) => ({
    fromHeight: r.u64('block request from height'),
    toHeight: r.u64('block request to height'),
  }));
}

/**
 * The block hash: `SHA-256("cerebral:block:v1" || 0x00 || block bytes)`, hex.
 *
 * @throws {CerebralError} `invalid_argument` if a field is malformed or out of range.
 */
export function blockHash(block: Block): Hex {
  return bytesToHex(domainHash(HashTag.Block, encodeBlock(block)));
}

// ---------------------------------------------------------------------------
// The codec. Internal: these functions read and write the node's bytes and
// check no certificate, so the package exports none of them.
// ---------------------------------------------------------------------------

/**
 * The encoding of a block, whose hash under `cerebral:block:v1` is its block hash.
 *
 * @throws {CerebralError} `invalid_argument` if a field is malformed or out of range.
 */
export function encodeBlock(block: Block): Uint8Array {
  const w = new Writer();
  writeBlock(w, block, 'block');
  return w.bytes();
}

/**
 * Decode exactly one block of at most {@link MAX_FRAME_BYTES}.
 *
 * @throws {CerebralError} `invalid_argument` with `details.reason` `bad_block_encoding`.
 */
export function decodeBlock(bytes: Uint8Array): Block {
  return decodeExact(bytes, MAX_FRAME_BYTES, 'block', readBlock);
}

/** The encoding of a commit certificate, version 2. */
export function encodeCommitCertificate(certificate: CommitCertificate): Uint8Array {
  throw notBuilt('encodeCommitCertificate', certificate);
}

/** Decode exactly one commit certificate, version 2. It checks the form alone: {@link verifyCommittedBlock} checks the signatures and the quorum. */
export function decodeCommitCertificate(bytes: Uint8Array): CommitCertificate {
  throw notBuilt('decodeCommitCertificate', bytes);
}

/** The commit envelope a validator signs for a certificate's fields. */
export function encodeCommitEnvelope(certificate: CommitCertificate, sender: Hex): Uint8Array {
  throw notBuilt('encodeCommitEnvelope', certificate, sender);
}

/** The encoding of a committed block: the block, then its certificate. */
export function encodeCommittedBlock(committed: CommittedBlock): Uint8Array {
  throw notBuilt('encodeCommittedBlock', committed);
}

/** The encoding of a block sync response. */
export function encodeBlockResponse(response: BlockResponse): Uint8Array {
  throw notBuilt('encodeBlockResponse', response);
}

/**
 * The encoding of a block payload, version 2.
 *
 * @throws {CerebralError} `invalid_argument` if a field or a transaction is malformed, or the
 *   payload encodes to more than {@link MAX_FRAME_BYTES}.
 */
export function encodeBlockPayload(payload: BlockPayload): Uint8Array {
  const w = new Writer();
  w.u16(BLOCK_PAYLOAD_VERSION);
  w.u64(checkUnsigned(payload.height, U64_MAX, 'payload.height'));
  w.raw(fixedBytes(payload.parentHash, DIGEST_BYTES, 'payload.parentHash'));
  w.u64(BigInt(payload.transactions.length));
  for (const signed of payload.transactions) {
    w.raw(encodeSignedTx(signed));
  }
  w.raw(fixedBytes(payload.postRoot, DIGEST_BYTES, 'payload.postRoot'));
  return checkSize(w.bytes(), MAX_FRAME_BYTES, 'block payload');
}

/**
 * Decode exactly one block payload, version 2, of at most {@link MAX_FRAME_BYTES}.
 *
 * Each transaction is framed by its kind (ADR-011 rules B1 and B2) and decoded
 * by {@link decodeSignedTx} under `rules`, so a chain's identifier and enabled
 * kinds refuse a transaction here as rule B3 refuses its block. Both rules are
 * required: a call without them is refused, never decoded with fewer checks.
 *
 * @param bytes The payload bytes, a {@link Block}'s `payload`.
 * @param rules The chain identifier and enabled kinds every transaction is checked against.
 * @throws {CerebralError} `invalid_argument`: `details.reason` `bad_block_encoding` for the
 *   payload's own fields and framing (rule B4), a transaction's reason code with
 *   `details.index` for a transaction that fails, or no reason for missing rules.
 */
export function decodeBlockPayload(bytes: Uint8Array, rules: PayloadRules): BlockPayload {
  const checked = checkRules(rules);
  return decodeExact(bytes, MAX_FRAME_BYTES, 'block payload', (r) => {
    r.version(BLOCK_PAYLOAD_VERSION, 'block payload version');
    return {
      height: r.u64('block payload height'),
      parentHash: readDigest(r, 'block payload parent hash'),
      transactions: r.seq(Number.MAX_SAFE_INTEGER, MIN_TX_BYTES, 'block payload transactions', (index) =>
        readPayloadTransaction(r, index, checked),
      ),
      postRoot: readDigest(r, 'block payload post-state root'),
    };
  });
}

// ---------------------------------------------------------------------------
// Internals.
// ---------------------------------------------------------------------------

function checkRules(rules: PayloadRules): PayloadRules {
  if (rules?.chainId === undefined || !Array.isArray(rules.enabledKinds)) {
    throw CerebralError.invalidArgument(
      "A block payload is decoded under its network's chain identifier and enabled kinds, so that a transaction for another chain or of a kind the network refuses is refused: pass both.",
    );
  }
  return { chainId: checkChainId(rules.chainId, 'chainId'), enabledKinds: rules.enabledKinds };
}

function writeBlock(w: Writer, block: Block, label: string): void {
  w.raw(fixedBytes(block.parent, DIGEST_BYTES, `${label}.parent`));
  w.u64(checkUnsigned(block.height, U64_MAX, `${label}.height`));
  w.u32(checkU32(block.proposerIndex, `${label}.proposerIndex`));
  const payload = hexToBytes(block.payload, `${label}.payload`);
  if (payload.length > MAX_FRAME_BYTES) {
    throw CerebralError.invalidArgument(
      `${label}.payload holds ${payload.length} bytes, over the frame limit of ${MAX_FRAME_BYTES}.`,
    );
  }
  w.u64(BigInt(payload.length));
  w.raw(payload);
}

function readBlock(r: Reader): Block {
  const parent = readDigest(r, 'block parent');
  const height = r.u64('block height');
  const proposerIndex = r.u32('block proposer index');
  const length = r.u64('block payload');
  if (length > BigInt(MAX_FRAME_BYTES)) {
    throw refusedBlock(`a block payload of ${length} bytes is over the frame limit of ${MAX_FRAME_BYTES}`);
  }
  return { parent, height, proposerIndex, payload: bytesToHex(r.take(Number(length), 'block payload')) };
}

/** One transaction of a payload's list, which holds no lengths: the kind gives each one's (rules B1 and B2). */
function readPayloadTransaction(r: Reader, index: number, rules: PayloadRules): SignedTx {
  try {
    const length = signedTxLength(signedTxKind(r.peek(TX_HEADER_BYTES)));
    // A list that ends inside the transaction hands on what is left, which is refused for its length.
    return decodeSignedTx(r.take(Math.min(length, r.remaining()), 'transaction'), rules);
  } catch (error) {
    if (!CerebralError.is(error)) {
      throw error;
    }
    const { reason, detail } = error.details as { reason: string; detail: string };
    throw refusedTransaction(reason, index, detail);
  }
}

function readDigest(r: Reader, what: string): Hex {
  return bytesToHex(r.take(DIGEST_BYTES, what));
}

/** Read exactly one value of at most `max` bytes with `read`, as the node's `decode_exact` does. */
function decodeExact<T>(bytes: Uint8Array, max: number, what: string, read: (r: Reader) => T): T {
  if (!(bytes instanceof Uint8Array)) {
    throw CerebralError.invalidArgument(`A ${what} decodes from a Uint8Array; decode hex with hexToBytes first.`);
  }
  if (bytes.length > max) {
    throw refusedBlock(`a ${what} of ${bytes.length} bytes is over its limit of ${max}`);
  }
  try {
    const r = new Reader(bytes);
    const value = read(r);
    r.finish(what);
    return value;
  } catch (error) {
    if (error instanceof DecodeError) {
      throw refusedBlock(error.message);
    }
    throw error;
  }
}

function checkU32(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw CerebralError.invalidArgument(`${label} must be an integer between 0 and ${U32_MAX}.`);
  }
  return value;
}

function checkSize(bytes: Uint8Array, max: number, what: string): Uint8Array {
  if (bytes.length > max) {
    throw CerebralError.invalidArgument(`The ${what} encodes to ${bytes.length} bytes, over its limit of ${max}.`);
  }
  return bytes;
}

function refusedBlock(detail: string): CerebralError {
  return refused('bad_block_encoding', `The node would refuse these bytes (bad_block_encoding): ${detail}.`, detail);
}

function refusedTransaction(reason: string, index: number, detail: string): CerebralError {
  return refused(reason, `The node would refuse this block payload: transaction ${index} (${reason}): ${detail}.`, detail, index);
}

function refused(reason: string, message: string, detail: string, index?: number): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { details: { reason, detail, index } });
}
