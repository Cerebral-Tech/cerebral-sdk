import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BLOCK_REQUEST_BYTES,
  MAX_BLOCKS_PER_RESPONSE,
  MAX_BLOCK_RESPONSE_BYTES,
  MAX_CERTIFICATE_SIGNERS,
  MAX_FRAME_BYTES,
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
  type Block,
  type BlockPayload,
  type BlockRequest,
  type CommitCertificate,
  type CommittedBlock,
  type Network,
  type PayloadRules,
} from './block.js';
import { Writer, bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { GENESIS_NETWORKS, networkFromGenesis } from './genesis.js';
import { measurements, resetMeasurements } from './measure.js';
import { domainHash } from './hash.js';
import { ed25519PublicKey, ed25519Sign } from './test-helpers.js';
import { TxKind, decodeSignedTx, type SignedTx } from './tx.js';

// A fixture made on its first use inside a test, so this file loads before the code it tests exists
// (the brief's rule 7, tests first); a fixture whose making throws throws again at each use.
const once = <T>(make: () => T): (() => T) => {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
};

// One signed transaction of each length class, from the node's vectors.
type Vectors = { chain_id: string; vectors: Array<Record<string, unknown> & { name: string }> };
const vectorFile = (name: string): Vectors => JSON.parse(readFileSync(new URL(`../vectors/node/${name}.json`, import.meta.url), 'utf8')) as Vectors;
const transactions = vectorFile('transactions');
const signedBytes = (name: string): Uint8Array =>
  hexToBytes(transactions.vectors.find((v) => v.name === name)?.['bytes_hex'] as string);
const PAYMENT = decodeSignedTx(signedBytes('tx_instant_payment'));
const PAYMENT_BYTES = signedBytes('tx_instant_payment');
const REFUND_BYTES = signedBytes('tx_refund');
const CHAIN = transactions.chain_id;
const RULES: PayloadRules = { chainId: CHAIN, enabledKinds: [0x01, 0x02] };

// Validators with fixed test seeds, those of the node's sample network (0x11 to 0x14) and one
// more, each list sorted by id as the node sorts a validator set. The signatures below are
// made with node:crypto, apart from the noble code that checks them.
type Key = { seed: Uint8Array; id: string };
const key = (s: number): Key => {
  const seed = new Uint8Array(32).fill(s);
  return { seed, id: bytesToHex(ed25519PublicKey(seed)) };
};
const byId = (a: Key, b: Key): number => (a.id < b.id ? -1 : 1);
const FOUR = [0x11, 0x12, 0x13, 0x14].map(key).sort(byId);
const FIVE = [0x11, 0x12, 0x13, 0x14, 0x15].map(key).sort(byId);
const SIX = [0x11, 0x12, 0x13, 0x14, 0x15, 0x16].map(key).sort(byId);

/**
 * A network of test keys. These tests are the certificate check's, so their networks stand in for
 * ones networkFromGenesis read (src/genesis.test.ts holds that rule, on the node's own genesis files).
 * The write into GENESIS_NETWORKS below is a test seam: the certificate cases need networks of the
 * trusts and sizes they choose, which no genesis file of the node holds, so they bypass
 * networkFromGenesis and add each network to the set the readers accept. A change to how the readers
 * hold a network's provenance changes this seam with it.
 */
function network(keys: Key[], trusts: bigint[] = keys.map(() => 1n), enabledKinds: number[] = [0x01, 0x02]): Network {
  const made: Network = { chainId: CHAIN, validators: keys.map((k, i) => ({ id: k.id, trust: trusts[i] as bigint })), enabledKinds };
  GENESIS_NETWORKS.add(made);
  return made;
}
const NETWORK = network(FOUR);

function payloadOf(height: bigint, txs: SignedTx[], parentHash = '11'.repeat(32)): string {
  return bytesToHex(encodeBlockPayload({ height, parentHash, transactions: txs, postRoot: '66'.repeat(32) }));
}
const BLOCK = once((): Block => ({ parent: '11'.repeat(32), height: 7n, proposerIndex: 3, payload: payloadOf(7n, [PAYMENT]) }));

/** A certificate for `block`, each signer (an index into `keys`) signing its commit envelope. */
function certify(block: Block, keys: Key[], indexes: number[], over: Partial<CommitCertificate> = {}): CommitCertificate {
  const cert: CommitCertificate = { chainId: CHAIN, height: block.height, view: 0n, digest: blockHash(block), signers: [], ...over };
  cert.signers = indexes.map((index) => {
    const k = keys[index] as Key;
    const message = domainHash('cerebral:envelope:v2', encodeCommitEnvelope(cert, k.id));
    return { index, signature: bytesToHex(ed25519Sign(k.seed, message)) };
  });
  return cert;
}
const committedOf = (block: Block, indexes = [0, 1, 2]): CommittedBlock => ({ block, certificate: certify(block, FOUR, indexes) });
const COMMITTED = once(() => committedOf(BLOCK()));

/** The reason, index and detail a call refuses with, or undefined when it returns. */
function refusal(fn: () => unknown): { reason?: string; index?: number; detail?: string } | undefined {
  try {
    fn();
  } catch (error) {
    expect(CerebralError.is(error)).toBe(true);
    expect((error as CerebralError).code).toBe(CerebralErrorCode.InvalidArgument);
    const d = (error as CerebralError).details;
    return { reason: d?.reason, index: d?.index, detail: d?.detail };
  }
  return undefined;
}

function payloadBytes(head: { version?: number; count?: bigint }, body: Uint8Array): Uint8Array {
  const w = new Writer();
  w.u16(head.version ?? 2);
  w.u64(1n);
  w.raw(hexToBytes('55'.repeat(32)));
  w.u64(head.count ?? 1n);
  w.raw(body);
  w.raw(hexToBytes('66'.repeat(32)));
  return w.bytes();
}

/** `n` copies of the payment's bytes, back to back. */
function repeated(bytes: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(bytes.length * n);
  for (let i = 0; i < n; i++) {
    out.set(bytes, i * bytes.length);
  }
  return out;
}

const HEADER = 32 + 8 + 4 + 8;

/** `decode` must refuse `bytes` cut short at every length, naming the field each cut ends in: `fields`, each with its bytes, in their order. */
function namesTheFieldItEndsIn(bytes: Uint8Array, decode: (cut: Uint8Array) => unknown, fields: Array<[string, number]>): void {
  let length = 0;
  for (const [field, size] of fields) {
    for (const end = length + size; length < end; length++) {
      expect(refusal(() => decode(bytes.slice(0, length)))?.detail, `${length} bytes`).toContain(field);
    }
  }
  expect(length).toBe(bytes.length);
}

/** `encode` must refuse with a message that opens with the name of the malformed field. */
function namesTheField(field: string, encode: () => unknown): void {
  let message = '';
  try {
    encode();
  } catch (error) {
    expect(CerebralError.is(error)).toBe(true);
    message = (error as CerebralError).message;
  }
  expect(message.slice(0, field.length + 6)).toBe(`${field} must `);
}

describe('block', () => {
  it('round-trips, and its hash is the cerebral:block:v1 hash of its bytes', () => {
    const bytes = encodeBlock(BLOCK());
    expect(bytes.length).toBe(HEADER + BLOCK().payload.length / 2);
    expect(decodeBlock(bytes)).toEqual(BLOCK());
    expect(blockHash(BLOCK())).toBe(bytesToHex(domainHash('cerebral:block:v1', bytes)));
  });

  it('round-trips with an empty payload, as a genesis block has', () => {
    const genesis: Block = { parent: '77'.repeat(32), height: 0n, proposerIndex: 0, payload: '' };
    expect(decodeBlock(encodeBlock(genesis))).toEqual(genesis);
  });

  it('refuses a truncated block and trailing bytes', () => {
    const bytes = encodeBlock(BLOCK());
    expect(refusal(() => decodeBlock(bytes.slice(0, -1)))?.reason).toBe('bad_block_encoding');
    expect(refusal(() => decodeBlock(new Uint8Array([...bytes, 0])))?.reason).toBe('bad_block_encoding');
  });

  it('refuses a declared payload length over the frame limit, by that limit', () => {
    const w = new Writer();
    w.raw(hexToBytes(BLOCK().parent));
    w.u64(1n);
    w.u32(0);
    w.u64(BigInt(MAX_FRAME_BYTES + 1));
    const got = refusal(() => decodeBlock(w.bytes()));
    expect(got?.reason).toBe('bad_block_encoding');
    expect(got?.detail).toBe(`a block payload of ${MAX_FRAME_BYTES + 1} bytes is over the frame limit of ${MAX_FRAME_BYTES}`);
    // Control: a declared length of the limit itself passes that check and meets the next.
    const at = w.bytes();
    new DataView(at.buffer).setBigUint64(HEADER - 8, BigInt(MAX_FRAME_BYTES), true);
    expect(refusal(() => decodeBlock(at))?.detail).toBe('truncated while reading block payload');
  });

  it('decodes a block of the frame limit, and refuses one byte more by the input limit alone', () => {
    const at: Block = { ...BLOCK(), payload: '00'.repeat(MAX_FRAME_BYTES - HEADER) };
    expect(decodeBlock(encodeBlock(at))).toEqual(at);
    const over: Block = { ...BLOCK(), payload: '00'.repeat(MAX_FRAME_BYTES - HEADER + 1) };
    const got = refusal(() => decodeBlock(encodeBlock(over)));
    expect(got?.detail).toBe(`a block of ${MAX_FRAME_BYTES + 1} bytes is over its limit of ${MAX_FRAME_BYTES}`);
  });

  it('encodes a payload of the frame limit, and refuses one byte more', () => {
    expect(encodeBlock({ ...BLOCK(), payload: '00'.repeat(MAX_FRAME_BYTES) }).length).toBe(HEADER + MAX_FRAME_BYTES);
    expect(() => encodeBlock({ ...BLOCK(), payload: '00'.repeat(MAX_FRAME_BYTES + 1) })).toThrow(
      `block.payload holds ${MAX_FRAME_BYTES + 1} bytes, over the frame limit of ${MAX_FRAME_BYTES}.`,
    );
  });

  it('refuses to encode a proposer index outside u32', () => {
    expect(refusal(() => encodeBlock({ ...BLOCK(), proposerIndex: 2 ** 32 }))).toEqual({
      reason: undefined,
      index: undefined,
      detail: undefined,
    });
    expect(() => encodeBlock({ ...BLOCK(), proposerIndex: 1.5 })).toThrow(CerebralError);
  });

  it('encodes the largest proposer index a u32 holds', () => {
    const block: Block = { ...BLOCK(), proposerIndex: 2 ** 32 - 1 };
    expect(decodeBlock(encodeBlock(block))).toEqual(block);
    expect(() => encodeBlock({ ...block, proposerIndex: 2 ** 32 })).toThrow('block.proposerIndex must be an integer between 0 and 4294967295.');
  });

  it('is refused cut short at every length, naming the field it ends in, and encodes no malformed field', () => {
    const bytes = encodeBlock(BLOCK());
    namesTheFieldItEndsIn(bytes, decodeBlock, [
      ['block parent', 32], ['block height', 8], ['block proposer index', 4], ['block payload', bytes.length - 32 - 8 - 4],
    ]);
    expect(() => decodeBlock(new Uint8Array([...bytes, 0]))).toThrow('The node would refuse these bytes (bad_block_encoding): trailing_bytes while reading block.');
    expect(() => decodeBlock('00' as unknown as Uint8Array)).toThrow('A block decodes from a Uint8Array; decode hex with hexToBytes first.');
    namesTheField('block.parent', () => encodeBlock({ ...BLOCK(), parent: 'ab' }));
    namesTheField('block.height', () => encodeBlock({ ...BLOCK(), height: -1n }));
    namesTheField('block.proposerIndex', () => encodeBlock({ ...BLOCK(), proposerIndex: -1 }));
    namesTheField('block.payload', () => encodeBlock({ ...BLOCK(), payload: 'xy' }));
  });

  it('a decoder refuses input that is not a Uint8Array', () => {
    const got = refusal(() => decodeBlock(bytesToHex(encodeBlock(BLOCK())) as unknown as Uint8Array));
    expect(got).toEqual({ reason: undefined, index: undefined, detail: undefined });
    expect(() => decodeBlockRequest('00' as unknown as Uint8Array)).toThrow('decodes from a Uint8Array');
  });
});

describe('commit certificate, its form', () => {
  const CERT = once(() => certify(BLOCK(), FOUR, [0, 2]));

  it('round-trips', () => {
    const bytes = encodeCommitCertificate(CERT());
    expect(bytes.length).toBe(2 + 32 + 8 + 8 + 32 + 8 + 2 * (4 + 65));
    expect(decodeCommitCertificate(bytes)).toEqual(CERT());
  });

  it('refuses a version other than 2', () => {
    const bytes = encodeCommitCertificate(CERT());
    bytes[0] = 1;
    expect(refusal(() => decodeCommitCertificate(bytes))?.reason).toBe('bad_block_encoding');
  });

  it('c1_refuses signers out of index order or with an index twice, decoding and encoding', () => {
    const swapped = { ...CERT(), signers: [CERT().signers[1], CERT().signers[0]] } as CommitCertificate;
    const twice = { ...CERT(), signers: [CERT().signers[0], CERT().signers[0]] } as CommitCertificate;
    expect(() => encodeCommitCertificate(swapped)).toThrow(CerebralError);
    expect(() => encodeCommitCertificate(twice)).toThrow(CerebralError);
    // The same bytes written by hand reach the decoder.
    const bytes = encodeCommitCertificate(CERT());
    const first = bytes.slice(90, 90 + 69);
    const second = bytes.slice(90 + 69);
    const handSwapped = new Uint8Array([...bytes.slice(0, 90), ...second, ...first]);
    const handTwice = new Uint8Array([...bytes.slice(0, 90), ...first, ...first]);
    expect(refusal(() => decodeCommitCertificate(handSwapped))?.reason).toBe('bad_block_encoding');
    expect(refusal(() => decodeCommitCertificate(handTwice))?.reason).toBe('bad_block_encoding');
  });

  it('refuses more signers than the limit, and a count the bytes cannot hold', () => {
    const over = encodeCommitCertificate(CERT());
    new DataView(over.buffer).setBigUint64(82, BigInt(MAX_CERTIFICATE_SIGNERS + 1), true);
    expect(refusal(() => decodeCommitCertificate(over))?.detail).toBe(
      `certificate signers: a count of ${MAX_CERTIFICATE_SIGNERS + 1} is over the limit of ${MAX_CERTIFICATE_SIGNERS}`,
    );
    const short = encodeCommitCertificate(CERT());
    new DataView(short.buffer).setBigUint64(82, 3n, true);
    expect(refusal(() => decodeCommitCertificate(short))?.reason).toBe('bad_block_encoding');
  });

  it('encodes the most signers the limit allows, and refuses one more', () => {
    const signature = CERT().signers[0]?.signature as string;
    const most = Array.from({ length: MAX_CERTIFICATE_SIGNERS }, (_, index) => ({ index, signature }));
    expect(decodeCommitCertificate(encodeCommitCertificate({ ...CERT(), signers: most })).signers).toHaveLength(MAX_CERTIFICATE_SIGNERS);
    const tooMany = Array.from({ length: MAX_CERTIFICATE_SIGNERS + 1 }, (_, index) => ({ index, signature }));
    expect(() => encodeCommitCertificate({ ...CERT(), signers: tooMany })).toThrow(
      `certificate.signers holds at most ${MAX_CERTIFICATE_SIGNERS} commits; got ${MAX_CERTIFICATE_SIGNERS + 1}.`,
    );
  });

  it('refuses a signature of scheme 1 and of an unknown scheme', () => {
    for (const scheme of [1, 7]) {
      const bytes = encodeCommitCertificate(CERT());
      bytes[90 + 4] = scheme;
      expect(refusal(() => decodeCommitCertificate(bytes))?.reason).toBe('bad_block_encoding');
    }
  });

  it('refuses one byte over the certificate of the most signers by its size', () => {
    const signature = CERT().signers[0]?.signature as string;
    const most = encodeCommitCertificate({ ...CERT(), signers: Array.from({ length: MAX_CERTIFICATE_SIGNERS }, (_, index) => ({ index, signature })) });
    expect(refusal(() => decodeCommitCertificate(new Uint8Array([...most, 0])))?.detail).toBe(
      `a commit certificate of ${most.length + 1} bytes is over its limit of ${90 + MAX_CERTIFICATE_SIGNERS * 69}`,
    );
  });

  it('is refused cut short at every length, naming the field it ends in, and encodes no malformed field', () => {
    namesTheFieldItEndsIn(encodeCommitCertificate(CERT()), decodeCommitCertificate, [
      ['commit certificate version', 2], ['certificate chain id', 32], ['certificate height', 8], ['certificate view', 8],
      ['certificate digest', 32], ['certificate signers', 8 + 2 * 69],
    ]);
    const said = (at: number, byte: number): string | undefined => {
      const bytes = encodeCommitCertificate(CERT());
      bytes[at] = byte;
      return refusal(() => decodeCommitCertificate(bytes))?.detail;
    };
    expect(said(0, 1)).toBe('commit certificate version 1 is not 2');
    expect(said(90 + 4, 1)).toBe('scheme_disabled while reading certificate signature');
    expect(said(90, 2)).toBe('the certificate signers are not sorted by index without duplicates');
    const [first, second] = CERT().signers as [CommitCertificate['signers'][0], CommitCertificate['signers'][0]];
    const malformed: Array<[string, Partial<CommitCertificate>]> = [
      ['certificate.chainId', { chainId: 'ab' }], ['certificate.height', { height: -1n }], ['certificate.view', { view: -1n }],
      ['certificate.digest', { digest: 'ab' }], ['certificate.signers[1].index', { signers: [first, { ...second, index: -1 }] }],
      ['certificate.signers[1].signature', { signers: [first, { ...second, signature: 'ab' }] }],
    ];
    for (const [field, over] of malformed) {
      namesTheField(field, () => encodeCommitCertificate({ ...CERT(), ...over }));
      if (over.signers === undefined) {
        namesTheField(field, () => encodeCommitEnvelope({ ...CERT(), ...over }, 'ab'.repeat(32)));
      }
    }
    namesTheField('sender', () => encodeCommitEnvelope(CERT(), 'ab'));
    expect(() => encodeCommitCertificate({ ...CERT(), signers: [second, first] })).toThrow(
      'certificate.signers must be in ascending order of index with no index twice; index 0 follows 2.',
    );
  });
});

describe('commit certificate check (rules C1, C2 and Q1)', () => {
  const check = (certificate: CommitCertificate, net: Network = NETWORK, block: Block = BLOCK()) =>
    refusal(() => verifyCommittedBlock({ block, certificate }, net));

  it('c2_q1_passes three of four validators, the node sample certificate shape, in any order of the set', () => {
    expect(check(certify(BLOCK(), FOUR, [0, 1, 2]))).toBeUndefined();
    expect(check(certify(BLOCK(), FOUR, [1, 2, 3]))).toBeUndefined();
    expect(check(certify(BLOCK(), FOUR, [0, 1, 2, 3]))).toBeUndefined();
    const reversed = { ...NETWORK, validators: [...NETWORK.validators].reverse() };
    GENESIS_NETWORKS.add(reversed);
    expect(check(certify(BLOCK(), FOUR, [0, 1, 2]), reversed)).toBeUndefined();
  });

  it('c1_c2_refuses a certificate of another chain, height or block', () => {
    expect(check(certify(BLOCK(), FOUR, [0, 1, 2], { chainId: 'ee'.repeat(32) }))?.reason).toBe('wrong_chain');
    const higher = { ...certify(BLOCK(), FOUR, [0, 1, 2]), height: 8n };
    expect(check(higher)?.reason).toBe('wrong_height');
    const other: Block = { ...BLOCK(), proposerIndex: 2 };
    expect(check(certify(other, FOUR, [0, 1, 2]))?.reason).toBe('wrong_digest');
  });

  it('c1_c2_refuses a signer index that names no validator, and signers out of order', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1, 2]);
    const beyond = { ...cert, signers: [...cert.signers.slice(0, 2), { index: 4, signature: cert.signers[2]?.signature as string }] };
    expect(check(beyond)).toEqual({
      reason: 'unknown_signer',
      index: 4,
      detail: 'signer index 4 names no validator of the set of 4',
    });
    const swapped = { ...cert, signers: [cert.signers[1], cert.signers[0], cert.signers[2]] } as CommitCertificate;
    expect(check(swapped)).toMatchObject({ reason: 'unknown_signer', index: 0 });
  });

  it('c1_c2_refuses a signer index given twice, so one validator never counts twice toward a quorum', () => {
    // Validator 0's commit given twice beside validator 1's: three entries from two validators, which a
    // check counting entries would take for three of four.
    const cert = certify(BLOCK(), FOUR, [0, 1]);
    const twice = { ...cert, signers: [cert.signers[0], cert.signers[0], cert.signers[1]] } as CommitCertificate;
    expect(check(twice)).toMatchObject({ reason: 'unknown_signer', index: 0 });
    // Control: the three validators' own commits pass.
    expect(check(certify(BLOCK(), FOUR, [0, 1, 2]))).toBeUndefined();
  });

  it('c1_c2_refuses a signature that does not verify, naming its signer', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1, 2]);
    const flipped = cert.signers.map((s, i) => (i === 1 ? { ...s, signature: `${s.signature.slice(0, 2) === '00' ? '01' : '00'}${s.signature.slice(2)}` } : s));
    expect(check({ ...cert, signers: flipped })).toMatchObject({ reason: 'bad_signature', index: 1 });
    // Index 0 carrying the commit of the validator at index 1.
    const borrowed = cert.signers.map((s, i) => (i === 0 ? { ...s, signature: cert.signers[1]?.signature as string } : s));
    expect(check({ ...cert, signers: borrowed })).toMatchObject({ reason: 'bad_signature', index: 0 });
    // Commits made in view 0 do not sign view 1.
    expect(check({ ...cert, view: 1n })).toMatchObject({ reason: 'bad_signature', index: 0 });
  });

  it('c1_c2_checks every signer listed, so a bad signature after a quorum is refused too', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1, 2, 3]);
    const [a, b, c, d] = cert.signers as [CommitCertificate['signers'][0], CommitCertificate['signers'][0], CommitCertificate['signers'][0], CommitCertificate['signers'][0]];
    // Control: the first three are a quorum, alone and with the fourth.
    expect(check({ ...cert, signers: [a, b, c] })).toBeUndefined();
    expect(check(cert)).toBeUndefined();
    expect(check({ ...cert, signers: [a, b, c, { ...d, signature: a.signature }] })).toMatchObject({ reason: 'bad_signature', index: 3 });
    expect(check({ ...cert, signers: [a, b, c, { ...d, index: 4 }] })).toMatchObject({ reason: 'unknown_signer', index: 4 });
  });

  it('c1_c2_q1_names the first fault of a certificate that has several, in the order of the node: chain, height, hash, each signer, quorum', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1]);
    const [a, b] = cert.signers as [CommitCertificate['signers'][0], CommitCertificate['signers'][0]];
    const forged = { ...a, signature: b.signature };
    const beyond = { ...b, index: 4 };
    const digest = 'dd'.repeat(32);
    expect(check({ ...cert, chainId: 'ee'.repeat(32), height: 8n, digest, signers: [forged] })?.reason).toBe('wrong_chain');
    expect(check({ ...cert, height: 8n, digest, signers: [forged] })?.reason).toBe('wrong_height');
    expect(check({ ...cert, digest, signers: [forged] })?.reason).toBe('wrong_digest');
    expect(check({ ...cert, signers: [forged, beyond] })).toMatchObject({ reason: 'bad_signature', index: 0 });
    expect(check({ ...cert, signers: [beyond, forged] })).toMatchObject({ reason: 'unknown_signer', index: 4 });
    expect(check({ ...cert, signers: [b, forged] })).toMatchObject({ reason: 'unknown_signer', index: 0 });
    // Control: with every other fault mended, too few signers is what is left.
    expect(check(cert)?.reason).toBe('no_quorum');
  });

  it('c2_q1_refuses signers that hold no more than two thirds of the trust', () => {
    expect(check(certify(BLOCK(), FOUR, [0, 1]))).toMatchObject({ reason: 'no_quorum', index: undefined });
    expect(check(certify(BLOCK(), FOUR, []))?.reason).toBe('no_quorum');
  });

  it('c2_q1_weighs the signers by trust, and counts them when every trust is 0', () => {
    // Trust 3, 3, 3, 3 and 1: three signers hold 9 of 13, more than two thirds.
    const weighted = network(FIVE, [3n, 3n, 3n, 3n, 1n]);
    expect(check(certify(BLOCK(), FIVE, [0, 1, 2]), weighted)).toBeUndefined();
    expect(check(certify(BLOCK(), FIVE, [0, 1, 4]), weighted)?.reason).toBe('no_quorum');
    // Every trust 0: the count rule, so three of five fall short and four reach it.
    const counted = network(FIVE, [0n, 0n, 0n, 0n, 0n]);
    expect(check(certify(BLOCK(), FIVE, [0, 1, 2]), counted)?.reason).toBe('no_quorum');
    expect(check(certify(BLOCK(), FIVE, [0, 1, 2, 3]), counted)).toBeUndefined();
  });

  it('c2_q1_refuses signers holding exactly two thirds, since the bound is strict, by trust and by count', () => {
    // Six validators of trust 1: four hold 4 of 6, exactly two thirds; five hold more.
    expect(check(certify(BLOCK(), SIX, [0, 1, 2, 3]), network(SIX))?.reason).toBe('no_quorum');
    expect(check(certify(BLOCK(), SIX, [0, 1, 2, 3, 4]), network(SIX))).toBeUndefined();
    const counted = network(SIX, [0n, 0n, 0n, 0n, 0n, 0n]);
    expect(check(certify(BLOCK(), SIX, [0, 1, 2, 3]), counted)?.reason).toBe('no_quorum');
    expect(check(certify(BLOCK(), SIX, [0, 1, 2, 3, 4]), counted)).toBeUndefined();
    // Trusts above 2^53, held exactly as bigint: four of six at 2^60 hold exactly two thirds, and one unit more
    // on a signer passes, which a sum in Number rounding 2^60 + 1 down to 2^60 would refuse.
    const big = network(SIX, SIX.map(() => 2n ** 60n));
    expect(check(certify(BLOCK(), SIX, [0, 1, 2, 3]), big)?.reason).toBe('no_quorum');
    const plusOne = network(SIX, SIX.map((_, i) => (i === 0 ? 2n ** 60n + 1n : 2n ** 60n)));
    expect(check(certify(BLOCK(), SIX, [0, 1, 2, 3]), plusOne)).toBeUndefined();
  });

  it('c2_refuses a network whose validator set the node refuses, and one with no rules', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1, 2]);
    expect(() => verifyCommittedBlock({ block: BLOCK(), certificate: cert }, { ...NETWORK, validators: [] })).toThrow(
      'network.validators must list the validators of the genesis file',
    );
    const twice = { ...NETWORK, validators: [...NETWORK.validators, NETWORK.validators[0]] } as Network;
    expect(() => verifyCommittedBlock({ block: BLOCK(), certificate: cert }, twice)).toThrow('twice');
    // Three validators of equal trust: each holds a third, which the node refuses.
    expect(() => verifyCommittedBlock({ block: BLOCK(), certificate: cert }, network(FOUR.slice(0, 3)))).toThrow(
      'a third or more',
    );
    expect(() => verifyCommittedBlock({ block: BLOCK(), certificate: cert }, { ...NETWORK, chainId: '00'.repeat(32) })).toThrow(
      'all zero',
    );
    const noKinds = { chainId: CHAIN, validators: NETWORK.validators } as unknown as Network;
    expect(() => verifyCommittedBlock({ block: BLOCK(), certificate: cert }, noKinds)).toThrow('pass both');
  });

  it('c1_refuses the commit of a validator whose id is no key, as the node does', () => {
    const noKey = network([...FOUR.slice(0, 3), { ...(FOUR[3] as Key), id: 'ff'.repeat(32) }]);
    expect(check(certify(BLOCK(), FOUR, [0, 1, 3]), noKey)).toMatchObject({ reason: 'bad_signature', index: 3 });
    // Control: the three validators with keys certify the block without it.
    expect(check(certify(BLOCK(), FOUR, [0, 1, 2]), noKey)).toBeUndefined();
  });

  it('q1_counts nothing for a validator of trust 0 beside others that hold some', () => {
    const oneOfNone = network(FIVE, [0n, 1n, 1n, 1n, 1n]);
    expect(check(certify(BLOCK(), FIVE, [0, 1, 2]), oneOfNone)).toMatchObject({ reason: 'no_quorum', detail: 'its signers hold 2 of 4, not more than two thirds' });
    expect(check(certify(BLOCK(), FIVE, [1, 2, 3]), oneOfNone)).toBeUndefined();
  });

  it('c1_c2_refuses a signer index that is no whole number, and a network whose trust is no bigint', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1, 2]);
    for (const index of [0.5, Number.NaN, '0', -1] as number[]) {
      const odd = { ...cert, signers: cert.signers.map((s, i) => (i === 0 ? { ...s, index } : s)) };
      expect(check(odd)?.reason, `${index}`).toBe('unknown_signer');
    }
    const numbers = { ...NETWORK, validators: NETWORK.validators.map((v) => ({ ...v, trust: 1 })) } as unknown as Network;
    GENESIS_NETWORKS.add(numbers);
    expect(() => verifyCommittedBlock({ block: BLOCK(), certificate: cert }, numbers)).toThrow('network.validators[0].trust must be a bigint');
  });

  it('c1_c2_q1_says which check the certificate fails, with the values that tell it', () => {
    const cert = certify(BLOCK(), FOUR, [0, 1, 2]);
    const [a, b, c] = cert.signers as [CommitCertificate['signers'][0], CommitCertificate['signers'][0], CommitCertificate['signers'][0]];
    const cases: Array<[CommitCertificate, string, string]> = [
      [{ ...cert, chainId: 'ee'.repeat(32) }, 'wrong_chain', `it is for chain ${'ee'.repeat(32)}, not ${CHAIN}`],
      [{ ...cert, height: 8n }, 'wrong_height', 'its height 8 differs from the block height 7'],
      [{ ...cert, digest: 'dd'.repeat(32) }, 'wrong_digest', `its digest ${'dd'.repeat(32)} differs from the block hash ${blockHash(BLOCK())}`],
      [{ ...cert, signers: [b, a, c] }, 'unknown_signer', 'signer index 0 is out of ascending order'],
      [{ ...cert, signers: [{ ...a, index: -1 }, b, c] }, 'unknown_signer', 'signer index -1 is out of ascending order'],
      [{ ...cert, signers: [a, { ...b, signature: a.signature }, c] }, 'bad_signature', 'the signature of signer index 1 does not verify'],
      [{ ...cert, signers: [a, b] }, 'no_quorum', 'its signers hold 2 of 4, not more than two thirds'],
    ];
    for (const [certificate, reason, detail] of cases) {
      expect(check(certificate)).toMatchObject({ reason, detail });
      expect(() => verifyCommittedBlock({ block: BLOCK(), certificate }, NETWORK)).toThrow(
        `The commit certificate fails its check (${reason}): ${detail}. A block whose certificate fails is not known to be committed; read it from another peer.`,
      );
    }
    namesTheField('certificate.chainId', () => verifyCommittedBlock({ block: BLOCK(), certificate: { ...cert, chainId: 'ab' } }, NETWORK));
    namesTheField('certificate.digest', () => verifyCommittedBlock({ block: BLOCK(), certificate: { ...cert, digest: 'ab' } }, NETWORK));
    namesTheField('signature', () => verifyCommittedBlock({ block: BLOCK(), certificate: { ...cert, signers: [{ ...a, signature: 'ab' }, b, c] } }, NETWORK));
  });

  it('c2_says what is wrong with a network, with the values that tell it', () => {
    const committed = { block: BLOCK(), certificate: certify(BLOCK(), FOUR, [0, 1, 2]) };
    const said = (net: Network) => expect(() => verifyCommittedBlock(committed, net));
    const [first, ...rest] = NETWORK.validators as [Network['validators'][0], ...Network['validators']];
    said({ ...NETWORK, validators: undefined } as unknown as Network).toThrow('network.validators must list the validators of the genesis file');
    said({ ...NETWORK, validators: [first, ...rest, first] }).toThrow(`network.validators lists validator ${first.id} twice; the node refuses such a set.`);
    said(network(FOUR, [1n, 0n, 0n, 0n])).toThrow(`Validator ${first.id} holds 1 of a total trust of 1, a third or more, which the node refuses as unsafe for the quorum.`);
    said(network(FOUR, [0n, 0n, 0n, 1n])).toThrow(`Validator ${FOUR[3]?.id} holds 1 of a total trust of 1, a third or more`);
    said({ ...NETWORK, chainId: '00'.repeat(32) }).toThrow(/^chainId is all zero/);
    said({ ...NETWORK }).toThrow(/^A block is checked only against a network read with networkFromGenesis\(genesisBin, chainId\): /);
    namesTheField('network.validators[1].id', () => verifyCommittedBlock(committed, { ...NETWORK, validators: [first, { id: 'ab', trust: 1n }] }));
  });
});

