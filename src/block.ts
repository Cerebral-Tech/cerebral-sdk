/**
 * Blocks, commit certificates, block sync messages and block payload v2 of
 * cerebral-node (ADR-010, format revision; ADR-011, block payload framing),
 * and the check of a commit certificate against a network (ADR-010 rules C1,
 * C2 and Q1).
 *
 * ```text
 * block              parent [32], height u64, proposer_index u32, payload (u64 length, bytes)
 * commit certificate version u16 = 2, chain_id [32], height u64, view u64, digest [32],
 *                    signers (u64 count, each: index u32, signature (scheme u8, 64 bytes))
 * commit envelope    version u16 = 2, chain_id [32], height u64, view u64, phase u8 = 18,
 *                    sender (scheme u8 = 0, key [32]), digest [32], payload (u64 length 0)
 * committed block    block, then the commit certificate that finalised it
 * block request      from_height u64, to_height u64
 * block response     committed blocks (u64 count, then each)
 * block payload v2   version u16 = 2, height u64, parent_hash [32],
 *                    transactions (u64 count, then each at the fixed length of its kind and account schemes),
 *                    post_root [32]
 * ```
 *
 * The block hash is the hash of a block's encoding under `cerebral:block:v1`,
 * and a commit certificate's digest is the hash of the block it finalises.
 *
 * A block from a peer is not trusted. {@link decodeCommittedBlock} and
 * {@link decodeBlockResponse} return a block only when a quorum of the network
 * committed it, by the rules the node's block sync applies (rule C2): the
 * certificate names the block's chain, height and hash; each signer is a
 * validator of the genesis file whose signature verifies over the commit
 * envelope rebuilt from the certificate (rule C1); and the signers hold more
 * than two thirds of the validators' trust, or of the validators when every
 * trust is 0 (rule Q1). They then read the block's payload under the network's
 * chain identifier and enabled kinds, hold it to the block's own height and
 * parent, and check each transaction's own signature (rule G6). An account of a
 * transaction is of scheme 1 only where the genesis file enables it; validator
 * ids and certificate signatures are scheme 0. What the
 * transactions do, the state root they lead to, the genesis file's limits on a
 * block and the rule that some kinds leave their reference all zero stay the
 * node's to judge.
 *
 * The layouts are those of `cerebral-consensus-core` (the block, the
 * certificate, the envelope) and `cerebral-state` (the committed block, block
 * sync, the payload) at the commit `node.generated.ts` names, held byte for
 * byte to the node's golden vectors. Every decoder refuses what the node's
 * decoder refuses: another version, a list count over its limit or above what
 * the remaining bytes can hold, a truncated field, a validator key or certificate
 * signature of a scheme other than 0, certificate signers out of index order, input over its size
 * limit, and bytes after the value. That refusal is a {@link CerebralError}
 * whose `details.reason` is `bad_block_encoding`. A certificate that fails its
 * check is refused with a {@link CertificateRefusalReason}, and a transaction
 * of a payload with its own reason code (see {@link decodeSignedTx}), the
 * signer or the transaction at fault named in `details.index`.
 */

import { DecodeError, Reader, SIGNATURE_BYTES, U64_MAX, Writer, bytesToHex, checkUnsigned, fixedBytes, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { GENESIS_NETWORKS } from './genesis.js';
import { HashTag, domainHash } from './hash.js';
import { checkChainId } from './intent.js';
import { measured } from './measure.js';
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
  MAX_TX_BYTES,
  decodeSignedTx,
  encodeSignedTx,
  frameTransaction,
  signedTxKind,
  verifyEd25519Strict,
  verifySignedTx,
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

const DIGEST_BYTES = 32;
/** The bytes of a block before its payload: parent, height, proposer index and the payload's length. */
const BLOCK_HEADER_BYTES = DIGEST_BYTES + 8 + 4 + 8;
/** The bytes of a certificate before its signers: version, chain identifier, height, view, digest and their count. */
const CERTIFICATE_HEADER_BYTES = 2 + DIGEST_BYTES + 8 + 8 + DIGEST_BYTES + 8;
const CERTIFICATE_SIGNER_BYTES = 4 + SIGNATURE_BYTES;
const MAX_CERTIFICATE_BYTES = CERTIFICATE_HEADER_BYTES + MAX_CERTIFICATE_SIGNERS * CERTIFICATE_SIGNER_BYTES;
/** The least bytes of a committed block: an empty payload and a certificate with no signer. */
const MIN_COMMITTED_BLOCK_BYTES = BLOCK_HEADER_BYTES + CERTIFICATE_HEADER_BYTES;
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
  /** The key schemes the genesis file enables (`enabled_schemes`), `[0]` or `[0, 1]`. */
  readonly enabledSchemes: readonly number[];
}

