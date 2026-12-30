/**
 * Keys that play a device's enclave against a devnet, by Node's own Ed25519 and
 * ECDSA. They guard nothing outside a devnet.
 *
 * The scripts run this file as it is, so it imports nothing but Node's modules.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as nodeSign } from 'node:crypto';

/** An account of a test key. */
export interface TestKey {
  readonly address: string;
  /** The key's signature over the digest that names a transaction. */
  readonly signDigest: (digest: Buffer) => Buffer;
}

/** The scheme 0 account whose key is the 32 bytes of `seed`, or that number 32 times. */
export function ed25519Key(seed: number | Uint8Array): TestKey {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]);
  const key = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { address: `00${publicKey}`, signDigest: (digest) => nodeSign(null, digest, key) };
}

/** A new scheme 1 account. It signs as a phone's keystore does, with a random nonce, and gives the low `s` of the two. */
export function p256Key(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x = '', y = '' } = publicKey.export({ format: 'jwk' });
  const parity = (Buffer.from(y, 'base64url').at(-1) as number) % 2 === 0 ? '02' : '03';
  const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const signDigest = (digest: Buffer): Buffer => {
    const signature = nodeSign('sha256', digest, { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const s = BigInt(`0x${signature.toString('hex', 32)}`);
    const low = s > n / 2n ? n - s : s;
    return Buffer.concat([signature.subarray(0, 32), Buffer.from(low.toString(16).padStart(64, '0'), 'hex')]);
  };
  return { address: `01${parity}${Buffer.from(x, 'base64url').toString('hex')}`, signDigest };
}