describe('committed block, read and verified', () => {
  it('c2_i16_decodes, checks its certificate, decodes its payload, and re-encodes byte for byte', () => {
    const bytes = encodeCommittedBlock(COMMITTED());
    expect(bytes).toEqual(new Uint8Array([...encodeBlock(BLOCK()), ...encodeCommitCertificate(COMMITTED().certificate)]));
    const read = decodeCommittedBlock(bytes, NETWORK);
    expect(read.block).toEqual(BLOCK());
    expect(read.certificate).toEqual(COMMITTED().certificate);
    expect(read.payload.transactions).toEqual([PAYMENT]);
    expect(encodeCommittedBlock(read)).toEqual(bytes);
  });

  it('refuses trailing bytes', () => {
    const bytes = encodeCommittedBlock(COMMITTED());
    expect(refusal(() => decodeCommittedBlock(new Uint8Array([...bytes, 9]), NETWORK))?.reason).toBe('bad_block_encoding');
  });

  it('c2_q1_refuses a block whose certificate fails, with the certificate reason', () => {
    const bytes = encodeCommittedBlock(committedOf(BLOCK(), [0, 1]));
    expect(refusal(() => decodeCommittedBlock(bytes, NETWORK))?.reason).toBe('no_quorum');
  });

  it("b3_b5_g3_g5_g12_refuses a payload transaction of another chain or of a kind the network leaves out, naming its index", () => {
    const foreign: SignedTx = { tx: { ...PAYMENT.tx, chainId: 'ee'.repeat(32) }, signature: PAYMENT.signature };
    const block: Block = { ...BLOCK(), payload: payloadOf(7n, [PAYMENT, foreign]) };
    expect(refusal(() => decodeCommittedBlock(encodeCommittedBlock(committedOf(block)), NETWORK))).toMatchObject({
      reason: 'wrong_chain',
      index: 1,
    });
    const refundsOnly = network(FOUR, undefined, [0x02]);
    expect(refusal(() => decodeCommittedBlock(encodeCommittedBlock(COMMITTED()), refundsOnly))).toMatchObject({
      reason: 'kind_not_enabled',
      index: 0,
    });
  });

  it('c2_b5_g6_g12_refuses a payload transaction whose own signature does not verify, though its certificate passes (rule G6, a second check)', () => {
    const flipped = `${PAYMENT.signature.slice(0, 2) === '00' ? '01' : '00'}${PAYMENT.signature.slice(2)}`;
    const forged: SignedTx = { tx: PAYMENT.tx, signature: flipped };
    const block: Block = { ...BLOCK(), payload: payloadOf(7n, [PAYMENT, forged]) };
    const bytes = encodeCommittedBlock(committedOf(block));
    expect(() => verifyCommittedBlock(committedOf(block), NETWORK)).not.toThrow();
    expect(refusal(() => decodeCommittedBlock(bytes, NETWORK))).toMatchObject({ reason: 'signature_invalid', index: 1 });
    expect(refusal(() => decodeBlockResponse(encodeBlockResponse({ blocks: [committedOf(block)] }), NETWORK, { fromHeight: 7n, toHeight: 7n }))).toMatchObject({
      reason: 'signature_invalid',
      index: 1,
    });
  });

  it('refuses a committed block over the frame limit by that limit alone, encoding and decoding', () => {
    // 4,722 payments: the payload stays under the frame limit and the whole block passes it.
    const big: Block = { ...BLOCK(), payload: payloadOf(7n, Array.from({ length: 4722 }, () => PAYMENT)) };
    const committed = committedOf(big);
    const bytes = new Uint8Array([...encodeBlock(big), ...encodeCommitCertificate(committed.certificate)]);
    expect(bytes.length).toBeGreaterThan(MAX_FRAME_BYTES);
    expect(() => encodeCommittedBlock(committed)).toThrow(`The committed block encodes to ${bytes.length} bytes, over its limit of ${MAX_FRAME_BYTES}.`);
    expect(refusal(() => decodeCommittedBlock(bytes, NETWORK))?.detail).toBe(
      `a committed block of ${bytes.length} bytes is over its limit of ${MAX_FRAME_BYTES}`,
    );
  });

  it('c2_refuses a payload that names another height or parent than its block, as the node does, though its certificate passes', () => {
    for (const payload of [payloadOf(8n, [PAYMENT]), payloadOf(7n, [PAYMENT], '22'.repeat(32))]) {
      const committed = committedOf({ ...BLOCK(), payload });
      expect(() => verifyCommittedBlock(committed, NETWORK)).not.toThrow();
      expect(refusal(() => decodeCommittedBlock(encodeCommittedBlock(committed), NETWORK))?.reason).toBe('payload_mismatch');
      const response = encodeBlockResponse({ blocks: [committed] });
      expect(refusal(() => decodeBlockResponse(response, NETWORK, { fromHeight: 7n, toHeight: 7n }))?.reason).toBe('payload_mismatch');
    }
    const other = encodeCommittedBlock(committedOf({ ...BLOCK(), payload: payloadOf(8n, [PAYMENT], '22'.repeat(32)) }));
    const detail = `the payload names height 8 and parent ${'22'.repeat(32)}, its block height 7 and parent ${'11'.repeat(32)}`;
    expect(refusal(() => decodeCommittedBlock(other, NETWORK))?.detail).toBe(detail);
    expect(() => decodeCommittedBlock(other, NETWORK)).toThrow(`The node would refuse this block (payload_mismatch): ${detail}.`);
  });

  it('encodes a committed block of the frame limit and refuses one byte more, and names a malformed field by its place', () => {
    const certificate = certify(BLOCK(), FOUR, []);
    const sized = (bytes: number): CommittedBlock => ({ block: { ...BLOCK(), payload: '00'.repeat(bytes - HEADER - 90) }, certificate });
    expect(encodeCommittedBlock(sized(MAX_FRAME_BYTES))).toHaveLength(MAX_FRAME_BYTES);
    expect(() => encodeCommittedBlock(sized(MAX_FRAME_BYTES + 1))).toThrow(`The committed block encodes to ${MAX_FRAME_BYTES + 1} bytes, over its limit of ${MAX_FRAME_BYTES}.`);
    const badParent: CommittedBlock = { ...COMMITTED(), block: { ...BLOCK(), parent: 'ab' } };
    const badView: CommittedBlock = { ...COMMITTED(), certificate: { ...COMMITTED().certificate, view: -1n } };
    namesTheField('committed.block.parent', () => encodeCommittedBlock(badParent));
    namesTheField('committed.certificate.view', () => encodeCommittedBlock(badView));
    namesTheField('response.blocks[1].block.parent', () => encodeBlockResponse({ blocks: [COMMITTED(), badParent] }));
  });

  it('c2_b5_g6_g12_names the signer of a payload transaction whose signature does not verify', () => {
    const forged: SignedTx = { tx: PAYMENT.tx, signature: '00'.repeat(64) };
    const bytes = encodeCommittedBlock(committedOf({ ...BLOCK(), payload: payloadOf(7n, [forged]) }));
    expect(() => decodeCommittedBlock(bytes, NETWORK)).toThrow(
      `The node would refuse this block payload: transaction 0 (signature_invalid): its signature does not verify for its signer ${PAYMENT.tx.signer}.`,
    );
  });
});