/** The chain rules every transaction of a block payload is decoded under. */
export interface PayloadRules {
  /** The chain identifier (rule G5). */
  chainId: ChainId;
  /** The kind tags the network enables (rule G3). */
  enabledKinds: readonly number[];
  /** The key schemes the network enables (rule CS4). Scheme 0 alone when unset. */
  enabledSchemes?: readonly number[];
}

/** A committed block whose certificate passed {@link verifyCommittedBlock}, with its payload decoded. */
export interface VerifiedBlock extends CommittedBlock {
  /** The block's payload, decoded under the network's chain identifier, enabled kinds and key schemes. */
  payload: BlockPayload;
}

/** A block sync response whose every block was verified. */
export interface VerifiedBlockResponse {
  /** The verified blocks, in the order of the response. */
  blocks: VerifiedBlock[];
}

/**
 * Why a commit certificate fails its check, one for each variant of the node's
 * `CertificateError` (`crates/cerebral-state/src/chain.rs`):
 *
 * - `wrong_chain`, `wrong_height`, `wrong_digest`: the certificate names
 *   another chain, height or block than the block it is paired with.
 * - `unknown_signer`: a signer index names no validator of the set, or does not
 *   come after the one before it.
 * - `bad_signature`: a signer's signature does not verify over its commit
 *   envelope under the node's strict rule.
 * - `no_quorum`: the signers hold no more than two thirds of the set's trust.
 */
export type CertificateRefusalReason =
  | 'wrong_chain'
  | 'wrong_height'
  | 'wrong_digest'
  | 'unknown_signer'
  | 'bad_signature'
  | 'no_quorum';

// ---------------------------------------------------------------------------
// Reading blocks, each checked against its network.
// ---------------------------------------------------------------------------

/**
 * Check a committed block's certificate against `network`, as the node's
 * `verify_certificate` does (ADR-010 rules C1, C2 and Q1): the certificate's
 * chain identifier is the network's, its height the block's and its digest the
 * block's hash; each signer index names a validator of the set sorted by id, in
 * ascending order; each signature verifies under the node's strict Ed25519 rule
 * over the commit envelope rebuilt from the certificate and that validator's
 * id, hashed under `cerebral:envelope:v2`; and the signers hold more than two
 * thirds of the set's trust (with every trust 0, more than two thirds of the
 * validators).
 *
 * It judges the certificate alone, not the block's payload. Each call is
 * counted under `certificate` (see `measurements`).
 *
 * @throws {CerebralError} `invalid_argument` with `details.reason` a
 *   {@link CertificateRefusalReason} and, for a signer at fault, `details.index`;
 *   `network_not_from_genesis` for a network `networkFromGenesis` did not
 *   return; or no reason for one whose validators the node would refuse.
 */
export function verifyCommittedBlock(committed: CommittedBlock, network: Network): void {
  measured('certificate', () => checkCertificate(committed, checkNetwork(network)));
}

/**
 * Decode exactly one committed block of at most {@link MAX_FRAME_BYTES} and
 * return it once its certificate passes {@link verifyCommittedBlock} against
 * `network` and its payload holds: decoded under the network's chain identifier
 * and enabled kinds, naming the block's own height and parent, each transaction
 * signed by its signer.
 *
 * Each call is counted under `block`, and its certificate check under
 * `certificate` (see `measurements`).
 *
 * @throws {CerebralError} `invalid_argument`: `details.reason` `bad_block_encoding`
 *   for bytes the node's decoder refuses, a {@link CertificateRefusalReason} for a
 *   certificate that fails, `payload_mismatch` for a payload of another height or
 *   parent, a transaction's reason code with `details.index`, or as
 *   {@link verifyCommittedBlock} for a network.
 */
