/**
 * Accounts of scheme 1 (ECDSA P-256), which the keystore of a phone holds:
 * every payment between the schemes, the lengths they give, the networks that
 * take them, and the client signing with one.
 */

import { p256 } from '@noble/curves/p256';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils';
import { sha256 } from '@noble/hashes/sha2';
import { describe, expect, it } from 'vitest';
import { decodeBlockPayload, encodeBlockPayload } from './block.js';
import { buildInstantPayment, buildMandateCreate, buildProtectedPayment, buildRefund } from './build.js';
import { CerebralClient } from './client.js';
import { bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { domainHash } from './hash.js';
import { ed25519PublicKey, ed25519Sign, fakeFetch, httpResponse, p256Account, rpcMethod } from './test-helpers.js';
import {
  checkReceivingAddress,
  decodeSignedTx,
  decodeTransaction,
  deserialiseSignedTransaction,
  encodeSignedTx,
  encodeTransaction,
  serialiseSignedTransaction,
  signedTxLength,
  toSignedTransaction,
  transactionId,
  verifyP256Strict,
  verifySignedTx,
  type SignedTx,
  type Transaction,
  type TxKindName,
} from './tx.js';
import { DomainTag } from './types.js';

const CHAIN = 'd2'.repeat(32);
const RULES = { chainId: CHAIN, enabledSchemes: [0, 1] };

/** An account of either scheme with a fixed test key, signing as an enclave does. */
const scheme0 = (byte: number) => {
  const seed = new Uint8Array(32).fill(byte);
  return { address: `00${bytesToHex(ed25519PublicKey(seed))}`, sign: (digest: Uint8Array) => ed25519Sign(seed, digest) };
};
const scheme1 = (byte: number) => p256Account(new Uint8Array(32).fill(byte));
const ED = [scheme0(1), scheme0(2)] as const;
const P = [scheme1(0x31), scheme1(0x32)] as const;

/** A compressed key whose x coordinate, 1, has no point on P-256. */
const OFF_CURVE = `0102${'00'.repeat(31)}01`;

function sign(tx: Transaction, account: { sign: (digest: Uint8Array) => Uint8Array }): SignedTx {
  return { tx, signature: bytesToHex(account.sign(domainHash('cerebral:tx:v2', encodeTransaction(tx)))) };
}

function reason(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (CerebralError.is(error)) {
      return error.details?.reason ?? error.message;
    }
    throw error;
  }
  return undefined;
}

const PAYMENTS = [
  ['scheme 0 to scheme 0', ED[0], ED[1], 222],
  ['scheme 0 to scheme 1', ED[0], P[0], 223],
  ['scheme 1 to scheme 0', P[0], ED[0], 223],
  ['scheme 1 to scheme 1', P[0], P[1], 224],
] as const;

describe('a payment between the schemes', () => {
  it.each(PAYMENTS)('%s is built, signed, decoded and verified at its length', (_, from, to, length) => {
    const signed = sign(buildInstantPayment(CHAIN, { from: from.address, to: to.address, amount: '5', nonce: 0 }), from);
    const bytes = encodeSignedTx(signed);
    expect(bytes.length).toBe(length);
    // The signature's scheme byte is the signer's.
    expect(bytes[bytes.length - 65]).toBe(Number(from.address.slice(0, 2)));
    expect(decodeSignedTx(bytes, RULES)).toEqual(signed);
    expect(decodeTransaction(encodeTransaction(signed.tx))).toEqual(signed.tx);
    expect(verifySignedTx(signed)).toBe(true);
    expect(toSignedTransaction(signed)).toMatchObject({ from: from.address, to: to.address, signer: from.address });
    expect(deserialiseSignedTransaction(serialiseSignedTransaction(toSignedTransaction(signed)))).toEqual(toSignedTransaction(signed));
  });

  it.each(PAYMENTS)('%s is refused with one byte more or less', (_, from, to) => {
    const bytes = encodeSignedTx(sign(buildInstantPayment(CHAIN, { from: from.address, to: to.address, amount: '5', nonce: 0 }), from));
    expect(reason(() => decodeSignedTx(new Uint8Array([...bytes, 0]), RULES))).toBe('bad_tx_encoding');
    expect(reason(() => decodeSignedTx(bytes.slice(0, -1), RULES))).toBe('bad_tx_encoding');
  });

  it('is refused where the rules leave scheme 1 out, unless it names no scheme 1 account', () => {
    const answers = PAYMENTS.map(([, from, to]) => {
      const signed = sign(buildInstantPayment(CHAIN, { from: from.address, to: to.address, amount: '5', nonce: 0 }), from);
      return reason(() => decodeSignedTx(encodeSignedTx(signed), { chainId: CHAIN }));
    });
    expect(answers).toEqual([undefined, 'bad_tx_encoding', 'bad_tx_encoding', 'bad_tx_encoding']);
  });
});