describe('block sync', () => {
  it('a request round-trips in exactly 16 bytes, and refuses a short one and a longer one by its size', () => {
    const request = { fromHeight: 5n, toHeight: 68n };
    const bytes = encodeBlockRequest(request);
    expect(bytes.length).toBe(BLOCK_REQUEST_BYTES);
    expect(decodeBlockRequest(bytes)).toEqual(request);
    expect(refusal(() => decodeBlockRequest(bytes.slice(0, 15)))?.reason).toBe('bad_block_encoding');
    expect(refusal(() => decodeBlockRequest(new Uint8Array([...bytes, 0])))?.detail).toBe(
      `a block request of ${BLOCK_REQUEST_BYTES + 1} bytes is over its limit of ${BLOCK_REQUEST_BYTES}`,
    );
  });

  const ASKED: BlockRequest = { fromHeight: 7n, toHeight: 8n };

  /** Certified blocks at `heights`, each block's parent the hash of the one before, as the node's chain holds them; `named` gives the height a block's payload names. */
  const chained = (heights: bigint[], named = (height: bigint): bigint => height): CommittedBlock[] => {
    let parent = BLOCK().parent;
    return heights.map((height) => {
      const committed = committedOf({ ...BLOCK(), parent, height, payload: payloadOf(named(height), [PAYMENT], parent) });
      parent = blockHash(committed.block);
      return committed;
    });
  };

  it('c2_i16_a response round-trips with no block and with two, each verified', () => {
    expect(decodeBlockResponse(encodeBlockResponse({ blocks: [] }), NETWORK, ASKED)).toEqual({ blocks: [] });
    const parent = blockHash(BLOCK());
    const second = committedOf({ ...BLOCK(), parent, height: 8n, payload: payloadOf(8n, [PAYMENT], parent) });
    const bytes = encodeBlockResponse({ blocks: [COMMITTED(), second] });
    const read = decodeBlockResponse(bytes, NETWORK, ASKED);
    expect(read.blocks.map((b) => b.block.height)).toEqual([7n, 8n]);
    expect(read.blocks.map((b) => b.payload.transactions.length)).toEqual([1, 1]);
    expect(encodeBlockResponse(read)).toEqual(bytes);
  });

  // The answer rule is the node's for what it serves: BlockRequest::servable_range in cerebral-node
  // crates/cerebral-state/src/sync.rs at holiday 0a9868e, from the first height asked (0 read as 1), heights one
  // after another, and none past the last asked; the node also stops at its head and at MAX_BLOCKS_PER_RESPONSE
  // blocks, so an answer may be shorter.
  it('a response must answer its request: the heights from its first, one after another, none above its last', () => {
    const at = (height: bigint): CommittedBlock => chained([height])[0] as CommittedBlock;
    const cases: Array<[string, bigint[], BlockRequest, number]> = [
      ['starts below the request', [7n, 8n], { fromHeight: 8n, toHeight: 9n }, 0],
      ['starts above the request', [8n], { fromHeight: 7n, toHeight: 9n }, 0],
      ['skips a height', [7n, 9n], { fromHeight: 7n, toHeight: 9n }, 1],
      ['repeats a height', [7n, 7n], { fromHeight: 7n, toHeight: 8n }, 1],
      ['puts the heights out of order', [8n, 7n], { fromHeight: 7n, toHeight: 8n }, 0],
      ['goes past the last height', [7n, 8n], { fromHeight: 7n, toHeight: 7n }, 1],
    ];
    for (const [what, heights, request, index] of cases) {
      const bytes = encodeBlockResponse({ blocks: chained(heights) });
      expect(refusal(() => decodeBlockResponse(bytes, NETWORK, request)), what).toMatchObject({ reason: 'response_mismatch', index });
    }
    // Controls: a full answer, a shorter one (the node stops at its head and its budget), and
    // a request from height 0, which the node serves from height 1.
    expect(decodeBlockResponse(encodeBlockResponse({ blocks: chained([7n, 8n]) }), NETWORK, ASKED).blocks).toHaveLength(2);
    expect(decodeBlockResponse(encodeBlockResponse({ blocks: [at(7n)] }), NETWORK, { fromHeight: 7n, toHeight: 70n }).blocks).toHaveLength(1);
    expect(decodeBlockResponse(encodeBlockResponse({ blocks: [at(1n)] }), NETWORK, { fromHeight: 0n, toHeight: 3n }).blocks).toHaveLength(1);
  });

  it('a response is refused without its request, before its bytes are read', () => {
    for (const missing of [undefined, null] as unknown as BlockRequest[]) {
      for (const bytes of [encodeBlockResponse({ blocks: [COMMITTED()] }), new Uint8Array([0xff])]) {
        let error: unknown;
        try {
          decodeBlockResponse(bytes, NETWORK, missing);
        } catch (e) {
          error = e;
        }
        expect(CerebralError.is(error)).toBe(true);
        expect((error as CerebralError).message).toMatch(/request it answers/);
      }
    }
    // Control: the same response reads with its request.
    expect(decodeBlockResponse(encodeBlockResponse({ blocks: [COMMITTED()] }), NETWORK, ASKED).blocks).toHaveLength(1);
  });

  it('c2_a response whose blocks are not one chain is refused, though each certificate passes (the blocks of one response must hold together)', () => {
    const [first, second] = chained([7n, 8n]) as [CommittedBlock, CommittedBlock];
    const elsewhere = committedOf({ ...second.block, parent: '22'.repeat(32) });
    expect(() => verifyCommittedBlock(elsewhere, NETWORK)).not.toThrow();
    expect(refusal(() => decodeBlockResponse(encodeBlockResponse({ blocks: [first, elsewhere] }), NETWORK, ASKED))).toMatchObject({
      reason: 'parent_mismatch',
      index: 1,
    });
  });

  it('c2_q1_a response holding one block whose certificate fails is refused whole', () => {
    const bytes = encodeBlockResponse({ blocks: [COMMITTED(), committedOf({ ...BLOCK(), parent: blockHash(BLOCK()), height: 8n }, [0])] });
    expect(refusal(() => decodeBlockResponse(bytes, NETWORK, ASKED))?.reason).toBe('no_quorum');
  });

  it('c2_checks a response whole before any of its blocks, then verifies them in turn up to the first that fails, counting each certificate checked', () => {
    const three = [7n, 8n, 9n];
    const good = chained(three);
    const bytes = encodeBlockResponse({ blocks: good });
    const counted = (response: Uint8Array, request: BlockRequest = { fromHeight: 7n, toHeight: 9n }): Record<string, number> => {
      resetMeasurements();
      refusal(() => decodeBlockResponse(response, NETWORK, request));
      return measurements();
    };
    expect(counted(bytes)).toEqual({ 'block:ok': 1, 'certificate:ok': 3 });
    // The response whole: its bytes, the request it answers, its blocks one chain.
    expect(counted(bytes.slice(0, -1))).toEqual({ 'block:bad_block_encoding': 1 });
    expect(counted(bytes, { fromHeight: 8n, toHeight: 9n })).toEqual({ 'block:response_mismatch': 1 });
    const elsewhere = committedOf({ ...(good[2] as CommittedBlock).block, parent: '22'.repeat(32) });
    expect(counted(encodeBlockResponse({ blocks: [...good.slice(0, 2), elsewhere] }))).toEqual({ 'block:parent_mismatch': 1 });
    // Then each block, its certificate before its payload: the first signed by one validator, the second so, and the
    // second well signed over a payload that names another height.
    const weak = (at: number): Uint8Array => encodeBlockResponse({ blocks: good.map((c, i) => (i === at ? committedOf(c.block, [0]) : c)) });
    expect(counted(weak(0))).toEqual({ 'block:no_quorum': 1, 'certificate:no_quorum': 1 });
    expect(counted(weak(1))).toEqual({ 'block:no_quorum': 1, 'certificate:no_quorum': 1, 'certificate:ok': 1 });
    const misnamed = encodeBlockResponse({ blocks: chained(three, (height) => (height === 8n ? 80n : height)) });
    expect(counted(misnamed)).toEqual({ 'block:payload_mismatch': 1, 'certificate:ok': 2 });
  });

  it('a response refuses more blocks than the limit, encoding and decoding', () => {
    const blocks = Array.from({ length: MAX_BLOCKS_PER_RESPONSE + 1 }, () => COMMITTED());
    expect(() => encodeBlockResponse({ blocks })).toThrow(
      `A block response holds at most ${MAX_BLOCKS_PER_RESPONSE} blocks; got ${MAX_BLOCKS_PER_RESPONSE + 1}.`,
    );
    const w = new Writer();
    w.u64(BigInt(MAX_BLOCKS_PER_RESPONSE + 1));
    for (const committed of blocks) {
      w.raw(encodeCommittedBlock(committed));
    }
    expect(refusal(() => decodeBlockResponse(w.bytes(), NETWORK, { fromHeight: 7n, toHeight: 7n + 64n }))?.detail).toBe(
      `block response blocks: a count of ${MAX_BLOCKS_PER_RESPONSE + 1} is over the limit of ${MAX_BLOCKS_PER_RESPONSE}`,
    );
  });

  it('c2_i16_a response of the most blocks reads and re-encodes, and a count its bytes cannot hold is refused before a block is read', () => {
    const blocks = chained(Array.from({ length: MAX_BLOCKS_PER_RESPONSE }, (_, i) => 7n + BigInt(i)));
    const bytes = encodeBlockResponse({ blocks });
    const read = decodeBlockResponse(bytes, NETWORK, { fromHeight: 7n, toHeight: 7n + 63n });
    expect(read.blocks).toHaveLength(MAX_BLOCKS_PER_RESPONSE);
    expect(encodeBlockResponse(read)).toEqual(bytes);
    // The shortest committed block has an empty payload and no signer: 52 bytes, then 90.
    const zeros = (left: number): string | undefined =>
      refusal(() => decodeBlockResponse(new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0, ...new Uint8Array(left)]), NETWORK, ASKED))?.detail;
    expect(zeros(2 * 142 - 1)).toBe('block response blocks: a count of 2 is more than the remaining 283 bytes can hold');
    expect(zeros(2 * 142)).toBe('commit certificate version 0 is not 2');
  });

  it('c2_says how a response fails its request or breaks the chain, with the values that tell it', () => {
    const [first, second] = chained([7n, 8n]) as [CommittedBlock, CommittedBlock];
    const said = (blocks: CommittedBlock[], request: BlockRequest) => {
      const read = () => decodeBlockResponse(encodeBlockResponse({ blocks }), NETWORK, request);
      return { detail: refusal(read)?.detail, message: expect(read) };
    };
    const beyond = said([first, second], { fromHeight: 7n, toHeight: 7n });
    expect(beyond.detail).toBe('block 1 is at height 8, where the answer to heights 7 to 7 holds height 8, if any');
    beyond.message.toThrow(`The block response does not answer its request (response_mismatch): ${beyond.detail}. Ask another peer.`);
    const apart = said([first, committedOf({ ...second.block, parent: '22'.repeat(32) })], ASKED);
    expect(apart.detail).toBe('the parent of block 1 is not the hash of block 0');
    apart.message.toThrow(`The blocks of the response are not one chain (parent_mismatch): ${apart.detail}. Ask another peer.`);
  });

  it('a response over its byte budget is refused by that budget alone, encoding and decoding', () => {
    // Two blocks of 2,400 payments each: each under the frame limit, the two over the budget.
    const blocks = [7n, 8n].map((height) => committedOf({ ...BLOCK(), height, payload: payloadOf(height, Array.from({ length: 2400 }, () => PAYMENT)) }));
    const w = new Writer();
    w.u64(2n);
    for (const committed of blocks) {
      w.raw(encodeCommittedBlock(committed));
    }
    const bytes = w.bytes();
    expect(bytes.length).toBeGreaterThan(MAX_BLOCK_RESPONSE_BYTES);
    expect(() => encodeBlockResponse({ blocks })).toThrow(
      `The block response encodes to ${bytes.length} bytes, over its limit of ${MAX_BLOCK_RESPONSE_BYTES}.`,
    );
    expect(refusal(() => decodeBlockResponse(bytes, NETWORK, ASKED))?.detail).toBe(
      `a block response of ${bytes.length} bytes is over its limit of ${MAX_BLOCK_RESPONSE_BYTES}`,
    );
  });
});

