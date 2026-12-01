import { describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { ED25519_TORSION_SUBGROUP, ed25519 } from '@noble/curves/ed25519';
import {
  MAX_TX_BYTES,
  MIN_TX_BYTES,
  TX_KIND_OFFSET,
  TxKind,
  ZERO_REFERENCE,
  decodeSignedTx,
  deserialiseSignedTransaction,
  encodeSignedTx,
  encodeTransaction,
  randomReference,
  saltedReference,
  serialiseSignedTransaction,
  signedTxLength,
  toSignedTransaction,
  verifySignedTx,
  checkReceivingAddress,
  type SignedTx,
  type Transaction,
  type TxKindName,
} from './tx.js';

const CHAIN = '07'.repeat(32);
const SIGNER = '0a'.repeat(32);
const TO = '0b'.repeat(32);
const SIG = 'cd'.repeat(64);

function payment(overrides: Partial<Transaction> = {}): Transaction {
  return {
    chainId: CHAIN,
    signer: SIGNER,
    nonce: 0n,
    body: { type: 'InstantPayment', to: TO, amount: 100n, reference: ZERO_REFERENCE },
    ...overrides,
  };
}

function signedBytes(tx: Transaction = payment()): Uint8Array {
  return encodeSignedTx({ tx, signature: SIG });
}

function reason(fn: () => unknown): string | undefined {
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

describe('kind table', () => {
  it('gives every kind the length of the ADR-011 kind table', () => {
    const table: Record<TxKindName, number> = {
      InstantPayment: 222,
      Refund: 254,
      ProtectedPayment: 230,
      ReversalRequest: 205,
      ReversalAccept: 173,
      ReversalRefuse: 205,
      DisputeResolve: 221,
      MandateCreate: 238,
      MandateCollect: 221,
      MandateCancel: 173,
      IdentityAttest: 214,
      NameRegister: 173,
    };
    for (const [kind, bytes] of Object.entries(table) as Array<[TxKindName, number]>) {
      expect(signedTxLength(kind), kind).toBe(bytes);
    }
    expect(MIN_TX_BYTES).toBe(173);
    expect(MAX_TX_BYTES).toBe(254);
  });

  it('keeps the assigned tags', () => {
    expect(TxKind).toEqual({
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
    });
  });

  it('encodes and decodes the reserved kinds, which have no node vector yet', () => {
    const attest: Transaction = payment({
      body: { type: 'IdentityAttest', subject: TO, commitment: '33'.repeat(32), expiresAt: 9n },
    });
    const name: Transaction = payment({ body: { type: 'NameRegister', name: '44'.repeat(32) } });
    for (const tx of [attest, name]) {
      const bytes = signedBytes(tx);
      expect(bytes.length).toBe(signedTxLength(tx.body.type));
      expect(decodeSignedTx(bytes).tx).toEqual(tx);
    }
  });
});

describe('InstantPayment layout', () => {
  it('places each field at its offset', () => {
    const bytes = signedBytes(payment({ nonce: 5n }));
    expect(bytes.length).toBe(222);
    expect(bytesToHex(bytes.slice(0, 2))).toBe('0200');
    expect(bytesToHex(bytes.slice(2, 34))).toBe(CHAIN);
    expect(bytes[TX_KIND_OFFSET]).toBe(0x01);
    expect(bytes[35]).toBe(0);
    expect(bytesToHex(bytes.slice(36, 68))).toBe(SIGNER);
    expect(bytesToHex(bytes.slice(68, 76))).toBe('05' + '00'.repeat(7));
    expect(bytes[76]).toBe(0);
    expect(bytesToHex(bytes.slice(77, 109))).toBe(TO);
    expect(bytesToHex(bytes.slice(109, 125))).toBe('64' + '00'.repeat(15));
    expect(bytesToHex(bytes.slice(125, 157))).toBe(ZERO_REFERENCE);
    expect(bytes[157]).toBe(0);
    expect(bytesToHex(bytes.slice(158))).toBe(SIG);
  });

  it('signs the bytes before the signature scheme byte', () => {
    expect(bytesToHex(encodeTransaction(payment()))).toBe(bytesToHex(signedBytes().slice(0, 157)));
  });
});

describe('strict decoder', () => {
  it('round-trips a payment', () => {
    const signed: SignedTx = { tx: payment(), signature: SIG };
    expect(decodeSignedTx(encodeSignedTx(signed))).toEqual(signed);
  });

  it('refuses one trailing byte, one missing byte, and empty input', () => {
    const bytes = signedBytes();
    const trailing = new Uint8Array([...bytes, 0]);
    expect(reason(() => decodeSignedTx(trailing))).toBe('bad_tx_encoding');
    expect(reason(() => decodeSignedTx(bytes.slice(0, -1)))).toBe('bad_tx_encoding');
    expect(reason(() => decodeSignedTx(new Uint8Array(0)))).toBe('bad_tx_encoding');
    expect(reason(() => decodeSignedTx(bytes.slice(0, TX_KIND_OFFSET)))).toBe('bad_tx_encoding');
  });

  it('checks the fixed length before any field, as the node does', () => {
    // A scheme-1 signature alone is signature_invalid; with one trailing byte
    // the length check refuses it first.
    const bytes = signedBytes();
    bytes[222 - 65] = 1;
    expect(reason(() => decodeSignedTx(bytes))).toBe('signature_invalid');
    expect(reason(() => decodeSignedTx(new Uint8Array([...bytes, 0])))).toBe('bad_tx_encoding');
  });

  it('refuses input over the longest kind', () => {
    const oversize = new Uint8Array(MAX_TX_BYTES + 1);
    oversize.set(signedBytes());
    expect(reason(() => decodeSignedTx(oversize))).toBe('bad_tx_encoding');
  });

  it('refuses every version other than 2', () => {
    for (const version of [0, 1, 3, 0x0102]) {
      const bytes = signedBytes();
      bytes[0] = version & 0xff;
      bytes[1] = version >> 8;
      expect(reason(() => decodeSignedTx(bytes)), `version ${version}`).toBe('bad_tx_encoding');
    }
  });

  it('refuses every unassigned kind tag as unknown_kind', () => {
    const assigned = new Set<number>(Object.values(TxKind));
    for (let tag = 0; tag < 256; tag++) {
      if (assigned.has(tag)) {
        continue;
      }
      const bytes = signedBytes();
      bytes[TX_KIND_OFFSET] = tag;
      expect(reason(() => decodeSignedTx(bytes)), `tag ${tag}`).toBe('unknown_kind');
    }
  });

  it('refuses a kind the rules leave out, before its length', () => {
    const bytes = signedBytes();
    bytes[TX_KIND_OFFSET] = 0x30;
    expect(reason(() => decodeSignedTx(bytes, { enabledKinds: [0x01] }))).toBe('kind_not_enabled');
    expect(reason(() => decodeSignedTx(signedBytes(), { enabledKinds: [0x01] }))).toBeUndefined();
  });

  it('refuses a signer or recipient of scheme 1 or an unknown scheme', () => {
    for (const offset of [35, 76]) {
      for (const scheme of [1, 2, 0xff]) {
        const bytes = signedBytes();
        bytes[offset] = scheme;
        expect(reason(() => decodeSignedTx(bytes)), `offset ${offset} scheme ${scheme}`).toBe('bad_tx_encoding');
      }
    }
  });

  it('refuses an unknown signature scheme as bad_tx_encoding and scheme 1 as signature_invalid', () => {
    const at = 222 - 65;
    for (const scheme of [2, 3, 0x7f, 0xff]) {
      const bytes = signedBytes();
      bytes[at] = scheme;
      expect(reason(() => decodeSignedTx(bytes)), `scheme ${scheme}`).toBe('bad_tx_encoding');
    }
    const p256 = signedBytes();
    p256[at] = 1;
    expect(reason(() => decodeSignedTx(p256))).toBe('signature_invalid');
    expect(reason(() => decodeSignedTx(p256, { chainId: CHAIN }))).toBe('signature_invalid');
  });

  it('judges a scheme 1 signature byte after the chain identifier, as the node does', () => {
    // Rule G5 precedes G6: on another chain the reason is wrong_chain.
    const p256 = signedBytes();
    p256[222 - 65] = 1;
    expect(reason(() => decodeSignedTx(p256, { chainId: '08'.repeat(32) }))).toBe('wrong_chain');
    expect(reason(() => decodeSignedTx(p256, { chainId: CHAIN }))).toBe('signature_invalid');
  });

  it('refuses another chain only when the rules name one', () => {
    const bytes = signedBytes();
    expect(reason(() => decodeSignedTx(bytes, { chainId: '08'.repeat(32) }))).toBe('wrong_chain');
    expect(reason(() => decodeSignedTx(bytes, { chainId: CHAIN }))).toBeUndefined();
  });

  it('takes bytes, not hex', () => {
    expect(() => decodeSignedTx(bytesToHex(signedBytes()) as unknown as Uint8Array)).toThrowError(/Uint8Array/);
  });

  it('reads the decoded kind from the tag, so a kind swap still decodes', () => {
    const accept = signedBytes(payment({ body: { type: 'ReversalAccept', paymentId: '03'.repeat(32) } }));
    accept[TX_KIND_OFFSET] = 0x22;
    expect(decodeSignedTx(accept).tx.body.type).toBe('MandateCancel');
  });
});

describe('encoder validation', () => {
  it('refuses fields outside their width', () => {
    expect(() => encodeTransaction(payment({ nonce: 1n << 64n }))).toThrowError(/nonce/);
    expect(() => encodeTransaction(payment({ nonce: -1n }))).toThrowError(/nonce/);
    expect(() =>
      encodeTransaction(payment({ body: { type: 'InstantPayment', to: TO, amount: 1n << 128n, reference: ZERO_REFERENCE } })),
    ).toThrowError(/body.amount/);
  });

  it('refuses a reference of 31 or 33 bytes (rule PD1)', () => {
    for (const reference of ['00'.repeat(31), '00'.repeat(33)]) {
      expect(() =>
        encodeTransaction(payment({ body: { type: 'InstantPayment', to: TO, amount: 1n, reference } })),
      ).toThrowError(/body.reference/);
    }
  });

  it('refuses a chain identifier, signer or signature of the wrong length', () => {
    expect(() => encodeTransaction(payment({ chainId: '07'.repeat(31) }))).toThrowError(/chainId/);
    expect(() => encodeTransaction(payment({ signer: '0a'.repeat(33) }))).toThrowError(/signer/);
    expect(() => encodeSignedTx({ tx: payment(), signature: 'cd'.repeat(63) })).toThrowError(/signature/);
  });

  it('refuses an unknown body type', () => {
    const tx = payment({ body: { type: 'Transfer' } as unknown as Transaction['body'] });
    expect(() => encodeTransaction(tx)).toThrowError(/body.type/);
  });

  it('accepts hex with a 0x prefix and upper case, and decodes to lower case', () => {
    const upper = { ...payment(), chainId: '0x' + CHAIN.toUpperCase() };
    expect(encodeTransaction(upper)).toEqual(encodeTransaction(payment()));
    expect(decodeSignedTx(hexToBytes(bytesToHex(signedBytes()))).tx.chainId).toBe(CHAIN);
  });
});

describe('body type lookup', () => {
  it.each(['toString', '__proto__', 'constructor', 'hasOwnProperty'])(
    'refuses the inherited name %s as invalid_argument',
    (type) => {
      const tx = payment({ body: { type } as unknown as Transaction['body'] });
      expect(() => encodeTransaction(tx)).toThrowError(
        expect.objectContaining({ code: CerebralErrorCode.InvalidArgument, message: expect.stringMatching(/body.type/) }),
      );
    },
  );
});

describe('random references', () => {
  it('randomReference returns 32 random bytes', () => {
    const a = randomReference();
    const b = randomReference();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it('saltedReference(text) draws a 16-byte salt and returns it with the reference', () => {
    const one = saltedReference('INV-2026-0042');
    const two = saltedReference('INV-2026-0042');
    expect(one.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(one.reference).toMatch(/^[0-9a-f]{64}$/);
    expect(saltedReference(one.salt, 'INV-2026-0042')).toBe(one.reference);
    expect(two.salt).not.toBe(one.salt);
    expect(two.reference).not.toBe(one.reference);
  });

  it('fails with platform_unsupported when the runtime has no getRandomValues', () => {
    vi.stubGlobal('crypto', undefined);
    try {
      expect(() => randomReference()).toThrowError(
        expect.objectContaining({ code: CerebralErrorCode.PlatformUnsupported }),
      );
      expect(() => saltedReference('x')).toThrowError(/getRandomValues/);
      // The explicit-salt form needs no randomness.
      expect(saltedReference('5a'.repeat(16), 'x')).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('signature verification', () => {
  // The node golden vector tx_instant_payment (vectors/node/transactions.json).
  const VECTOR =
    '0200d2ba91eb136386826bd87d67b8acda46ae051bd7970e007f367cc90dcd70c3510100884b8857f4eaa1613c61504db34d4beaf346517a0e31de3cddd4d9b4201d9d0b000000000000000000a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0e2040000000000000000000000000000a332d294dcd745320568f8c1d97d1db278ef83785698170aa5fe54bba34f999f005a9fe0187d67b6b963dcf6b0e372604d0efc12d44e1ab9f5a0d806fb23f816e49642065adafef574f7904bc61e357b8a6f62dc2037cdf0114d51d50ca43fd909';

  it('accepts the node signature and refuses a changed field or signature', () => {
    const signed = decodeSignedTx(hexToBytes(VECTOR));
    expect(verifySignedTx(signed)).toBe(true);
    expect(verifySignedTx({ ...signed, tx: { ...signed.tx, nonce: 1n } })).toBe(false);
    expect(verifySignedTx({ ...signed, tx: { ...signed.tx, chainId: 'ee'.repeat(32) } })).toBe(false);
    const flipped = (signed.signature.slice(0, -2) + (signed.signature.endsWith('09') ? '08' : '09')) as string;
    expect(verifySignedTx({ ...signed, signature: flipped })).toBe(false);
  });

  it('refuses a signer that is not a curve point instead of throwing', () => {
    const signed = decodeSignedTx(hexToBytes(VECTOR));
    expect(verifySignedTx({ ...signed, tx: { ...signed.tx, signer: 'ff'.repeat(32) } })).toBe(false);
  });
});

describe('SignedTransaction serialisation', () => {
  const VECTOR = hexToBytes(
    '0200d2ba91eb136386826bd87d67b8acda46ae051bd7970e007f367cc90dcd70c3510100884b8857f4eaa1613c61504db34d4beaf346517a0e31de3cddd4d9b4201d9d0bffffffffffffffff00a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff006822aceca36bd597dbaa05a5583ca8e2c2eee5bae732d333a978dcfabf2b61f471efeeea762dbad03fb5f2591e23b3263f16d8f4f3261cc0a9d64966cf348d09',
  );
  const signed = toSignedTransaction(decodeSignedTx(VECTOR));

  it('round-trips through JSON, including a u64-maximum nonce', () => {
    expect(() => JSON.stringify(signed)).toThrow(TypeError);
    const json = serialiseSignedTransaction(signed);
    expect(JSON.parse(json).nonce).toBe('18446744073709551615');
    expect(deserialiseSignedTransaction(json)).toEqual(signed);
  });

  it('refuses a record whose fields disagree with raw', () => {
    const record = JSON.parse(serialiseSignedTransaction(signed));
    for (const [field, value] of [
      ['amount', '1'],
      ['nonce', '0'],
      ['to', '00'.repeat(32)],
      ['txId', 'aa'.repeat(32)],
    ]) {
      expect(() => deserialiseSignedTransaction(JSON.stringify({ ...record, [field as string]: value }))).toThrowError(
        new RegExp(`${field as string} does not match`),
      );
    }
  });

  it('refuses a raw whose signature fails, and input that is not a record', () => {
    const record = JSON.parse(serialiseSignedTransaction(signed));
    const raw = record.raw as string;
    const tampered = raw.slice(0, -2) + (raw.endsWith('09') ? '08' : '09');
    expect(() => deserialiseSignedTransaction(JSON.stringify({ ...record, raw: tampered }))).toThrowError(
      expect.objectContaining({ code: CerebralErrorCode.SignatureInvalid }),
    );
    expect(() => deserialiseSignedTransaction('not json')).toThrowError(/not valid JSON/);
    expect(() => deserialiseSignedTransaction('{}')).toThrowError(/raw hex field/);
  });
});

describe('checkReceivingAddress', () => {
  /** The reason code a call refuses with, or undefined when it passes. */
  function reasonOf(address: string, scheme?: number): string | undefined {
    try {
      checkReceivingAddress(address, 'to', scheme);
    } catch (error) {
      if (CerebralError.is(error)) {
        expect(error.code).toBe(CerebralErrorCode.InvalidArgument);
        return error.details?.reason ?? error.message;
      }
      throw error;
    }
    return undefined;
  }

  const IDENTITY = '01' + '00'.repeat(31);
  // y = p + 1, the identity written at or above the field prime.
  const IDENTITY_Y_P_PLUS_1 = 'ee' + 'ff'.repeat(30) + '7f';
  // y = 1 with the sign bit set on x = 0.
  const NEGATIVE_ZERO = '01' + '00'.repeat(30) + '80';

  it('passes an enrolled key and returns it as lowercase hex', () => {
    const key = bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(0x22)));
    expect(checkReceivingAddress(key.toUpperCase(), 'to')).toBe(key);
    expect(reasonOf(key)).toBeUndefined();
  });

  it('refuses the identity and the all-zero placeholders as small order', () => {
    expect(reasonOf(IDENTITY)).toBe('small_order');
    expect(reasonOf('00'.repeat(32))).toBe('small_order');
    expect(() => checkReceivingAddress('00'.repeat(32), 'payee')).toThrowError(
      /payee 0{64} cannot receive funds: it is a point of small order/,
    );
  });

  it('refuses every point of small order', () => {
    for (const point of ED25519_TORSION_SUBGROUP) {
      expect(reasonOf(point), point).toBe('small_order');
    }
  });

  it('refuses a non-canonical encoding before its order', () => {
    expect(reasonOf(IDENTITY_Y_P_PLUS_1)).toBe('non_canonical');
    expect(reasonOf(NEGATIVE_ZERO)).toBe('non_canonical');
  });

  it('refuses 32 bytes that are not a point', () => {
    const offCurve = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, '0').repeat(31) + '00').find(
      (hex) => {
        try {
          ed25519.Point.fromHex(hex, true);
          return false;
        } catch {
          return true;
        }
      },
    );
    expect(offCurve).toBeDefined();
    expect(reasonOf(offCurve as string)).toBe('not_a_point');
    expect(() => checkReceivingAddress(offCurve as string, 'to')).toThrowError(/not an Ed25519 point/);
  });

  it('refuses a scheme it cannot check, and a value that is not 32 bytes', () => {
    const key = bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(0x22)));
    expect(reasonOf(key, 1)).toMatch(/scheme 1 \(P-256\)/);
    expect(reasonOf(key, 7)).toMatch(/scheme 7/);
    expect(reasonOf('00'.repeat(31))).toMatch(/32/);
  });
});