export function decodeCommittedBlock(bytes: Uint8Array, network: Network): VerifiedBlock {
  return measured('block', () => {
    const checked = checkNetwork(network);
    return verifiedBlock(decodeExact(bytes, MAX_FRAME_BYTES, 'committed block', readCommittedBlock), checked);
  });
}

/**
 * Decode exactly one block sync response of at most {@link MAX_BLOCK_RESPONSE_BYTES}
 * that answers `request`, and verify each of its blocks as
 * {@link decodeCommittedBlock} does. The blocks must be the heights the node
 * serves for the request: from its first height (at least 1), one after
 * another, none above its last, possibly fewer than asked or none. One block
 * that fails refuses the whole response.
 *
 * A short or empty answer says nothing of where the chain's head is: a node at
 * its head gives it, and so does a peer that is behind.
 *
 * @throws {CerebralError} `invalid_argument`: `details.reason` `response_mismatch`
 *   with `details.index` for a block at another height, `parent_mismatch` for a
 *   block whose parent is not the block before it, or as
 *   {@link decodeCommittedBlock}.
 */
export function decodeBlockResponse(bytes: Uint8Array, network: Network, request: BlockRequest): VerifiedBlockResponse {
  return measured('block', () => {
    const checked = checkNetwork(network);
    if (request === null || typeof request !== 'object') {
      throw CerebralError.invalidArgument(
        'A block response is read with the request it answers, so that a block at another height is refused: pass the request that was sent.',
      );
    }
    const asked = decodeBlockRequest(encodeBlockRequest(request));
    const blocks = decodeExact(bytes, MAX_BLOCK_RESPONSE_BYTES, 'block response', (r) =>
      r.seq(MAX_BLOCKS_PER_RESPONSE, MIN_COMMITTED_BLOCK_BYTES, 'block response blocks', () => readCommittedBlock(r)),
    );
    checkAnswers(blocks, asked);
    return { blocks: blocks.map((committed) => verifiedBlock(committed, checked)) };
  });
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

/**
 * The encoding of a commit certificate, version 2.
 *
 * @throws {CerebralError} `invalid_argument` if a field is malformed or out of range, or the signers
 *   are not in ascending order of index or number more than {@link MAX_CERTIFICATE_SIGNERS}.
 */
export function encodeCommitCertificate(certificate: CommitCertificate): Uint8Array {
  const w = new Writer();
  writeCertificate(w, certificate, 'certificate');
  return w.bytes();
}

/**
 * Decode exactly one commit certificate, version 2. It checks the form alone:
 * {@link verifyCommittedBlock} checks the signatures and the quorum.
 *
 * @throws {CerebralError} `invalid_argument` with `details.reason` `bad_block_encoding`.
 */
export function decodeCommitCertificate(bytes: Uint8Array): CommitCertificate {
  return decodeExact(bytes, MAX_CERTIFICATE_BYTES, 'commit certificate', readCertificate);
}

/**
 * The commit envelope the validator `sender` signs for a certificate's fields:
 * its signature covers the hash of these bytes under `cerebral:envelope:v2`
 * (the node's `CommitCertificate::commit_envelope`).
 *
 * @throws {CerebralError} `invalid_argument` if a field is malformed or out of range.
 */
export function encodeCommitEnvelope(certificate: CommitCertificate, sender: Hex): Uint8Array {
  const w = new Writer();
  w.u16(ENVELOPE_VERSION);
  w.raw(fixedBytes(certificate.chainId, DIGEST_BYTES, 'certificate.chainId'));
  w.u64(checkUnsigned(certificate.height, U64_MAX, 'certificate.height'));
  w.u64(checkUnsigned(certificate.view, U64_MAX, 'certificate.view'));
  w.u8(PHASE_CER_COMMIT);
  w.ed25519Key(fixedBytes(sender, 32, 'sender'));
  w.raw(fixedBytes(certificate.digest, DIGEST_BYTES, 'certificate.digest'));
  w.u64(0n); // the length of the payload, which a commit leaves empty
  return w.bytes();
}

/**
 * The encoding of a committed block: the block, then its certificate.
 *
 * @throws {CerebralError} `invalid_argument` as {@link encodeBlock} and {@link encodeCommitCertificate} do,
 *   or if it encodes to more than {@link MAX_FRAME_BYTES}.
 */
export function encodeCommittedBlock(committed: CommittedBlock): Uint8Array {
  const w = new Writer();
  writeCommittedBlock(w, committed, 'committed');
  return checkSize(w.bytes(), MAX_FRAME_BYTES, 'committed block');
}

/**
 * The encoding of a block sync response.
 *
 * @throws {CerebralError} `invalid_argument` if it holds more than {@link MAX_BLOCKS_PER_RESPONSE}
 *   blocks, encodes to more than {@link MAX_BLOCK_RESPONSE_BYTES}, or a block is malformed.
 */
export function encodeBlockResponse(response: BlockResponse): Uint8Array {
  const { blocks } = response;
  if (blocks.length > MAX_BLOCKS_PER_RESPONSE) {
    throw CerebralError.invalidArgument(
      `A block response holds at most ${MAX_BLOCKS_PER_RESPONSE} blocks; got ${blocks.length}.`,
    );
  }
  const w = new Writer();
  w.u64(BigInt(blocks.length));
  blocks.forEach((committed, i) => writeCommittedBlock(w, committed, `response.blocks[${i}]`));
  return checkSize(w.bytes(), MAX_BLOCK_RESPONSE_BYTES, 'block response');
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
 * Each transaction is framed by its kind and the schemes of its accounts (ADR-011 rules B1 and B2) and decoded
 * by {@link decodeSignedTx} under `rules`, so a chain's identifier and enabled
 * kinds refuse a transaction here as rule B3 refuses its block. Both rules are
 * required: a call without them is refused, never decoded with fewer checks.
 *
 * @param bytes The payload bytes, a {@link Block}'s `payload`.
 * @param rules The chain identifier and enabled kinds every transaction is checked against, and the
 *   enabled key schemes, scheme 0 alone when left out.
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

/** A network as the certificate check uses it. */
interface CheckedNetwork {
  rules: PayloadRules;
  /** The validators sorted by id, so a signer index is a position here, each with the weight its commit counts. */
  validators: ReadonlyArray<{ id: Hex; weight: bigint }>;
  /** What the weights add up to. */
  total: bigint;
}

/**
 * A network checked as the node checks a validator set (`ValidatorSet::new` in
 * `crates/cerebral-consensus-core/src/validator.rs`): at least one validator, no
 * id twice, and none holding a third or more of the trust, the safety
 * precondition of the quorum. With every trust 0 the validators count one each
 * (the node's `CountQuorum`).
 */
function checkNetwork(network: Network): CheckedNetwork {
  if (network === null || typeof network !== 'object') {
    throw CerebralError.invalidArgument(
      'A block is checked against its network: read it from its genesis file with networkFromGenesis(genesisBin, chainId).',
    );
  }
  const rules = checkRules(network);
  if (!Array.isArray(network.validators) || network.validators.length === 0) {
    throw CerebralError.invalidArgument(
      'network.validators must list the validators of the genesis file; a certificate is checked against them.',
    );
  }
  const trusts = new Map<Hex, bigint>();
  let total = 0n;
  network.validators.forEach((validator: Validator, i) => {
    const id = bytesToHex(fixedBytes(validator.id, 32, `network.validators[${i}].id`));
    const trust = checkUnsigned(validator.trust, U64_MAX, `network.validators[${i}].trust`);
    if (trusts.has(id)) {
      throw CerebralError.invalidArgument(`network.validators lists validator ${id} twice; the node refuses such a set.`);
    }
    trusts.set(id, trust);
    total += trust;
  });
  const counted = total === 0n;
  for (const [id, trust] of trusts) {
    if (!counted && 3n * trust >= total) {
      throw CerebralError.invalidArgument(
        `Validator ${id} holds ${trust} of a total trust of ${total}, a third or more, which the node refuses as unsafe for the quorum.`,
      );
    }
  }
  if (!GENESIS_NETWORKS.has(network)) {
    throw new CerebralError(
      CerebralErrorCode.InvalidArgument,
      'A block is checked only against a network read with networkFromGenesis(genesisBin, chainId): validators taken from anywhere else are tied to no chain identifier, and their keys could certify blocks of a chain they do not run (network_not_from_genesis).',
      { details: { reason: 'network_not_from_genesis' } },
    );
  }
  const validators = [...trusts.keys()].sort().map((id) => ({ id, weight: counted ? 1n : (trusts.get(id) as bigint) }));
  return { rules, validators, total: counted ? BigInt(validators.length) : total };
}

function checkRules(rules: PayloadRules): PayloadRules {
  if (rules?.chainId === undefined || !Array.isArray(rules.enabledKinds)) {
    throw CerebralError.invalidArgument(
      "A block payload is decoded under its network's chain identifier and enabled kinds, so that a transaction for another chain or of a kind the network refuses is refused: pass both.",
    );
  }
  if (rules.enabledSchemes !== undefined && !Array.isArray(rules.enabledSchemes)) {
    throw CerebralError.invalidArgument('enabledSchemes must be a list of key schemes, [0] or [0, 1], or left out.');
  }
  return { chainId: checkChainId(rules.chainId, 'chainId'), enabledKinds: rules.enabledKinds, enabledSchemes: rules.enabledSchemes };
}

/**
 * The block of `committed` once its certificate passes, with its payload: read
 * under the network's rules, held to the block's height and parent as the
 * node's `validate_block` holds it, each transaction signed by its signer (rule
 * G6). The signatures are a second check of a block's authenticity, apart from
 * the certificate: a wrong validator set still cannot carry a transaction made
 * in another account's name.
 */
function verifiedBlock(committed: CommittedBlock, network: CheckedNetwork): VerifiedBlock {
  measured('certificate', () => checkCertificate(committed, network));
  const { block, certificate } = committed;
  const payload = decodeBlockPayload(hexToBytes(block.payload), network.rules);
  if (payload.height !== block.height || payload.parentHash !== block.parent) {
    const detail = `the payload names height ${payload.height} and parent ${payload.parentHash}, its block height ${block.height} and parent ${block.parent}`;
    throw refused('payload_mismatch', `The node would refuse this block (payload_mismatch): ${detail}.`, detail);
  }
  payload.transactions.forEach((signed, index) => {
    if (!verifySignedTx(signed)) {
      throw refusedTransaction('signature_invalid', index, `its signature does not verify for its signer ${signed.tx.signer}`);
    }
  });
  return { block, certificate, payload };
}

/**
 * Refuse blocks other than those the node serves for `request`
 * (`BlockRequest::servable_range` in `crates/cerebral-state/src/sync.rs`): from
 * `fromHeight` (at least 1), one after another, none above `toHeight`. A node
 * stops early at its head, at its byte budget and at a gap, but never skips,
 * repeats or reorders a height. The blocks are one chain besides, as the node
 * applies them: each one's parent is the hash of the block before it.
 */
function checkAnswers(blocks: CommittedBlock[], request: BlockRequest): void {
  const first = request.fromHeight === 0n ? 1n : request.fromHeight;
  blocks.forEach(({ block }, index) => {
    const height = first + BigInt(index);
    if (block.height !== height || height > request.toHeight) {
      const detail = `block ${index} is at height ${block.height}, where the answer to heights ${request.fromHeight} to ${request.toHeight} holds height ${height}, if any`;
      throw refused('response_mismatch', `The block response does not answer its request (response_mismatch): ${detail}. Ask another peer.`, detail, index);
    }
    const before = blocks[index - 1];
    if (before !== undefined && block.parent !== blockHash(before.block)) {
      const detail = `the parent of block ${index} is not the hash of block ${index - 1}`;
      throw refused('parent_mismatch', `The blocks of the response are not one chain (parent_mismatch): ${detail}. Ask another peer.`, detail, index);
    }
  });
}

/** The node's `verify_certificate` (`crates/cerebral-state/src/chain.rs`), in its order. */
function checkCertificate({ block, certificate }: CommittedBlock, network: CheckedNetwork): void {
  const chainId = bytesToHex(fixedBytes(certificate.chainId, DIGEST_BYTES, 'certificate.chainId'));
  if (chainId !== network.rules.chainId) {
    throw refusedCertificate('wrong_chain', `it is for chain ${chainId}, not ${network.rules.chainId}`);
  }
  if (certificate.height !== block.height) {
    throw refusedCertificate('wrong_height', `its height ${certificate.height} differs from the block height ${block.height}`);
  }
  const digest = bytesToHex(fixedBytes(certificate.digest, DIGEST_BYTES, 'certificate.digest'));
  const hash = blockHash(block);
  if (digest !== hash) {
    throw refusedCertificate('wrong_digest', `its digest ${digest} differs from the block hash ${hash}`);
  }
  let previous = -1;
  let held = 0n;
  for (const { index, signature } of certificate.signers) {
    if (!Number.isInteger(index) || index <= previous) {
      throw refusedCertificate('unknown_signer', `signer index ${index} is out of ascending order`, index);
    }
    const validator = network.validators[index];
    if (validator === undefined) {
      throw refusedCertificate('unknown_signer', `signer index ${index} names no validator of the set of ${network.validators.length}`, index);
    }
    const message = domainHash(HashTag.Envelope, encodeCommitEnvelope(certificate, validator.id));
    if (!verifyEd25519Strict(fixedBytes(signature, 64, 'signature'), message, hexToBytes(validator.id))) {
      throw refusedCertificate('bad_signature', `the signature of signer index ${index} does not verify`, index);
    }
    previous = index;
    held += validator.weight;
  }
  if (3n * held <= 2n * network.total) {
    throw refusedCertificate('no_quorum', `its signers hold ${held} of ${network.total}, not more than two thirds`);
  }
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

function writeCertificate(w: Writer, certificate: CommitCertificate, label: string): void {
  const { signers } = certificate;
  if (signers.length > MAX_CERTIFICATE_SIGNERS) {
    throw CerebralError.invalidArgument(
      `${label}.signers holds at most ${MAX_CERTIFICATE_SIGNERS} commits; got ${signers.length}.`,
    );
  }
  w.u16(COMMIT_CERTIFICATE_VERSION);
  w.raw(fixedBytes(certificate.chainId, DIGEST_BYTES, `${label}.chainId`));
  w.u64(checkUnsigned(certificate.height, U64_MAX, `${label}.height`));
  w.u64(checkUnsigned(certificate.view, U64_MAX, `${label}.view`));
  w.raw(fixedBytes(certificate.digest, DIGEST_BYTES, `${label}.digest`));
  w.u64(BigInt(signers.length));
  signers.forEach(({ index, signature }, i) => {
    w.u32(checkU32(index, `${label}.signers[${i}].index`));
    const before = signers[i - 1];
    if (before !== undefined && index <= before.index) {
      throw CerebralError.invalidArgument(
        `${label}.signers must be in ascending order of index with no index twice; index ${index} follows ${before.index}.`,
      );
    }
    w.ed25519Signature(fixedBytes(signature, 64, `${label}.signers[${i}].signature`));
  });
}

function readCertificate(r: Reader): CommitCertificate {
  r.version(COMMIT_CERTIFICATE_VERSION, 'commit certificate version');
  let previous = -1;
  return {
    chainId: readDigest(r, 'certificate chain id'),
    height: r.u64('certificate height'),
    view: r.u64('certificate view'),
    digest: readDigest(r, 'certificate digest'),
    signers: r.seq(MAX_CERTIFICATE_SIGNERS, CERTIFICATE_SIGNER_BYTES, 'certificate signers', () => {
      const index = r.u32('certificate signer index');
      if (index <= previous) {
        throw refusedBlock('the certificate signers are not sorted by index without duplicates');
      }
      previous = index;
      return { index, signature: bytesToHex(r.ed25519Signature('certificate signature')) };
    }),
  };
}

function writeCommittedBlock(w: Writer, committed: CommittedBlock, label: string): void {
  writeBlock(w, committed.block, `${label}.block`);
  writeCertificate(w, committed.certificate, `${label}.certificate`);
}

function readCommittedBlock(r: Reader): CommittedBlock {
  return { block: readBlock(r), certificate: readCertificate(r) };
}

/** One transaction of a payload's list, which holds no lengths: its kind and account schemes give each one's (rules B1 and B2). */
function readPayloadTransaction(r: Reader, index: number, rules: PayloadRules): SignedTx {
  try {
    const head = r.peek(MAX_TX_BYTES);
    const { length } = frameTransaction(head, signedTxKind(head));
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

function refusedCertificate(reason: CertificateRefusalReason, detail: string, index?: number): CerebralError {
  return refused(
    reason,
    `The commit certificate fails its check (${reason}): ${detail}. A block whose certificate fails is not known to be committed; read it from another peer.`,
    detail,
    index,
  );
}

function refused(reason: string, message: string, detail: string, index?: number): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { details: { reason, detail, index } });
}