describe('block payload v2', () => {
  const payload: BlockPayload = { height: 1n, parentHash: '55'.repeat(32), transactions: [PAYMENT], postRoot: '66'.repeat(32) };

  it('i16_round-trips with no transaction and with one', () => {
    const empty = { ...payload, transactions: [] as SignedTx[] };
    expect(encodeBlockPayload(empty).length).toBe(2 + 8 + 32 + 8 + 32);
    expect(decodeBlockPayload(encodeBlockPayload(empty), RULES)).toEqual(empty);
    expect(decodeBlockPayload(encodeBlockPayload(payload), RULES)).toEqual(payload);
  });

  it('refuses a payload version other than 2', () => {
    const bytes = encodeBlockPayload(payload);
    bytes[0] = 1;
    expect(refusal(() => decodeBlockPayload(bytes, RULES))).toMatchObject({ reason: 'bad_block_encoding', index: undefined });
  });

  it('b3_b4_g1_g12_refuses a transaction of version 1 and a list that ends inside a transaction, naming its index', () => {
    const oldVersion = encodeBlockPayload(payload);
    oldVersion[2 + 8 + 32 + 8] = 1;
    expect(refusal(() => decodeBlockPayload(oldVersion, RULES))).toMatchObject({ reason: 'bad_tx_encoding', index: 0 });
    // A Refund is 254 bytes: 200 of them and the post-state root pass the count check, not the kind's length.
    const cut = payloadBytes({}, REFUND_BYTES.slice(0, 200));
    expect(refusal(() => decodeBlockPayload(cut, RULES))).toMatchObject({ reason: 'bad_tx_encoding', index: 0 });
  });

  it("b3_g1_g2_g3_g12_judges a transaction's version before its kind, in the node's order of rules G1 to G3", () => {
    const both = encodeBlockPayload(payload);
    both[2 + 8 + 32 + 8] = 1;
    both[2 + 8 + 32 + 8 + 34] = 0x50;
    expect(refusal(() => decodeBlockPayload(both, RULES))).toMatchObject({ reason: 'bad_tx_encoding', index: 0 });
  });

  it('b3_b5_g3_g5_g12_checks every transaction against the rules it is given', () => {
    const bytes = encodeBlockPayload({ ...payload, transactions: [PAYMENT, PAYMENT] });
    expect(refusal(() => decodeBlockPayload(bytes, RULES))).toBeUndefined();
    expect(refusal(() => decodeBlockPayload(bytes, { ...RULES, chainId: 'ee'.repeat(32) }))).toMatchObject({
      reason: 'wrong_chain',
      index: 0,
    });
    expect(refusal(() => decodeBlockPayload(bytes, { ...RULES, enabledKinds: [0x02] }))).toMatchObject({
      reason: 'kind_not_enabled',
      index: 0,
    });
  });

  it('b5_is refused without both rules, never decoded with fewer checks', () => {
    const bytes = encodeBlockPayload(payload);
    const partial = [undefined, null, {}, { chainId: CHAIN }, { enabledKinds: [0x01] }] as unknown as PayloadRules[];
    for (const rules of partial) {
      expect(() => decodeBlockPayload(bytes, rules)).toThrow('pass both');
    }
  });

  it('refuses input over the frame limit by that limit alone, encoding and decoding', () => {
    // 4,723 payments make a payload 12 bytes over the limit that every other check passes.
    const count = 4723;
    const bytes = payloadBytes({ count: BigInt(count) }, repeated(PAYMENT_BYTES, count));
    expect(bytes.length).toBe(MAX_FRAME_BYTES + 12);
    const many = Array.from({ length: count }, () => PAYMENT);
    expect(() => encodeBlockPayload({ ...payload, transactions: many })).toThrow(
      `The block payload encodes to ${bytes.length} bytes, over its limit of ${MAX_FRAME_BYTES}.`,
    );
    expect(refusal(() => decodeBlockPayload(bytes, RULES))?.detail).toBe(
      `a block payload of ${bytes.length} bytes is over its limit of ${MAX_FRAME_BYTES}`,
    );
  });

  it('b3_g4_refuses a transaction of a scheme 1 account, as the node does whatever its genesis file enables', () => {
    // The scheme byte of the signer, then of the receiver: 35 and 76 bytes into the transaction.
    for (const [at, field] of [[35, 'signer'], [76, 'transaction body to']] as const) {
      const bytes = encodeBlockPayload(payload);
      expect(bytes[50 + at]).toBe(0);
      bytes[50 + at] = 1;
      expect(refusal(() => decodeBlockPayload(bytes, RULES))).toEqual({ reason: 'bad_tx_encoding', index: 0, detail: `scheme_disabled while reading ${field}` });
      expect(() => decodeBlockPayload(bytes, RULES)).toThrow(`transaction 0 (bad_tx_encoding): scheme_disabled while reading ${field}.`);
    }
  });

  it('b4_is refused cut short at every length, naming the field it ends in, and encodes no malformed field', () => {
    // The count of the list is held to the bytes left before the transaction is read, at 173 bytes, the shortest kind.
    namesTheFieldItEndsIn(encodeBlockPayload(payload), (cut) => decodeBlockPayload(cut, RULES), [
      ['block payload version', 2], ['block payload height', 8], ['block payload parent hash', 32], ['block payload transactions', 8 + 173],
      ['a InstantPayment has 222 bytes, the input has', 222 - 173], ['block payload post-state root', 32],
    ]);
    namesTheField('payload.height', () => encodeBlockPayload({ ...payload, height: -1n }));
    namesTheField('payload.parentHash', () => encodeBlockPayload({ ...payload, parentHash: 'ab' }));
    namesTheField('payload.postRoot', () => encodeBlockPayload({ ...payload, postRoot: 'ab' }));
  });

  it('throws on an error that is no refusal of the SDK as it was', () => {
    const odd = new Error('raised by the list of kinds');
    const enabledKinds = Object.assign([0x01], {
      includes: () => {
        throw odd;
      },
    });
    expect(() => decodeBlockPayload(encodeBlockPayload(payload), { chainId: CHAIN, enabledKinds })).toThrow(odd);
  });

  it("b3_g1_g2_says what is wrong with a transaction's first bytes: its version, its kind, or that they end", () => {
    const said = (bytes: Uint8Array): unknown => refusal(() => decodeBlockPayload(bytes, RULES));
    const version = encodeBlockPayload(payload);
    version[50 + 1] = 1;
    expect(said(version)).toEqual({ reason: 'bad_tx_encoding', index: 0, detail: 'transaction version 258 is not 2' });
    const kind = encodeBlockPayload(payload);
    kind[50 + 34] = 0x50;
    expect(said(kind)).toEqual({ reason: 'unknown_kind', index: 0, detail: 'kind tag 0x50 has no assigned kind' });
    // Two refunds of 254 bytes and the first bytes of a third: enough for three transactions of the shortest kind, 173 bytes.
    const two = payloadBytes({ count: 3n }, repeated(REFUND_BYTES, 2)).slice(0, 50 + 2 * 254);
    for (const [there, detail] of [
      [20, 'the input has 20 bytes, shorter than a transaction header'],
      [34, 'the input has 34 bytes, shorter than a transaction header'],
      [35, 'a Refund has 254 bytes, the input has 35'],
    ] as const) {
      expect(said(new Uint8Array([...two, ...REFUND_BYTES.slice(0, there)]))).toEqual({ reason: 'bad_tx_encoding', index: 2, detail });
    }
  });
});

