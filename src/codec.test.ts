import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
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
import { domainHash } from './hash.js';
import { ed25519PublicKey, ed25519Sign, ed25519Verify } from './test-helpers.js';
import {
  TxKind,
  decodeSignedTx,
  encodeSignedTx,
  encodeTransaction,
  saltedReference,
  signedTxLength,
  transactionId,
  verifySignedTx,
  type Transaction,
  type TxKindName,
  type TxRules,
} from './tx.js';
import { ed25519 } from '@noble/curves/ed25519';

// ---------------------------------------------------------------------------
// The golden vectors of cerebral-node, vendored by scripts/refresh-vectors.sh.
// ---------------------------------------------------------------------------

const VECTORS = new URL('../vectors/', import.meta.url);
const NODE_VECTORS = new URL('node/', VECTORS);

interface VectorFile {
  format: string;
  group: string;
  chain_id: string;
  vectors: Array<Record<string, unknown> & { name: string; type?: string }>;
}

function vectorFile(name: string): VectorFile {
  return JSON.parse(readFileSync(new URL(name, NODE_VECTORS), 'utf8')) as VectorFile;
}

const transactions = vectorFile('transactions.json');
const state = vectorFile('state.json');
const genesis = vectorFile('genesis.json');
const signatures = vectorFile('signatures.json');

const TX_TAG = 'cerebral:tx:v2';
const KIND_NAME = new Map<number, TxKindName>(
  (Object.entries(TxKind) as Array<[TxKindName, number]>).map(([name, tag]) => [tag, name]),
);
const U64_FIELDS = new Set(['windowBlocks', 'periodBlocks', 'termBlocks', 'expiresAt']);
const U128_FIELDS = new Set(['amount', 'amountToSender', 'capPerPeriod']);

function camel(name: string): string {
  return name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Build the SDK transaction from a vector's `fields`, in the vector's own units. */
function transactionFromFields(fields: Record<string, unknown>): Transaction {
  const kind = KIND_NAME.get(fields['kind'] as number);
  if (!kind) {
    throw new Error(`vector kind ${String(fields['kind'])} is not assigned`);
  }
  const body: Record<string, unknown> = { type: kind };
  for (const [key, value] of Object.entries(fields['body'] as Record<string, string>)) {
    const name = camel(key);
    body[name] = U64_FIELDS.has(name) || U128_FIELDS.has(name) ? BigInt(value) : value;
  }
  return {
    chainId: fields['chain_id'] as string,
    signer: fields['signer'] as string,
    nonce: BigInt(fields['nonce'] as string),
    body: body as unknown as Transaction['body'],
  };
}

function refusalReason(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (CerebralError.is(error)) {
      return error.details?.reason;
    }
    throw error;
  }
  return undefined;
}

const signedVectors = transactions.vectors.filter((v) => v.type === 'SignedTx');
const refusedVectors = transactions.vectors.filter((v) => v.type === 'RefusedTx');

