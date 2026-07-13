import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  canonicalTransferBytes,
  decodeAddress,
  encodeSignedTransfer,
  hexToBytes,
  normaliseHex,
} from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type { TransferIntent } from './types.js';

const ADDR_A = '01'.repeat(32);
const ADDR_B = '02'.repeat(32);
const SIGNER = 'ab'.repeat(32);
const SIGNATURE = 'cd'.repeat(64);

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
    expect(decodeAddress(ADDR_A, 'from')).toHaveLength(32);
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

describe('canonicalTransferBytes', () => {
  const intent: TransferIntent = { from: ADDR_A, to: ADDR_B, amount: '500', nonce: 0 };

  it('produces exactly 88 bytes', () => {
    expect(canonicalTransferBytes(intent)).toHaveLength(88);
  });

  it('matches the known layout from || to || amount(u128 LE) || nonce(u64 LE)', () => {
    // amount 500 = 0x01F4 -> little-endian first bytes f4 01, then padding.
    const expected = ADDR_A + ADDR_B + 'f401' + '00'.repeat(14) + '00'.repeat(8);
    expect(bytesToHex(canonicalTransferBytes(intent))).toBe(expected);
  });

  it('encodes a u128 amount beyond the JS safe-integer range without loss', () => {
    const u128Max = (2n ** 128n - 1n).toString();
    const bytes = canonicalTransferBytes({ ...intent, amount: u128Max });
    // amount occupies bytes 64..80 and must be all 0xff.
    expect(bytesToHex(bytes.slice(64, 80))).toBe('ff'.repeat(16));
  });

  it('encodes the nonce little-endian at offset 80', () => {
    const bytes = canonicalTransferBytes({ ...intent, nonce: 1 });
    expect(bytesToHex(bytes.slice(80, 88))).toBe('01' + '00'.repeat(7));
  });

  it('rejects an amount above u128 max', () => {
    const tooBig = (2n ** 128n).toString();
    expect(() => canonicalTransferBytes({ ...intent, amount: tooBig })).toThrowError(/maximum/);
  });

  it('rejects a non-integer nonce', () => {
    expect(() => canonicalTransferBytes({ ...intent, nonce: 1.5 })).toThrowError(/non-negative integer/);
  });

  it('rejects a non-decimal amount', () => {
    expect(() => canonicalTransferBytes({ ...intent, amount: '0x10' })).toThrowError(/decimal integer/);
  });
});

describe('encodeSignedTransfer', () => {
  const intent: TransferIntent = { from: ADDR_A, to: ADDR_B, amount: '500', nonce: 0 };

  it('produces exactly 184 bytes: transfer(88) || signer(32) || signature(64)', () => {
    const bytes = encodeSignedTransfer({ intent, signer: SIGNER, signature: SIGNATURE });
    expect(bytes).toHaveLength(184);
    expect(bytesToHex(bytes.slice(0, 88))).toBe(bytesToHex(canonicalTransferBytes(intent)));
    expect(bytesToHex(bytes.slice(88, 120))).toBe(SIGNER);
    expect(bytesToHex(bytes.slice(120, 184))).toBe(SIGNATURE);
  });

  it('rejects a signature that is not 64 bytes', () => {
    expect(() =>
      encodeSignedTransfer({ intent, signer: SIGNER, signature: 'cd'.repeat(63) }),
    ).toThrowError(/64-byte/);
  });

  it('rejects a signer that is not 32 bytes', () => {
    expect(() =>
      encodeSignedTransfer({ intent, signer: 'ab'.repeat(31), signature: SIGNATURE }),
    ).toThrowError(/signer/);
  });
});