describe("the node's golden vectors of a block, its payload, its certificate and block sync", () => {
  const consensus = vectorFile('consensus');
  const vector = (file: Vectors, name: string): Record<string, unknown> => {
    const found = file.vectors.find((v) => v.name === name);
    expect(found, `the node has no vector ${name}`).toBeDefined();
    return found as Record<string, unknown>;
  };
  const vectorBytes = (file: Vectors, name: string): Uint8Array => hexToBytes(vector(file, name)['bytes_hex'] as string);

  /** The network of the node's genesis.bin build 0, whose chain every vector is signed for, or of build 1, the same validators under another launch nonce. */
  const sampleNetwork = (index: 0 | 1): Network => {
    const builds = vector(vectorFile('genesis'), 'genesis_launch_nonce')['builds'] as Array<Record<string, string>>;
    const build = builds[index] as Record<string, string>;
    return networkFromGenesis(hexToBytes(build['genesis_bin_hex'] as string), build['chain_id'] as string);
  };

  it('i16_block decodes, re-encodes byte for byte, and hashes to its block hash', () => {
    const bytes = vectorBytes(consensus, 'block');
    const block = decodeBlock(bytes);
    expect(encodeBlock(block)).toEqual(bytes);
    expect(blockHash(block)).toBe(vector(consensus, 'block')['block_hash']);
    const payload = decodeBlockPayload(hexToBytes(block.payload), RULES);
    expect(encodeBlockPayload(payload)).toEqual(hexToBytes(block.payload));
    expect([payload.height, payload.parentHash]).toEqual([block.height, block.parent]);
  });

  it('i16_block_request decodes to heights 1 to 64 and re-encodes byte for byte', () => {
    const bytes = vectorBytes(consensus, 'block_request');
    expect(decodeBlockRequest(bytes)).toEqual({ fromHeight: 1n, toHeight: 64n });
    expect(encodeBlockRequest({ fromHeight: 1n, toHeight: 64n })).toEqual(bytes);
  });

  // Every kind the node's genesis files can enable: all but the two reserved ones.
  const TEN_KINDS: PayloadRules = { chainId: CHAIN, enabledKinds: Object.values(TxKind).filter((tag) => tag < TxKind.IdentityAttest) };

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
    expect(refusal(() => decodeBlockPayload(vectorBytes(transactions, name), TEN_KINDS))).toMatchObject({ reason, index });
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
    expect(refusal(() => verifyCommittedBlock(committed, sampleNetwork(0)))).toBeUndefined();
    expect(refusal(() => verifyCommittedBlock(committed, sampleNetwork(1)))?.reason).toBe('wrong_chain');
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
      expect(refusal(() => decodeCommittedBlock(bytes.slice(0, at), network))?.reason, `${at} bytes`).toBe('bad_block_encoding');
    }
  });

  it('c2_counts each read under block and each certificate check under certificate, passed and refused', () => {
    const networks = [sampleNetwork(0), sampleNetwork(1)] as const;
    const bytes = vectorBytes(consensus, 'committed_block');
    resetMeasurements();
    decodeCommittedBlock(bytes, networks[0]);
    decodeBlockResponse(vectorBytes(consensus, 'block_response'), networks[0], { fromHeight: 1n, toHeight: 64n });
    expect(refusal(() => decodeCommittedBlock(bytes, networks[1]))?.reason).toBe('wrong_chain');
    expect(refusal(() => decodeCommittedBlock(bytes.slice(1), networks[0]))?.reason).toBe('bad_block_encoding');
    expect(measurements()).toEqual({
      'block:bad_block_encoding': 1,
      'block:ok': 2,
      'block:wrong_chain': 1,
      'certificate:ok': 2,
      'certificate:wrong_chain': 1,
    });
  });
});