describe('rule G6 at scheme 1', () => {
  const payment = (): SignedTx => sign(buildInstantPayment(CHAIN, { from: P[0].address, to: ED[0].address, amount: '5', nonce: 0 }), P[0]);

  it('refuses a signature scheme byte other than the signer scheme, after the chain identifier', () => {
    for (const [signed, other] of [
      [payment(), 0],
      [sign(buildInstantPayment(CHAIN, { from: ED[0].address, to: P[0].address, amount: '5', nonce: 0 }), ED[0]), 1],
    ] as const) {
      const bytes = encodeSignedTx(signed);
      bytes[bytes.length - 65] = other;
      expect(reason(() => decodeSignedTx(bytes, RULES))).toBe('signature_invalid');
      expect(reason(() => decodeSignedTx(bytes, { ...RULES, chainId: 'ee'.repeat(32) }))).toBe('wrong_chain');
    }
  });

  it('takes a signer that is no point past decode and fails it at the signature', () => {
    const bytes = encodeSignedTx(payment());
    bytes.set(hexToBytes(OFF_CURVE), 35);
    const decoded = decodeSignedTx(bytes, RULES);
    expect(decoded.tx.signer).toBe(OFF_CURVE);
    expect(verifySignedTx(decoded)).toBe(false);
  });

  it('refuses a receiver, payee or subject that is no point at decode, and not a scheme 0 one', () => {
    const bodies: Array<Transaction['body']> = [
      { type: 'InstantPayment', to: OFF_CURVE, amount: 1n, reference: '00'.repeat(32) },
      { type: 'Refund', paymentId: '5a'.repeat(32), to: OFF_CURVE, amount: 1n, reference: '00'.repeat(32) },
      { type: 'ProtectedPayment', to: OFF_CURVE, amount: 1n, windowBlocks: 1n, reference: '00'.repeat(32) },
      { type: 'MandateCreate', payee: OFF_CURVE, capPerPeriod: 1n, periodBlocks: 1n, termBlocks: 1n, reference: '00'.repeat(32) },
      { type: 'IdentityAttest', subject: OFF_CURVE, commitment: '5a'.repeat(32), expiresAt: 1n },
    ];
    for (const body of bodies) {
      const signed = sign({ chainId: CHAIN, signer: ED[0].address, nonce: 0n, body }, ED[0]);
      expect(reason(() => decodeSignedTx(encodeSignedTx(signed), RULES)), body.type).toBe('bad_tx_encoding');
    }
    const anyBytes = sign({ chainId: CHAIN, signer: ED[0].address, nonce: 0n, body: { type: 'InstantPayment', to: `00${'ff'.repeat(32)}`, amount: 1n, reference: '00'.repeat(32) } }, ED[0]);
    expect(reason(() => decodeSignedTx(encodeSignedTx(anyBytes), RULES))).toBeUndefined();
  });
});

