import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  blockHash,
  decodeBlock,
  decodeBlockPayload,
  decodeBlockRequest,
  decodeBlockResponse,
  decodeCommitCertificate,
  decodeCommittedBlock,
  encodeBlock,
  encodeBlockPayload,
  encodeBlockRequest,
  encodeBlockResponse,
  encodeCommitCertificate,
  encodeCommitEnvelope,
  encodeCommittedBlock,
  verifyCommittedBlock,
  type Network,
  type PayloadRules,
} from './block.js';
import {
  DecodeError,
  Reader,
  Writer,
  bytesToHex,
  decodeAddress,
  hexToBytes,
  normaliseHex,
} from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { networkFromGenesis } from './genesis.js';
import { domainHash } from './hash.js';
import { measurements, resetMeasurements } from './measure.js';
import { NODE_SOURCE } from './node.generated.js';
import { P256_N, ed25519PublicKey, ed25519Sign, ed25519Verify } from './test-helpers.js';
import {
  TX_KIND_OFFSET,
  TxKind,
  decodeSignedTx,
  encodeSignedTx,
  encodeTransaction,
  saltedReference,
  signedTxLength,
  transactionId,
  verifyP256Strict,
  verifySignedTx,
  checkReceivingAddress,
  type Transaction,
  type TxKindName,
} from './tx.js';
import { ed25519 } from '@noble/curves/ed25519';
import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha2';

// How long a busy machine may take for one test, whose work is computing alone.
vi.setConfig({ testTimeout: 60_000 });

// ---------------------------------------------------------------------------
// The golden vectors of cerebral-node, vendored by scripts/refresh-vectors.sh.
// ---------------------------------------------------------------------------

const VECTORS = new URL('../vectors/', import.meta.url);
const NODE_VECTORS = new URL('node/', VECTORS);

type Vector = Record<string, unknown> & { name: string; type?: string };

interface VectorFile {
  format: string;
  group: string;
  chain_id: string;
  vectors: Vector[];
}

function vectorFile(name: string): VectorFile {
  return JSON.parse(readFileSync(new URL(name, NODE_VECTORS), 'utf8')) as VectorFile;
}

/** The vector `name` of one of the node's files. */
function vector(file: VectorFile, name: string): Vector {
  const found = file.vectors.find((v) => v.name === name);
  if (!found) {
    throw new Error(`the node has no vector ${name}`);
  }
  return found;
}

/** The names of the vectors whose bytes a test of this file took. The last test holds the node's own list against it. */
const READ = new Set<string>();

function bytesOf(v: Vector): Uint8Array {
  READ.add(v.name);
  return hexToBytes(v['bytes_hex'] as string);
}

const vectorBytes = (file: VectorFile, name: string): Uint8Array => bytesOf(vector(file, name));

const transactions = vectorFile('transactions.json');
const consensus = vectorFile('consensus.json');
const state = vectorFile('state.json');
const genesis = vectorFile('genesis.json');
const signatures = vectorFile('signatures.json');
const names = vectorFile('names.json');
const identity = vectorFile('identity.json');
const transactionsP256 = vectorFile('transactions_p256.json');
const signaturesP256 = vectorFile('signatures_p256.json');

const TX_TAG = 'cerebral:tx:v2';
const KIND_NAME = new Map<number, TxKindName>(
  (Object.entries(TxKind) as Array<[TxKindName, number]>).map(([name, tag]) => [tag, name]),
);
const U64_FIELDS = new Set(['windowBlocks', 'periodBlocks', 'termBlocks', 'expiresAt']);
const U128_FIELDS = new Set(['amount', 'amountToSender', 'capPerPeriod']);