describe("the certificate check's count of a refused network, and the request's height limit (G4, H7, H8)", () => {
  it('c2_counts a network verifyCommittedBlock refuses under certificate, beside the outcomes the certificate check counts', () => {
    resetMeasurements();
    const handed: Network = { ...NETWORK, validators: [...NETWORK.validators] };
    expect(refusal(() => verifyCommittedBlock(COMMITTED(), handed))?.reason).toBe('network_not_from_genesis');
    verifyCommittedBlock(COMMITTED(), NETWORK);
    expect(measurements()).toEqual({ 'certificate:network_not_from_genesis': 1, 'certificate:ok': 1 });
  });

  it('refuses a request height outside u64, naming the field and not the height', () => {
    for (const request of [
      { fromHeight: 2n ** 64n + 9n, toHeight: 1n },
      { fromHeight: 1n, toHeight: -9n },
    ]) {
      let error: unknown;
      try {
        encodeBlockRequest(request);
      } catch (e) {
        error = e;
      }
      expect(CerebralError.is(error)).toBe(true);
      expect((error as CerebralError).code).toBe(CerebralErrorCode.InvalidArgument);
      const refusedHeight = request.fromHeight === 1n ? request.toHeight : request.fromHeight;
      expect((error as CerebralError).message).not.toContain(refusedHeight.toString());
      expect((error as CerebralError).message).toContain(request.fromHeight === 1n ? 'request.toHeight' : 'request.fromHeight');
    }
    // Control: the largest heights u64 holds are encoded.
    expect(encodeBlockRequest({ fromHeight: 2n ** 64n - 1n, toHeight: 2n ** 64n - 1n })).toHaveLength(16);
  });

  it('names the field a request cut short ends in, and the bounds of a height', () => {
    namesTheFieldItEndsIn(encodeBlockRequest({ fromHeight: 1n, toHeight: 2n }), decodeBlockRequest, [['block request from height', 8], ['block request to height', 8]]);
    expect(() => encodeBlockRequest({ fromHeight: 2n ** 64n, toHeight: 0n })).toThrow('request.fromHeight must be between 0 and 18446744073709551615.');
  });

  it('refuses a proposer index outside u32 without repeating it', () => {
    const message = (() => {
      try {
        blockHash({ ...BLOCK(), proposerIndex: 4294967296 + 777 });
      } catch (e) {
        return (e as CerebralError).message;
      }
      return '';
    })();
    expect(message).toMatch(/proposerIndex/);
    expect(message).not.toContain('4294968073');
  });
});

