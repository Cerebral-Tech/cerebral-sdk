// A stub for A11's tests slice: the names and types this slice's tests use from block, each function
// throwing until A11's implementation slices land (the brief's rules 6 and 7).

import { BLOCK_PAYLOAD_VERSION, BLOCK_REQUEST_BYTES, COMMIT_CERTIFICATE_VERSION, ENVELOPE_VERSION, MAX_BLOCK_RESPONSE_BYTES, MAX_BLOCKS_PER_RESPONSE, MAX_CERTIFICATE_SIGNERS, MAX_FRAME_BYTES, PHASE_CER_COMMIT } from './node.generated.js';
import { type SignedTx } from './tx.js';
import type { ChainId, Hex } from './types.js';

function notBuilt(name: string, ..._inputs: unknown[]): Error {
  return new Error(`A11: ${name} is not built yet`);
}

export { BLOCK_PAYLOAD_VERSION, BLOCK_REQUEST_BYTES, COMMIT_CERTIFICATE_VERSION, ENVELOPE_VERSION, MAX_BLOCK_RESPONSE_BYTES, MAX_BLOCKS_PER_RESPONSE, MAX_CERTIFICATE_SIGNERS, MAX_FRAME_BYTES, PHASE_CER_COMMIT, };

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
  trust: number | bigint;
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

/** The encoding of a block sync request (16 bytes). */
export function encodeBlockRequest(request: BlockRequest): Uint8Array {
  throw notBuilt('encodeBlockRequest', request);
}

/** Decode exactly one block sync request. */
export function decodeBlockRequest(bytes: Uint8Array): BlockRequest {
  throw notBuilt('decodeBlockRequest', bytes);
}

/** The block hash: `SHA-256("cerebral:block:v1" || 0x00 || block bytes)`, hex. */
export function blockHash(block: Block): Hex {
  throw notBuilt('blockHash', block);
}

/** The encoding of a block, whose hash under `cerebral:block:v1` is its block hash. */
export function encodeBlock(block: Block): Uint8Array {
  throw notBuilt('encodeBlock', block);
}

/** The encoding of a commit certificate, version 2. */
export function encodeCommitCertificate(certificate: CommitCertificate): Uint8Array {
  throw notBuilt('encodeCommitCertificate', certificate);
}

/** The encoding of a committed block: the block, then its certificate. */
export function encodeCommittedBlock(committed: CommittedBlock): Uint8Array {
  throw notBuilt('encodeCommittedBlock', committed);
}

/** The encoding of a block sync response. */
export function encodeBlockResponse(response: BlockResponse): Uint8Array {
  throw notBuilt('encodeBlockResponse', response);
}

/** The encoding of a block payload, version 2. */
export function encodeBlockPayload(payload: BlockPayload): Uint8Array {
  throw notBuilt('encodeBlockPayload', payload);
}

/** The commit envelope a validator signs for a certificate's fields. */
export function encodeCommitEnvelope(certificate: CommitCertificate, sender: Hex): Uint8Array {
  throw notBuilt('encodeCommitEnvelope', certificate, sender);
}

/** Decode exactly one block of at most {@link MAX_FRAME_BYTES}. */
export function decodeBlock(bytes: Uint8Array): Block {
  throw notBuilt('decodeBlock', bytes);
}

/** Decode exactly one commit certificate, version 2. It checks the form alone: {@link verifyCommittedBlock} checks the signatures and the quorum. */
export function decodeCommitCertificate(bytes: Uint8Array): CommitCertificate {
  throw notBuilt('decodeCommitCertificate', bytes);
}

/** Decode exactly one block payload, version 2, of at most {@link MAX_FRAME_BYTES}. */
export function decodeBlockPayload(bytes: Uint8Array, rules: PayloadRules): BlockPayload {
  throw notBuilt('decodeBlockPayload', bytes, rules);
}