function camel(name: string): string {
  return name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** The fields of a vector that name an account. */
const ACCOUNT_FIELDS = new Set(['to', 'payee', 'subject']);

/**
 * Build the SDK transaction from a vector's `fields`, in the vector's own units.
 * `transactions.json` holds bare Ed25519 keys, so `prefix` puts `00` in front;
 * `transactions_p256.json` holds encoded accounts.
 */
function transactionFromFields(fields: Record<string, unknown>, prefix = '00'): Transaction {
  const kind = KIND_NAME.get(fields['kind'] as number);
  if (!kind) {
    throw new Error(`vector kind ${String(fields['kind'])} is not assigned`);
  }
  const body: Record<string, unknown> = { type: kind };
  for (const [key, value] of Object.entries(fields['body'] as Record<string, string>)) {
    const name = camel(key);
    body[name] = U64_FIELDS.has(name) || U128_FIELDS.has(name) ? BigInt(value) : ACCOUNT_FIELDS.has(name) ? prefix + value : value;
  }
  return {
    chainId: fields['chain_id'] as string,
    signer: prefix + (fields['signer'] as string),
    nonce: BigInt(fields['nonce'] as string),
    body: body as unknown as Transaction['body'],
  };
}

/** The details of the error a call refuses with, or undefined when it returns. */
function refusal(fn: () => unknown): CerebralError['details'] {
  try {
    fn();
  } catch (error) {
    if (CerebralError.is(error)) {
      return error.details;
    }
    throw error;
  }
  return undefined;
}

const refusalReason = (fn: () => unknown): string | undefined => refusal(fn)?.reason;

const signedVectors = [transactions, names, identity].flatMap(({ vectors }) => vectors).filter((v) => v.type === 'SignedTx');
const refusedVectors = transactions.vectors.filter((v) => v.type === 'RefusedTx');

/** The rules the node checks a refusal vector under (crates/cerebral-cli/tests/golden_vectors.rs). */
const ONE_KIND: PayloadRules = { chainId: transactions.chain_id, enabledKinds: [0x01] };
const TEN_KINDS: PayloadRules = {
  chainId: transactions.chain_id,
  enabledKinds: [0x01, 0x02, 0x10, 0x11, 0x12, 0x13, 0x14, 0x20, 0x21, 0x22],
};
/** With the kinds that a network may add: an attestation and a name. */
const ALL_KINDS: PayloadRules = { ...TEN_KINDS, enabledKinds: [...(TEN_KINDS.enabledKinds ?? []), 0x30, 0x40] };
const TEN_KIND_VECTORS = new Set(['tx_refused_kind_swapped', 'tx_refused_trailing_byte', 'tx_refused_truncated']);

describe('vendored golden vectors', () => {
  it('match the checksums recorded when they were copied from cerebral-node', () => {
    const sums = readFileSync(new URL('SHA256SUMS', VECTORS), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(/\s+/) as [string, string]);
    expect(sums.length).toBeGreaterThan(0);
    for (const [sum, file] of sums) {
      const actual = createHash('sha256').update(readFileSync(new URL(file, NODE_VECTORS))).digest('hex');
      expect(actual, `vectors/node/${file} was edited; run scripts/refresh-vectors.sh instead`).toBe(sum);
    }
    const listed = sums.map(([, file]) => file).sort();
    expect(readdirSync(NODE_VECTORS).sort()).toEqual(listed);
  });

  it('come from the cerebral-node commit that the values of node.generated.ts were read from', () => {
    const source = readFileSync(new URL('SOURCE', VECTORS), 'utf8');
    expect(source).toMatch(/^repo=Cerebral-Tech\/cerebral-node$/m);
    expect(source).toMatch(/^commit=[0-9a-f]{40}$/m);
    expect(source).toContain(`\ncommit=${NODE_SOURCE}\n`);
    expect(source).toMatch(/^path=crates\/cerebral-consensus-core\/tests\/vectors$/m);
  });

  it('carry the format this reader understands', () => {
    for (const file of [names, identity, transactions, consensus, state, genesis, signatures, transactionsP256, signaturesP256]) {
      expect(file.format).toBe('cerebral-golden-vectors/1');
    }
    expect(signedVectors.length).toBe(16);
    expect([names.chain_id, identity.chain_id]).toEqual([transactions.chain_id, transactions.chain_id]);
    expect(refusedVectors.length).toBe(15);
    expect(signatures.chain_id).toBe(transactions.chain_id);
    expect(signatures.vectors.length).toBe(8);
    expect(transactionsP256.chain_id).toBe(transactions.chain_id);
    expect(transactionsP256.vectors.length).toBe(14);
    expect(signaturesP256.vectors.length).toBe(13);
  });

  it('sign for the chain identifier of the first genesis build, the hash of its genesis bytes', () => {
    const builds = vector(genesis, 'genesis_launch_nonce')['builds'] as Array<{
      chain_id: string;
      genesis_hex: string;
    }>;
    expect(builds.length).toBe(2);
    expect(builds[0]?.chain_id).toBe(transactions.chain_id);
    for (const build of builds) {
      expect(bytesToHex(domainHash('cerebral:genesis:v1', hexToBytes(build.genesis_hex)))).toBe(build.chain_id);
    }
    expect(builds[0]?.chain_id).not.toBe(builds[1]?.chain_id);
  });
});

describe('golden vectors: signed transactions', () => {
  it.each(signedVectors.map((v) => [v.name, v] as const))('%s encodes to the node bytes', (_, v) => {
    const tx = transactionFromFields(v['fields'] as Record<string, unknown>);
    expect(bytesToHex(encodeTransaction(tx))).toBe(v['tx_hex']);
    expect(transactionId(tx)).toBe(v['tx_id']);
    const bytes = encodeSignedTx({ tx, signature: v['signature_hex'] as string });
    expect(bytes).toEqual(bytesOf(v));
    expect(bytes.length).toBe(v['length']);
    expect(signedTxLength(tx.body.type)).toBe(v['length']);
  });

  it.each(signedVectors.map((v) => [v.name, v] as const))('%s decodes to its fields and re-encodes', (_, v) => {
    const bytes = bytesOf(v);
    const decoded = decodeSignedTx(bytes, ALL_KINDS);
    expect(decoded.tx).toEqual(transactionFromFields(v['fields'] as Record<string, unknown>));
    expect(decoded.signature).toBe(v['signature_hex']);
    expect(encodeSignedTx(decoded)).toEqual(bytes);
  });

  it.each(signedVectors.map((v) => [v.name, v] as const))(
    '%s is signed over the cerebral:tx:v2 digest, which is the transaction id',
    (_, v) => {
      const seed = hexToBytes(v['signing_seed'] as string);
      const fields = v['fields'] as Record<string, unknown>;
      expect(bytesToHex(ed25519PublicKey(seed))).toBe(fields['signer']);
      const digest = domainHash(TX_TAG, hexToBytes(v['tx_hex'] as string));
      expect(bytesToHex(digest)).toBe(v['tx_id']);
      // Ed25519 is deterministic, so signing the digest reproduces the node's signature.
      expect(bytesToHex(ed25519Sign(seed, digest))).toBe(v['signature_hex']);
    },
  );
});

describe('golden vectors: chain binding', () => {
  const otherChain = 'ee'.repeat(32);
  // With the signed transactions, the node's one of each reserved kind: refused for its kind alone, it is signed as they are.
  const signedByTheNode = [...signedVectors, ...refusedVectors.filter((v) => v.name.startsWith('tx_refused_kind_reserved_'))];

  it('g5_hold a signed transaction of every kind', () => {
    const kinds = signedByTheNode.map((v) => decodeSignedTx(bytesOf(v)).tx.body.type);
    expect(new Set(kinds)).toEqual(new Set(Object.keys(TxKind)));
  });

  it.each(signedByTheNode.map((v) => [v.name, v] as const))(
    'g5_%s, signed for one chain_id, fails verification on another and is refused there as wrong_chain',
    (_, v) => {
      const signed = decodeSignedTx(bytesOf(v), { chainId: transactions.chain_id });
      expect(encodeSignedTx(signed)).toEqual(bytesOf(v));
      const moved = { ...signed, tx: { ...signed.tx, chainId: otherChain } };
      expect(verifySignedTx(signed)).toBe(true);
      expect(verifySignedTx(moved)).toBe(false);
      // The same by node:crypto, apart from the code under test.
      const verifies = (id: string): boolean => ed25519Verify(hexToBytes(signed.tx.signer.slice(2)), hexToBytes(id), hexToBytes(signed.signature));
      expect([verifies(transactionId(signed.tx)), verifies(transactionId(moved.tx))]).toEqual([true, false]);
      expect(refusalReason(() => decodeSignedTx(bytesOf(v), { chainId: otherChain }))).toBe('wrong_chain');
    },
  );
});

describe('golden vectors: refused transactions', () => {
  it.each(refusedVectors.map((v) => [v.name, v] as const))('%s is refused with its reason', (name, v) => {
    const bytes = bytesOf(v);
    const rules = v['reason'] === 'kind_not_enabled' || TEN_KIND_VECTORS.has(name) ? TEN_KINDS : ONE_KIND;
    if (v['reason'] === 'signature_invalid') {
      // Rule G6: the decoder refuses a signature scheme byte other than the
      // signer's, and verifySignedTx refuses a signature that fails to verify.
      const atDecode = refusalReason(() => decodeSignedTx(bytes, rules));
      if (atDecode !== undefined) {
        expect(atDecode, name).toBe('signature_invalid');
        return;
      }
      expect(verifySignedTx(decodeSignedTx(bytes, rules))).toBe(false);
      return;
    }
    expect(refusalReason(() => decodeSignedTx(bytes, rules))).toBe(v['reason']);
  });
});

describe('golden vectors: signature scheme byte', () => {
  // A scheme 0 payment with its signature scheme byte rewritten to 1, on the
  // vectors' chain and on another (ADR-011 rule G6, judged after G5).
  it('tx_refused_signature_scheme_1 decodes past G4 and is refused at G6', () => {
    const bytes = vectorBytes(transactions, 'tx_refused_signature_scheme_1');
    expect(bytes[bytes.length - 65]).toBe(1);
    expect(refusalReason(() => decodeSignedTx(bytes, ONE_KIND))).toBe('signature_invalid');
    expect(refusalReason(() => decodeSignedTx(bytes))).toBe('signature_invalid');
  });

  it('tx_refused_signature_scheme_1_wrong_chain is refused at G5 before G6', () => {
    const bytes = vectorBytes(transactions, 'tx_refused_signature_scheme_1_wrong_chain');
    expect(bytes[bytes.length - 65]).toBe(1);
    expect(refusalReason(() => decodeSignedTx(bytes, ONE_KIND))).toBe('wrong_chain');
    // Without a chain to check, the scheme byte is what refuses it.
    expect(refusalReason(() => decodeSignedTx(bytes))).toBe('signature_invalid');
  });
});

describe('golden vectors: Ed25519 verification rule', () => {
  // signatures.json of cerebral-node (ADR-010 note 17): each refused vector
  // passes every rule before G6, so the SDK must decode it and then give the
  // node's answer from verifySignedTx alone.
  it.each(signatures.vectors.map((v) => [v.name, v] as const))('%s gets the node answer', (name, v) => {
    const decoded = decodeSignedTx(bytesOf(v), ONE_KIND);
    expect(decoded.tx.signer).toBe(`00${v['public_key_hex']}`);
    expect(transactionId(decoded.tx)).toBe(v['tx_id']);
    expect(decoded.signature).toBe(v['signature_hex']);
    if (v.type === 'RefusedTx') {
      expect(v['reason'], name).toBe('signature_invalid');
      expect(verifySignedTx(decoded), name).toBe(false);
    } else {
      expect(v.type).toBe('SignedTx');
      expect(verifySignedTx(decoded), name).toBe(true);
    }
  });

  it('holds cases where the cofactored RFC 8032 check alone would accept', () => {
    // noble with zip215: false runs the cofactored equation. These two
    // vectors pass it, so verifySignedTx refuses them by its own checks.
    for (const name of ['sig_refused_torsion_on_r', 'sig_refused_small_order_r']) {
      const v = vector(signatures, name);
      const ok = ed25519.verify(
        hexToBytes(v['signature_hex'] as string),
        hexToBytes(v['tx_id'] as string),
        hexToBytes(v['public_key_hex'] as string),
        { zip215: false },
      );
      expect(ok, name).toBe(true);
    }
  });
});

describe('golden vectors: transactions of scheme 1', () => {
  const vectors = transactionsP256.vectors.map((v) => [v.name, v] as const);
  const RULES = { chainId: transactionsP256.chain_id, enabledSchemes: [0, 1] };
  const scheme1Accounts = (tx: Transaction): number =>
    [tx.signer, ...Object.entries(tx.body).flatMap(([name, value]) => (ACCOUNT_FIELDS.has(name) ? [value as string] : []))].filter((a) =>
      a.startsWith('01'),
    ).length;

  it('hold every kind, and a payment in each direction between the schemes', () => {
    const txs = transactionsP256.vectors.map((v) => transactionFromFields(v['fields'] as Record<string, unknown>, ''));
    expect(new Set(txs.map((tx) => tx.body.type))).toEqual(new Set(Object.keys(TxKind)));
    const pairs = txs.flatMap((tx) => (tx.body.type === 'InstantPayment' ? [tx.signer.slice(0, 2) + tx.body.to.slice(0, 2)] : []));
    expect(pairs.sort()).toEqual(['0001', '0100', '0101']);
  });

  it.each(vectors)('%s encodes to the node bytes', (_, v) => {
    const tx = transactionFromFields(v['fields'] as Record<string, unknown>, '');
    expect(bytesToHex(encodeTransaction(tx))).toBe(v['tx_hex']);
    expect(transactionId(tx)).toBe(v['tx_id']);
    const bytes = encodeSignedTx({ tx, signature: v['signature_hex'] as string });
    expect(bytes).toEqual(bytesOf(v));
    expect(bytes.length).toBe(v['length']);
    expect(signedTxLength(tx.body.type, scheme1Accounts(tx))).toBe(v['length']);
  });

  it.each(vectors)('%s decodes to its fields, re-encodes and verifies', (_, v) => {
    const bytes = bytesOf(v);
    const decoded = decodeSignedTx(bytes, RULES);
    expect(decoded.tx).toEqual(transactionFromFields(v['fields'] as Record<string, unknown>, ''));
    expect(decoded.signature).toBe(v['signature_hex']);
    expect(encodeSignedTx(decoded)).toEqual(bytes);
    expect(verifySignedTx(decoded)).toBe(true);
    expect(verifySignedTx({ ...decoded, tx: { ...decoded.tx, chainId: 'ee'.repeat(32) } })).toBe(false);
  });

  it.each(vectors)('%s is refused where scheme 1 is left out, and with one byte more or less', (_, v) => {
    const bytes = bytesOf(v);
    for (const rules of [{}, { enabledSchemes: [0] }]) {
      expect(refusalReason(() => decodeSignedTx(bytes, rules))).toBe('bad_tx_encoding');
    }
    expect(refusalReason(() => decodeSignedTx(new Uint8Array([...bytes, 0]), RULES))).toBe('bad_tx_encoding');
    expect(refusalReason(() => decodeSignedTx(bytes.slice(0, -1), RULES))).toBe('bad_tx_encoding');
  });

  it.each(vectors)('%s has the signature its test key makes', (_, v) => {
    const id = hexToBytes(v['tx_id'] as string);
    const signature =
      v['signature_scheme'] === 1
        ? p256.sign(sha256(id), hexToBytes(v['signing_scalar'] as string), { lowS: true }).toBytes('compact')
        : ed25519Sign(hexToBytes(v['signing_seed'] as string), id);
    expect(bytesToHex(signature)).toBe(v['signature_hex']);
  });

  it('cs2_refuses the high s twin of a signature that verifies', () => {
    const decoded = decodeSignedTx(bytesOf(vector(transactionsP256, 'tx_instant_payment_scheme_1')), RULES);
    const s = BigInt(`0x${decoded.signature.slice(64)}`);
    const high = decoded.signature.slice(0, 64) + (P256_N - s).toString(16).padStart(64, '0');
    expect(verifySignedTx({ ...decoded, signature: high })).toBe(false);
  });
});

describe('golden vectors: key scheme 1, ECDSA P-256', () => {
  const vectors = signaturesP256.vectors.map((v) => [v.name, v] as const);

  /** A payment with the vector's key as its signer, and the vector's signature. */
  function paymentOf(v: Vector): Uint8Array {
    const payment = vectorBytes(transactions, 'tx_instant_payment');
    return new Uint8Array([
      ...payment.slice(0, TX_KIND_OFFSET + 1),
      ...hexToBytes(v['encoded_key_hex'] as string),
      ...payment.slice(TX_KIND_OFFSET + 34, -65),
      ...hexToBytes(v['encoded_signature_hex'] as string),
    ]);
  }

  it('cs4_g4_refuses the key of every vector, as a node does whose genesis file leaves scheme 1 out', () => {
    expect(signaturesP256.format).toBe('cerebral-golden-vectors/1');
    expect(signaturesP256.vectors).toHaveLength(13);
    // The one vector judged under a genesis file without scheme 1 gives that node's answer.
    const leftOut = vector(signaturesP256, 'sig_p256_scheme_disabled_refused');
    expect(leftOut['enabled_schemes']).toEqual([0]);
    for (const v of signaturesP256.vectors) {
      const bytes = paymentOf(v);
      expect(bytes[TX_KIND_OFFSET + 1], v.name).toBe(1);
      expect(refusal(() => decodeSignedTx(bytes)), v.name).toMatchObject({
        reason: leftOut['reason'],
        detail: 'scheme_disabled while reading signer',
      });
    }
  });

  it.each(vectors)('%s gets the node reason from a transaction of its key and signature', (name, v) => {
    const rules = { enabledSchemes: v['enabled_schemes'] as number[] };
    const bytes = paymentOf(v);
    const atDecode = refusalReason(() => decodeSignedTx(bytes, rules));
    if (atDecode !== undefined) {
      expect(atDecode, name).toBe(v['reason']);
      return;
    }
    // The vector signs its own message, not this payment, so the signature fails here whatever its verdict.
    expect(verifySignedTx(decodeSignedTx(bytes, rules)), name).toBe(false);
    expect(v['reason'] ?? 'signature_invalid', name).toBe('signature_invalid');
  });

  it.each(vectors.filter(([name]) => !/scheme_(mismatch|disabled)/.test(name)))('%s gets the node verdict over its digest', (_, v) => {
    const verdict = verifyP256Strict(
      hexToBytes(v['encoded_signature_hex'] as string).slice(1),
      hexToBytes(v['digest_hex'] as string),
      hexToBytes(v['encoded_key_hex'] as string).slice(1),
    );
    expect(verdict).toBe(v['verdict'] === 'accepted');
  });

  it.each(vectors)('cs1_%s has a key that receives funds exactly when the node takes it', (_, v) => {
    const address = v['encoded_key_hex'] as string;
    if (v['key_refused']) {
      expect(refusalReason(() => checkReceivingAddress(address, 'to'))).toBe('not_a_p256_point');
    } else {
      expect(checkReceivingAddress(address, 'to')).toBe(address);
    }
  });
});

describe('golden vectors: blocks, block payloads, certificates and block sync', () => {
  /** The network of the node's genesis.bin build 0, whose chain every vector is signed for, or of build 1, the same validators under another launch nonce. */
  const sampleNetwork = (index: 0 | 1): Network => {
    const builds = vector(genesis, 'genesis_launch_nonce')['builds'] as Array<Record<string, string>>;
    const build = builds[index] as Record<string, string>;
    return networkFromGenesis(hexToBytes(build['genesis_bin_hex'] as string), build['chain_id'] as string);
  };

  it('i16_block decodes, re-encodes byte for byte, and hashes to its block hash', () => {
    const bytes = vectorBytes(consensus, 'block');
    const block = decodeBlock(bytes);
    expect(encodeBlock(block)).toEqual(bytes);
    expect(blockHash(block)).toBe(vector(consensus, 'block')['block_hash']);
    const payload = decodeBlockPayload(hexToBytes(block.payload), ONE_KIND);
    expect(encodeBlockPayload(payload)).toEqual(hexToBytes(block.payload));
    expect([payload.height, payload.parentHash]).toEqual([block.height, block.parent]);
  });

  it('i16_block_request decodes to heights 1 to 64 and re-encodes byte for byte', () => {
    const bytes = vectorBytes(consensus, 'block_request');
    expect(decodeBlockRequest(bytes)).toEqual({ fromHeight: 1n, toHeight: 64n });
    expect(encodeBlockRequest({ fromHeight: 1n, toHeight: 64n })).toEqual(bytes);
  });

  it('i16_b2_block_payload_v2_mixed_kinds decodes, re-encodes byte for byte, and frames its three transactions by their kinds', () => {
    const bytes = vectorBytes(transactions, 'block_payload_v2_mixed_kinds');
    const payload = decodeBlockPayload(bytes, TEN_KINDS);
    expect(encodeBlockPayload(payload)).toEqual(bytes);
    expect(payload).toMatchObject({ height: 1n, parentHash: '0b'.repeat(32), postRoot: '0c'.repeat(32) });
    expect(payload.transactions.map((signed) => signed.tx.body.type)).toEqual(['MandateCancel', 'MandateCreate', 'InstantPayment']);
  });

  it.each([
    ['block_refused_unknown_kind', 'unknown_kind', 1],
    ['block_refused_reserved_kind', 'kind_not_enabled', 1],
    ['block_refused_trailing_bytes', 'bad_block_encoding', undefined],
    ['block_refused_count_over', 'bad_block_encoding', undefined],
  ])('b3_b4_%s is refused as %s', (name, reason, index) => {
    const got = refusal(() => decodeBlockPayload(vectorBytes(transactions, name), TEN_KINDS));
    expect([got?.reason, got?.index]).toEqual([reason, index]);
  });

  it('i16_commit_certificate_v2 decodes to its fields and re-encodes byte for byte', () => {
    const bytes = vectorBytes(consensus, 'commit_certificate_v2');
    const fields = vector(consensus, 'commit_certificate_v2')['fields'] as Record<string, unknown>;
    const certificate = decodeCommitCertificate(bytes);
    expect(certificate).toEqual({ chainId: fields['chain_id'], height: 1n, view: 0n, digest: fields['digest'], signers: fields['signers'] });
    expect(certificate.signers).toHaveLength(3);
    expect(encodeCommitCertificate(certificate)).toEqual(bytes);
  });

  it('c1_envelope_v2_commit is the envelope the first signer of the certificate signed, and its hash is what the signature covers', () => {
    const v = vector(consensus, 'envelope_v2_commit');
    const certificate = decodeCommitCertificate(vectorBytes(consensus, 'commit_certificate_v2'));
    const envelope = encodeCommitEnvelope(certificate, (v['fields'] as Record<string, string>)['sender'] as string);
    expect(bytesToHex(envelope)).toBe(v['envelope_hex']);
    expect(bytesToHex(domainHash('cerebral:envelope:v2', envelope))).toBe(v['signed_hash_hex']);
    expect(certificate.signers[0]?.signature).toBe(v['signature_hex']);
  });

  it("c2_q1_the certificate verifies for its block under the network of its genesis file, and not under another chain's", () => {
    const committed = { block: decodeBlock(vectorBytes(consensus, 'block')), certificate: decodeCommitCertificate(vectorBytes(consensus, 'commit_certificate_v2')) };
    expect(() => verifyCommittedBlock(committed, sampleNetwork(0))).not.toThrow();
    expect(refusalReason(() => verifyCommittedBlock(committed, sampleNetwork(1)))).toBe('wrong_chain');
  });

  it('c2_i16_committed_block and block_response read under that network, and re-encode byte for byte', () => {
    const bytes = vectorBytes(consensus, 'committed_block');
    const committed = decodeCommittedBlock(bytes, sampleNetwork(0));
    expect(encodeCommittedBlock(committed)).toEqual(bytes);
    expect(committed.block).toEqual(decodeBlock(vectorBytes(consensus, 'block')));
    expect(committed.payload.transactions.map((signed) => signed.tx.body.type)).toEqual(['InstantPayment']);
    const answer = vectorBytes(consensus, 'block_response');
    const response = decodeBlockResponse(answer, sampleNetwork(0), decodeBlockRequest(vectorBytes(consensus, 'block_request')));
    expect(response).toEqual({ blocks: [committed] });
    expect(encodeBlockResponse(response)).toEqual(answer);
  });

  it('c1_c2_committed_block is refused with any one of its bytes changed, and cut short at every length', () => {
    const bytes = vectorBytes(consensus, 'committed_block');
    const network = sampleNetwork(0);
    for (let at = 0; at < bytes.length; at++) {
      const changed = bytes.slice();
      changed[at] = (changed[at] as number) ^ 1;
      expect(refusal(() => decodeCommittedBlock(changed, network)), `byte ${at}`).toBeDefined();
      expect(refusalReason(() => decodeCommittedBlock(bytes.slice(0, at), network)), `${at} bytes`).toBe('bad_block_encoding');
    }
  });

  it('c2_counts each read under block and each certificate check under certificate, passed and refused', () => {
    const networks = [sampleNetwork(0), sampleNetwork(1)] as const;
    const bytes = vectorBytes(consensus, 'committed_block');
    resetMeasurements();
    decodeCommittedBlock(bytes, networks[0]);
    decodeBlockResponse(vectorBytes(consensus, 'block_response'), networks[0], { fromHeight: 1n, toHeight: 64n });
    expect(refusalReason(() => decodeCommittedBlock(bytes, networks[1]))).toBe('wrong_chain');
    expect(refusalReason(() => decodeCommittedBlock(bytes.slice(1), networks[0]))).toBe('bad_block_encoding');
    expect(measurements()).toEqual({
      'block:bad_block_encoding': 1,
      'block:ok': 2,
      'block:wrong_chain': 1,
      'certificate:ok': 2,
      'certificate:wrong_chain': 1,
    });
  });
});

describe('golden vectors: transaction list framing', () => {
  it('splits into transactions of the fixed length of each kind', () => {
    const v = vector(transactions, 'block_payload_v2_mixed_kinds');
    const list = hexToBytes(v['transaction_list_hex'] as string);
    const offsets = v['offsets'] as number[];
    const count = new Reader(list).u64('count');
    expect(count).toBe(BigInt(offsets.length));
    const kinds: string[] = [];
    let at = 8;
    for (const offset of offsets) {
      expect(at).toBe(offset);
      const kind = KIND_NAME.get(list[offset + 34] as number) as TxKindName;
      const end = offset + signedTxLength(kind);
      const tx = decodeSignedTx(list.slice(offset, end));
      expect(encodeSignedTx(tx)).toEqual(list.slice(offset, end));
      kinds.push(tx.tx.body.type);
      at = end;
    }
    expect(at).toBe(list.length);
    expect(kinds).toEqual(['MandateCancel', 'MandateCreate', 'InstantPayment']);
  });
});

describe('golden vectors: salted reference', () => {
  it('matches rule PD3 under cerebral:reference:v1', () => {
    const v = vector(state, 'reference_salted_hash');
    expect(saltedReference(v['salt'] as string, v['text'] as string)).toBe(v['reference']);
  });
});

// ---------------------------------------------------------------------------
// Primitives.
// ---------------------------------------------------------------------------

describe('hex helpers', () => {
  it('round-trips bytes to hex and back', () => {
    const bytes = new Uint8Array([0x00, 0x0f, 0xff, 0xa5]);
    expect(bytesToHex(bytes)).toBe('000fffa5');
    expect(hexToBytes('000fffa5')).toEqual(bytes);
  });

  it('strips a 0x prefix and lower-cases', () => {
    expect(normaliseHex('0xABCD')).toBe('abcd');
  });

  it('rejects odd-length hex with a specific message', () => {
    expect(() => normaliseHex('abc', 'field')).toThrowError(/even number of hex digits/);
  });

  it('rejects non-hex characters', () => {
    expect(() => hexToBytes('zz')).toThrowError(/hex string/);
  });
});

describe('decodeAddress', () => {
  it('accepts an account of either scheme, as its scheme byte and key', () => {
    expect(decodeAddress(`00${'01'.repeat(32)}`, 'from')).toHaveLength(33);
    expect(decodeAddress(`01${'02'.repeat(33)}`, 'from')).toHaveLength(34);
  });

  it('refuses a bare 32-byte key, saying to put 00 in front', () => {
    expect(() => decodeAddress('01'.repeat(32), 'from')).toThrowError(/^from is a bare 32-byte key.*put 00 in front/);
  });

  it('refuses a length that does not fit its scheme, and a scheme that is not assigned', () => {
    for (const value of [`01${'02'.repeat(32)}`, `00${'02'.repeat(33)}`, '']) {
      expect(() => decodeAddress(value, 'from'), value).toThrowError(/^from must be an account/);
    }
    expect(() => decodeAddress(`02${'02'.repeat(32)}`, 'from')).toThrowError(/^from has account scheme 2, which is not assigned/);
  });

  it('rejects a wrong-length address naming the field', () => {
    try {
      decodeAddress('00', 'from');
      throw new Error('expected throw');
    } catch (error) {
      expect(CerebralError.is(error)).toBe(true);
      expect((error as CerebralError).code).toBe(CerebralErrorCode.InvalidArgument);
      expect((error as CerebralError).message).toContain('from');
      expect((error as CerebralError).message).toContain('32-byte');
      expect((error as CerebralError).message).toContain('got 1 byte');
    }
  });
});

describe('Writer and Reader', () => {
  it('write fixed-width little-endian integers', () => {
    const w = new Writer();
    w.u16(2);
    w.u64(1n);
    w.u128(500n);
    expect(bytesToHex(w.bytes())).toBe('0200' + '01' + '00'.repeat(7) + 'f401' + '00'.repeat(14));
    const r = new Reader(w.bytes());
    expect(r.u16('a')).toBe(2);
    expect(r.u64('b')).toBe(1n);
    expect(r.u128('c')).toBe(500n);
    r.finish('value');
  });

  it('round-trip the u64 and u128 maxima', () => {
    const w = new Writer();
    w.u64((1n << 64n) - 1n);
    w.u128((1n << 128n) - 1n);
    expect(bytesToHex(w.bytes())).toBe('ff'.repeat(24));
    const r = new Reader(w.bytes());
    expect(r.u64('a')).toBe((1n << 64n) - 1n);
    expect(r.u128('b')).toBe((1n << 128n) - 1n);
  });

  it('refuse a value that does not fit its width', () => {
    expect(() => new Writer().u64(1n << 64n)).toThrow(RangeError);
    expect(() => new Writer().u128(-1n)).toThrow(RangeError);
  });

  it('write a little-endian u32, and refuse a number that is not one', () => {
    const w = new Writer();
    w.u32(0x01020304);
    w.u32(0xffffffff);
    w.u32(0);
    expect(bytesToHex(w.bytes())).toBe('04030201' + 'ffffffff' + '00000000');
    expect(() => new Writer().u32(0x100000000)).toThrow('value 4294967296 does not fit 4 bytes');
    expect(() => new Writer().u32(-1)).toThrow('value -1 does not fit 4 bytes');
    expect(() => new Writer().u32(1.5)).toThrow('value 1.5 is not an integer');
    expect(() => new Writer().u32(Number.NaN)).toThrow('value NaN is not an integer');
  });

  it('refuse to read past the end', () => {
    expect(() => new Reader(new Uint8Array(7)).u64('nonce')).toThrow(DecodeError);
  });

  it('refuse trailing bytes at finish', () => {
    const r = new Reader(new Uint8Array(3));
    r.u16('a');
    expect(() => r.finish('value')).toThrowError(/trailing_bytes/);
  });

  it('accept scheme 0, refuse scheme 1 as disabled and any other scheme as unknown', () => {
    const key = new Uint8Array(33);
    expect(new Reader(key).ed25519Key('signer')).toHaveLength(32);
    key[0] = 1;
    expect(() => new Reader(key).ed25519Key('signer')).toThrowError(/scheme_disabled/);
    for (const scheme of [2, 0x7f, 0xff]) {
      key[0] = scheme;
      expect(() => new Reader(key).ed25519Key('signer')).toThrowError(/scheme_unknown/);
    }
  });
});

// Last in this file, so that every test above has run: vitest runs a file's tests in their order.
describe('golden vectors: none left out', () => {
  it('every tx_ and block_ vector of the node was read by a test of this file', () => {
    const names = readdirSync(NODE_VECTORS)
      .filter((file) => file.endsWith('.json'))
      .flatMap((file) => vectorFile(file).vectors.map((v) => v.name))
      .filter((name) => /^(tx|block)_/.test(name));
    expect(names.filter((name) => !READ.has(name))).toEqual([]);
    expect(names).toHaveLength(52);
  });
});