describe('a block is read only with a network (H7)', () => {
  it('c2_refuses a missing network before reading the bytes, in each reader', () => {
    const bytes = encodeCommittedBlock(COMMITTED());
    for (const missing of [undefined, null] as unknown as Network[]) {
      for (const call of [
        () => decodeCommittedBlock(bytes, missing),
        () => verifyCommittedBlock(COMMITTED(), missing),
        () => decodeBlockResponse(encodeBlockResponse({ blocks: [] }), missing, { fromHeight: 1n, toHeight: 1n }),
        // input no reader can read: a reader that read it before the network would refuse it otherwise
        () => decodeCommittedBlock(new Uint8Array([0xff]), missing),
        () => verifyCommittedBlock({} as CommittedBlock, missing),
        () => decodeBlockResponse(new Uint8Array([0xff]), missing, { fromHeight: 1n, toHeight: 1n }),
      ]) {
        let error: unknown;
        try {
          call();
        } catch (e) {
          error = e;
        }
        expect(CerebralError.is(error)).toBe(true);
        expect((error as CerebralError).message).toMatch(/networkFromGenesis/);
      }
    }
    // Control: the same block reads with its network.
    expect(decodeCommittedBlock(bytes, NETWORK).block.height).toBe(7n);
  });

  it('c2_refuses in the response reader a network networkFromGenesis did not make, whatever the response holds', () => {
    const handed: Network = { ...NETWORK, validators: [...NETWORK.validators] };
    const asked = { fromHeight: 7n, toHeight: 7n };
    for (const bytes of [encodeBlockResponse({ blocks: [COMMITTED()] }), encodeBlockResponse({ blocks: [] }), new Uint8Array([0xff])]) {
      expect(refusal(() => decodeBlockResponse(bytes, handed, asked))?.reason).toBe('network_not_from_genesis');
    }
    // Control: the same response reads with the network its genesis file made.
    expect(decodeBlockResponse(encodeBlockResponse({ blocks: [COMMITTED()] }), NETWORK, asked).blocks).toHaveLength(1);
  });
});