describe('lengths with accounts of scheme 1', () => {
  it('adds one byte for each account at scheme 1, and refuses a count the kind has no fields for', () => {
    const kinds: Array<[TxKindName, number]> = [
      ['InstantPayment', 2], ['Refund', 2], ['ProtectedPayment', 2], ['MandateCreate', 2], ['IdentityAttest', 2],
      ['ReversalRequest', 1], ['ReversalAccept', 1], ['ReversalRefuse', 1], ['DisputeResolve', 1], ['MandateCollect', 1], ['MandateCancel', 1], ['NameRegister', 1],
    ];
    for (const [kind, accounts] of kinds) {
      expect(signedTxLength(kind, accounts), kind).toBe(signedTxLength(kind) + accounts);
      for (const count of [-1, accounts + 1, 0.5]) {
        expect(() => signedTxLength(kind, count), `${kind} ${count}`).toThrowError(/scheme1Accounts/);
      }
    }
  });
});

describe('a block payload of mixed schemes', () => {
  const txs = PAYMENTS.map(([, from, to]) => sign(buildInstantPayment(CHAIN, { from: from.address, to: to.address, amount: '5', nonce: 0 }), from));
  const payload = { height: 1n, parentHash: '11'.repeat(32), transactions: txs, postRoot: '22'.repeat(32) };
  const rules = { chainId: CHAIN, enabledKinds: [0x01], enabledSchemes: [0, 1] };

  it('frames each transaction by its kind and the schemes of its accounts', () => {
    const bytes = encodeBlockPayload(payload);
    expect(bytes.length).toBe(2 + 8 + 32 + 8 + 222 + 223 + 223 + 224 + 32);
    expect(decodeBlockPayload(bytes, rules)).toEqual(payload);
  });

  it('is refused at its first scheme 1 account where the rules leave scheme 1 out', () => {
    expect(reason(() => decodeBlockPayload(encodeBlockPayload(payload), { chainId: CHAIN, enabledKinds: [0x01] }))).toBe('bad_tx_encoding');
  });
});

describe('receiving addresses of scheme 1', () => {
  it('accepts a point of P-256, and returns it as lowercase hex', () => {
    expect(checkReceivingAddress(`0x${P[0].address.toUpperCase()}`, 'to')).toBe(P[0].address);
  });

  it('refuses a key that is no point, by a reason of its own', () => {
    expect(reason(() => checkReceivingAddress(OFF_CURVE, 'to'))).toBe('not_a_p256_point');
    expect(() => checkReceivingAddress(OFF_CURVE, 'to')).toThrowError(/not a P-256 point/);
    for (const build of [
      () => buildInstantPayment(CHAIN, { from: ED[0].address, to: OFF_CURVE, amount: '1', nonce: 0 }),
      () => buildRefund(CHAIN, { from: ED[0].address, to: OFF_CURVE, amount: '1', nonce: 0, paymentId: '5a'.repeat(32) }),
      () => buildProtectedPayment(CHAIN, { from: ED[0].address, to: OFF_CURVE, amount: '1', nonce: 0, windowBlocks: 1 }),
      () => buildMandateCreate(CHAIN, { from: ED[0].address, payee: OFF_CURVE, capPerPeriod: '1', periodBlocks: 1, termBlocks: 1, nonce: 0 }),
    ]) {
      expect(reason(build)).toBe('not_a_p256_point');
    }
  });
});