/** The rules the node checks a refusal vector under (crates/cerebral-cli/tests/golden_vectors.rs). */
const ONE_KIND: TxRules = { chainId: transactions.chain_id, enabledKinds: [0x01] };
const TEN_KINDS: TxRules = {
  chainId: transactions.chain_id,
  enabledKinds: [0x01, 0x02, 0x10, 0x11, 0x12, 0x13, 0x14, 0x20, 0x21, 0x22],
};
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

  it('record the cerebral-node commit they came from', () => {
    const source = readFileSync(new URL('SOURCE', VECTORS), 'utf8');
    expect(source).toMatch(/^repo=Cerebral-Tech\/cerebral-node$/m);
    expect(source).toMatch(/^commit=[0-9a-f]{40}$/m);
    expect(source).toMatch(/^path=crates\/cerebral-consensus-core\/tests\/vectors$/m);
  });

  it('carry the format this reader understands', () => {
    for (const file of [transactions, state, genesis, signatures]) {
      expect(file.format).toBe('cerebral-golden-vectors/1');
    }
    expect(signedVectors.length).toBe(12);
    expect(refusedVectors.length).toBe(15);
    expect(signatures.chain_id).toBe(transactions.chain_id);
    expect(signatures.vectors.length).toBe(8);
  });

  it('sign for the chain identifier of the first genesis build, the hash of its genesis bytes', () => {
    const builds = (genesis.vectors.find((v) => v.name === 'genesis_launch_nonce')?.['builds'] ?? []) as Array<{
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
    expect(bytesToHex(bytes)).toBe(v['bytes_hex']);
    expect(bytes.length).toBe(v['length']);
    expect(signedTxLength(tx.body.type)).toBe(v['length']);
  });

  it.each(signedVectors.map((v) => [v.name, v] as const))('%s decodes to its fields and re-encodes', (_, v) => {
    const bytes = hexToBytes(v['bytes_hex'] as string);
    const decoded = decodeSignedTx(bytes, TEN_KINDS);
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
  const v = signedVectors.find((x) => x.name === 'tx_instant_payment');
  if (!v) {
    throw new Error('tx_instant_payment vector missing');
  }
  const tx = transactionFromFields(v['fields'] as Record<string, unknown>);
  const signer = hexToBytes(tx.signer);
  const signature = hexToBytes(v['signature_hex'] as string);
  const otherChain = 'ee'.repeat(32);

  it('a transfer signed for one chain_id verifies on that chain', () => {
    expect(ed25519Verify(signer, hexToBytes(transactionId(tx)), signature)).toBe(true);
  });

  it('a transfer signed for one chain_id fails verification on another', () => {
    const moved = { ...tx, chainId: otherChain };
    expect(transactionId(moved)).not.toBe(transactionId(tx));
    expect(ed25519Verify(signer, hexToBytes(transactionId(moved)), signature)).toBe(false);
  });

  it('the decoder refuses a transaction for another chain with wrong_chain', () => {
    const bytes = hexToBytes(v['bytes_hex'] as string);
    expect(refusalReason(() => decodeSignedTx(bytes, { chainId: otherChain }))).toBe('wrong_chain');
    expect(refusalReason(() => decodeSignedTx(bytes, { chainId: transactions.chain_id }))).toBeUndefined();
  });
});

describe('golden vectors: refused transactions', () => {
  it.each(refusedVectors.map((v) => [v.name, v] as const))('%s is refused with its reason', (name, v) => {
    const bytes = hexToBytes(v['bytes_hex'] as string);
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
  const find = (name: string) => {
    const v = refusedVectors.find((x) => x.name === name);
    if (!v) {
      throw new Error(`${name} vector missing`);
    }
    return hexToBytes(v['bytes_hex'] as string);
  };

  it('tx_refused_signature_scheme_1 decodes past G4 and is refused at G6', () => {
    const bytes = find('tx_refused_signature_scheme_1');
    expect(bytes[bytes.length - 65]).toBe(1);
    expect(refusalReason(() => decodeSignedTx(bytes, ONE_KIND))).toBe('signature_invalid');
    expect(refusalReason(() => decodeSignedTx(bytes))).toBe('signature_invalid');
  });

  it('tx_refused_signature_scheme_1_wrong_chain is refused at G5 before G6', () => {
    const bytes = find('tx_refused_signature_scheme_1_wrong_chain');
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
    const bytes = hexToBytes(v['bytes_hex'] as string);
    const decoded = decodeSignedTx(bytes, ONE_KIND);
    expect(decoded.tx.signer).toBe(v['public_key_hex']);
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
      const v = signatures.vectors.find((x) => x.name === name);
      expect(v, name).toBeDefined();
      const ok = ed25519.verify(
        hexToBytes(v?.['signature_hex'] as string),
        hexToBytes(v?.['tx_id'] as string),
        hexToBytes(v?.['public_key_hex'] as string),
        { zip215: false },
      );
      expect(ok, name).toBe(true);
    }
  });
});

describe('golden vectors: transaction list framing', () => {
  const v = transactions.vectors.find((x) => x.name === 'block_payload_v2_mixed_kinds');

  it('splits into transactions of the fixed length of each kind', () => {
    if (!v) {
      throw new Error('block_payload_v2_mixed_kinds vector missing');
    }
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
    const v = state.vectors.find((x) => x.name === 'reference_salted_hash');
    expect(v).toBeDefined();
    expect(saltedReference(v?.['salt'] as string, v?.['text'] as string)).toBe(v?.['reference']);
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
  it('accepts a 32-byte address', () => {
    expect(decodeAddress('01'.repeat(32), 'from')).toHaveLength(32);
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
