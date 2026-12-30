import { describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { ED25519_TORSION_SUBGROUP, ed25519 } from '@noble/curves/ed25519';
import {
  MADE_REFERENCES,
  MAX_MADE_REFERENCES,
  MAX_TX_BYTES,
  MIN_TX_BYTES,
  TX_KIND_OFFSET,
  TxKind,
  ZERO_REFERENCE,
  decodeSignedTx,
  decodeTransaction,
  deserialiseSignedTransaction,
  encodeSignedTx,
  encodeTransaction,
  randomReference,
  saltedReference,
  serialiseSignedTransaction,
  signedTxLength,
  toSignedTransaction,
  verifySignedTx,
  checkOpaqueReference,
  checkReceivingAddress,
  type SignedTx,
  type Transaction,
  type TxBody,
  type TxKindName,
} from './tx.js';

const CHAIN = '07'.repeat(32);
const SIGNER = `00${'0a'.repeat(32)}`;
const TO = `00${'0b'.repeat(32)}`;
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
    // The longest of all: a Refund with both its accounts at scheme 1.
    expect(MAX_TX_BYTES).toBe(256);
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

  it('encodes and decodes the reserved kinds', () => {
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
    expect(bytesToHex(bytes.slice(35, 68))).toBe(SIGNER);
    expect(bytesToHex(bytes.slice(68, 76))).toBe('05' + '00'.repeat(7));
    expect(bytes[76]).toBe(0);
    expect(bytesToHex(bytes.slice(76, 109))).toBe(TO);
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

describe('the bytes to sign, read back (decodeTransaction)', () => {
  const ID = '5a'.repeat(32);
  const REFERENCE = '7e'.repeat(32);
  const BODIES: { [Kind in TxKindName]: Omit<Extract<TxBody, { type: Kind }>, 'type'> } = {
    InstantPayment: { to: TO, amount: 1n, reference: REFERENCE },
    Refund: { paymentId: ID, to: TO, amount: 2n, reference: REFERENCE },
    ProtectedPayment: { to: TO, amount: 3n, windowBlocks: 4n, reference: REFERENCE },
    ReversalRequest: { paymentId: ID, reference: REFERENCE },
    ReversalAccept: { paymentId: ID },
    ReversalRefuse: { paymentId: ID, reference: REFERENCE },
    DisputeResolve: { paymentId: ID, amountToSender: 5n, reference: REFERENCE },
    MandateCreate: { payee: TO, capPerPeriod: 6n, periodBlocks: 7n, termBlocks: 8n, reference: REFERENCE },
    MandateCollect: { mandateId: ID, amount: 9n, reference: REFERENCE },
    MandateCancel: { mandateId: ID },
    IdentityAttest: { subject: TO, commitment: ID, expiresAt: 10n },
    NameRegister: { name: ID },
  };

  it.each(Object.entries(BODIES))('i16_gives back a %s, and refuses its bytes cut short, with one more, or signed', (type, fields) => {
    const tx = payment({ nonce: 11n, body: { type, ...fields } as TxBody });
    const bytes = encodeTransaction(tx);
    expect(decodeTransaction(bytes)).toEqual(tx);
    for (let length = 0; length < bytes.length; length++) {
      expect(reason(() => decodeTransaction(bytes.slice(0, length)))).toBe('bad_tx_encoding');
    }
    expect(reason(() => decodeTransaction(new Uint8Array([...bytes, 0])))).toBe('bad_tx_encoding');
    expect(reason(() => decodeTransaction(signedBytes(tx)))).toBe('bad_tx_encoding');
  });

  it('names the bytes that are left over, and throws on an error that is no refusal of a read as it was', () => {
    const bytes = encodeTransaction(payment());
    expect(() => decodeTransaction(new Uint8Array([...bytes, 0]))).toThrowError(/: trailing_bytes while reading transaction\.$/);
    Object.defineProperty(bytes, 'slice', { value: () => { throw new TypeError('odd'); } });
    expect(() => decodeTransaction(bytes)).toThrowError(new TypeError('odd'));
  });

  it('g1_g2_g4_refuses another version, an unassigned kind and a scheme byte its key does not fit, by the reasons of the node', () => {
    const changed = (at: number, value: number): string | undefined => {
      const bytes = encodeTransaction(payment());
      bytes[at] = value;
      return reason(() => decodeTransaction(bytes));
    };
    expect([changed(0, 1), changed(1, 1)]).toEqual(['bad_tx_encoding', 'bad_tx_encoding']);
    expect(changed(TX_KIND_OFFSET, 0x7f)).toBe('unknown_kind');
    // A 32-byte key behind the scheme byte of a 33-byte one, then behind an unassigned scheme byte.
    for (const scheme of [1, 2]) {
      expect([changed(TX_KIND_OFFSET + 1, scheme), changed(TX_KIND_OFFSET + 42, scheme)]).toEqual(['bad_tx_encoding', 'bad_tx_encoding']);
    }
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
    expect(() => encodeTransaction(payment({ signer: '0a'.repeat(32) }))).toThrowError(/signer is a bare 32-byte key/);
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
  it('h8_names the kinds in its error and never the refused one, which may be what a user typed', () => {
    const encode = (): unknown => encodeTransaction(payment({ body: { type: 'JohnSmith' } as unknown as Transaction['body'] }));
    expect(encode).toThrowError(/^body\.type must name a transaction kind \(InstantPayment, .*NameRegister\)\.$/);
  });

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

describe('the references this process made (rule PD3)', () => {
  it('pd3_holds what randomReference and saltedReference(text) made, and not one reproduced from a salt', () => {
    const made = [randomReference(), saltedReference('INV-2026-0042').reference];
    expect(made.map((reference) => MADE_REFERENCES.has(reference))).toEqual([true, true]);
    expect(MADE_REFERENCES.has(saltedReference('5a'.repeat(16), 'INV-2026-0042'))).toBe(false);
  });

  it('pd3_holds the newest 65,536, the oldest dropped first', () => {
    expect(MAX_MADE_REFERENCES).toBe(65_536);
    MADE_REFERENCES.clear();
    for (let i = 1; i < MAX_MADE_REFERENCES; i++) {
      MADE_REFERENCES.add(`older ${i}`);
    }
    const last = randomReference(); // the 65,536th drops none
    expect([MADE_REFERENCES.size, MADE_REFERENCES.has('older 1')]).toEqual([MAX_MADE_REFERENCES, true]);
    const newest = randomReference();
    expect(MADE_REFERENCES.size).toBe(MAX_MADE_REFERENCES);
    expect(['older 1', 'older 2', last, newest].map((r) => MADE_REFERENCES.has(r))).toEqual([false, true, true, true]);
    MADE_REFERENCES.clear();
  });
});

/** `text` in UTF-8, or in UTF-16 of the given byte order, then zero bytes to fill 32. */
function padded(text: string, utf16?: 'LE' | 'BE'): string {
  const bytes = new Uint8Array(32);
  const units = [...text].map((c) => c.charCodeAt(0));
  bytes.set(
    utf16 === undefined
      ? new TextEncoder().encode(text)
      : units.flatMap((u) => (utf16 === 'LE' ? [u & 0xff, u >> 8] : [u >> 8, u & 0xff])),
  );
  return bytesToHex(bytes);
}

/** 32 bytes that are no text, with `zeros` zero bytes in a row in the middle. */
const withZeros = (zeros: number): string => `${'c1'.repeat(16)}${'00'.repeat(zeros)}`.padEnd(64, 'c1');

describe('checkOpaqueReference (rule PD3)', () => {
  it.each([
    ['a name', padded('John Smith'), 'reads_as_text'],
    ['a phone number', padded('+27 82 123 4567'), 'reads_as_text'],
    ['an identity number', padded('8001015009087'), 'reads_as_text'],
    ['32 letters', '41'.repeat(32), 'reads_as_text'],
    ['text over lines, with a tab', padded('1\tHill Road\r\nCape Town, 8001'), 'reads_as_text'],
    ['a name with letters of two bytes', padded('Zoë Müller, Hout Straße, Ulm'), 'reads_as_text'],
    ['a name with letters of three bytes', padded('東京都千代田区丸の内一'.slice(0, 10)), 'reads_as_text'],
    ['a sign of four bytes', 'f09f9880'.repeat(8), 'reads_as_text'],
    ['a letter of two bytes with a zero byte between them', `c300a9${'41'.repeat(29)}`, 'reads_as_text'],

    ['16 characters in UTF-16, the low byte first', padded('Johann Sebastian', 'LE'), 'reads_as_text'],
    ['16 characters in UTF-16, the high byte first', padded('Johann Sebastian', 'BE'), 'reads_as_text'],
    ['a number of 8 bytes, padded after', `870e6da467060001${'00'.repeat(24)}`, 'zero_padded'],
    ['a number of 8 bytes, padded before', `${'00'.repeat(24)}870e6da467060001`, 'zero_padded'],
    ['8 zero bytes in a row', withZeros(8), 'zero_padded'],
    ['8 zero bytes at the start', `${'00'.repeat(8)}${'c1'.repeat(24)}`, 'zero_padded'],
  ])('pd3_refuses %s, naming the problem and never the value', (_, value, detail) => {
    const refuses = (): unknown => checkOpaqueReference(value);
    expect(refuses).toThrowError(
      expect.objectContaining({ code: CerebralErrorCode.InvalidArgument, details: { reason: 'not_opaque', detail } }),
    );
    expect(refuses).toThrowError(
      detail === 'reads_as_text' ? /^reference reads as text\. / : /^reference holds 8 or more zero bytes in a row, .*\. A block/,
    );
    expect(refuses).not.toThrowError(new RegExp(`${value.slice(0, 12)}|John|4567|8001015009087|Cape Town`));
  });

  it.each([
    ['all zero, the value for none', ZERO_REFERENCE],
    ['every byte 0xff', 'ff'.repeat(32)],
    ['a salted hash made elsewhere', saltedReference('5a'.repeat(16), 'INV-2026-0042')],
    ['7 zero bytes in a row', withZeros(7)],
    ['16 zero digits in a row that make 7 zero bytes', `${'c1'.repeat(12)}10${'00'.repeat(7)}01${'c1'.repeat(11)}`],
    ['text but for one byte that is no UTF-8', `ff${'41'.repeat(31)}`],
  ])('pd3_takes %s', (_, value) => {
    expect(checkOpaqueReference(value)).toBe(value);
  });

  it('pd3_reads as text what holds no control character but a tab, a line feed and a carriage return', () => {
    for (let code = 1; code <= 0xa1; code++) {
      const value = bytesToHex(new TextEncoder().encode(String.fromCharCode(code))).padEnd(64, '41');
      const control = (code < 0x20 && ![0x09, 0x0a, 0x0d].includes(code)) || (code >= 0x7f && code < 0xa0);
      expect([code, reason(() => checkOpaqueReference(value))]).toEqual([code, control ? undefined : 'not_opaque']);
    }
  });

  it('pd3_takes a reference this process made whatever its bytes, and gives lower case with no prefix', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(0x41) });
    try {
      const made = randomReference();
      expect(made).toBe('41'.repeat(32));
      expect(checkOpaqueReference(made)).toBe(made);
      MADE_REFERENCES.delete(made);
      expect(reason(() => checkOpaqueReference(made))).toBe('not_opaque');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(checkOpaqueReference(`0x${'FE'.repeat(32)}`)).toBe('fe'.repeat(32));
  });

  it('pd1_refuses a value that is not 32 bytes of hex, naming the field and never the value', () => {
    for (const value of ['7e'.repeat(31), '7e'.repeat(33), 'John Smith', 8001015009087 as unknown as string]) {
      expect(() => checkOpaqueReference(value)).toThrowError(/^reference must /);
      expect(() => checkOpaqueReference(value)).not.toThrowError(/7e7e|John|8001015009087/);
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
    expect(verifySignedTx({ ...signed, tx: { ...signed.tx, signer: `00${'ff'.repeat(32)}` } })).toBe(false);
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
      ['to', '00'.repeat(33)],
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
  function reasonOf(address: string): string | undefined {
    try {
      checkReceivingAddress(address, 'to');
    } catch (error) {
      if (CerebralError.is(error)) {
        expect(error.code).toBe(CerebralErrorCode.InvalidArgument);
        return error.details?.reason ?? error.message;
      }
      throw error;
    }
    return undefined;
  }

  const IDENTITY = '00' + '01' + '00'.repeat(31);
  // y = p + 1, the identity written at or above the field prime.
  const IDENTITY_Y_P_PLUS_1 = '00' + 'ee' + 'ff'.repeat(30) + '7f';
  // y = 1 with the sign bit set on x = 0.
  const NEGATIVE_ZERO = '00' + '01' + '00'.repeat(30) + '80';

  it('passes an enrolled key and returns it as lowercase hex', () => {
    const key = `00${bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(0x22)))}`;
    expect(checkReceivingAddress(key.toUpperCase(), 'to')).toBe(key);
    expect(reasonOf(key)).toBeUndefined();
  });

  it('refuses the identity and the all-zero placeholders as small order', () => {
    expect(reasonOf(IDENTITY)).toBe('small_order');
    expect(reasonOf('00'.repeat(33))).toBe('small_order');
    expect(() => checkReceivingAddress('00'.repeat(33), 'payee')).toThrowError(
      /payee 0{66} cannot receive funds: it is a point of small order/,
    );
  });

  it('refuses every point of small order', () => {
    for (const point of ED25519_TORSION_SUBGROUP) {
      expect(reasonOf(`00${point}`), point).toBe('small_order');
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
    expect(reasonOf(`00${offCurve}`)).toBe('not_a_point');
    expect(() => checkReceivingAddress(`00${offCurve}`, 'to')).toThrowError(/not an Ed25519 point/);
  });

  it('refuses an unassigned scheme, and a value that is not an encoded account', () => {
    const key = bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(0x22)));
    expect(reasonOf(`07${key}`)).toMatch(/scheme 7/);
    expect(reasonOf('00'.repeat(31))).toMatch(/32/);
  });
});