describe('the client with a scheme 1 account', () => {
  function client(signature: (digest: Uint8Array) => Uint8Array, signer = P[0].address) {
    const { fetch, calls } = fakeFetch((request) => {
      if (request.url.includes('/v1/accounts/')) {
        return httpResponse(200, { account: P[0].address, balance: 1, nonce: 0, exists: true });
      }
      const method = rpcMethod(request);
      const result =
        method === 'enclave.handshake.challenge'
          ? { challenge: 'ch' }
          : method === 'enclave.handshake.complete'
            ? { token: 't', scopes: ['sign'], ttlSeconds: 3600 }
            : { signer, signature: bytesToHex(signature(domainHash('cerebral:tx:v2', hexToBytes((request.body as { params: { bytes: string } }).params.bytes)))) };
      return httpResponse(200, { jsonrpc: '2.0', id: 1, result });
    });
    const attestation = { getAttestation: async () => ({ platform: 'ios' as const, payload: 'a' }) };
    return { calls, cerebral: new CerebralClient({ fetch, chainId: CHAIN, attestation }) };
  }

  it('reads it by its encoded address', async () => {
    const { cerebral, calls } = client(P[0].sign);
    expect((await cerebral.getAccount(P[0].address)).address).toBe(P[0].address);
    expect(calls[0]?.url).toMatch(new RegExp(`/v1/accounts/${P[0].address}$`));
  });

  it('signs a transfer from it, to either scheme', async () => {
    for (const to of [ED[0].address, P[1].address]) {
      const signed = await client(P[0].sign).cerebral.signTransfer({ from: P[0].address, to, amount: '1', nonce: 0 });
      expect(verifySignedTx(decodeSignedTx(hexToBytes(signed.raw), RULES))).toBe(true);
      expect(signed.txId).toBe(transactionId(decodeTransaction(hexToBytes(signed.raw.slice(0, -130)))));
    }
  });

  it.each([
    ['of another key', P[1].sign],
    ['of the other scheme', ED[0].sign],
    ['with the high s twin', (digest: Uint8Array) => highTwin(P[0].sign(digest))],
  ])('refuses a signature of the enclave %s', async (_, signature) => {
    const { cerebral } = client(signature);
    await expect(cerebral.signTransfer({ from: P[0].address, to: ED[0].address, amount: '1', nonce: 0 })).rejects.toMatchObject({
      code: CerebralErrorCode.SignatureInvalid,
    });
  });

  it('asks for no signature over a payment or a debit order to bytes that are no point', async () => {
    const reference = '00'.repeat(32);
    const bodies = [
      { type: 'InstantPayment', to: OFF_CURVE, amount: 1n, reference },
      { type: 'MandateCreate', payee: OFF_CURVE, capPerPeriod: 1n, periodBlocks: 1n, termBlocks: 1n, reference },
    ] as const;
    for (const body of bodies) {
      const { cerebral, calls } = client(P[0].sign);
      const bytes = bytesToHex(encodeTransaction({ chainId: CHAIN, signer: P[0].address, nonce: 0n, body }));
      await expect(cerebral.sign({ domain: DomainTag.Transaction, bytes })).rejects.toMatchObject({
        details: { reason: 'not_a_p256_point' },
      });
      expect(calls).toHaveLength(0);
    }
  });
});

/** The signature with `n - s` in place of `s`, which verifies under plain ECDSA. */
function highTwin(signature: Uint8Array): Uint8Array {
  const s = bytesToNumberBE(signature.subarray(32));
  return Uint8Array.from([...signature.subarray(0, 32), ...numberToBytesBE(p256.CURVE.n - s, 32)]);
}

describe('cs2_the bound of s', () => {
  it('takes half of n - 1 and refuses the next value', () => {
    const { n } = p256.CURVE;
    const digest = new Uint8Array(32).fill(7);
    const e = bytesToNumberBE(sha256(digest));
    const mod = (x: bigint) => ((x % n) + n) % n;
    const inverse = (x: bigint) => p256.Point.Fn.inv(mod(x));
    const k = 12345n;
    const r = mod(p256.Point.BASE.multiply(k).x);
    // The key under which nonce k gives exactly this s.
    const verdict = (s: bigint) => {
      const d = mod(mod(s * k - e) * inverse(r));
      const signature = Uint8Array.from([...numberToBytesBE(r, 32), ...numberToBytesBE(s, 32)]);
      const key = p256.Point.BASE.multiply(d).toBytes(true);
      expect(p256.verify(signature, sha256(digest), key, { format: 'compact', lowS: false })).toBe(true);
      return verifyP256Strict(signature, digest, key);
    };
    const half = (n - 1n) / 2n;
    expect([verdict(half), verdict(half + 1n)]).toEqual([true, false]);
  });
});
