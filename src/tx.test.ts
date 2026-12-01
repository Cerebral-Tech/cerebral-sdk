import { describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError } from './errors.js';
import {
  MAX_TX_BYTES,
  MIN_TX_BYTES,
  TX_KIND_OFFSET,
  TxKind,
  ZERO_REFERENCE,
  decodeSignedTx,
  encodeSignedTx,
  encodeTransaction,
  signedTxLength,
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
