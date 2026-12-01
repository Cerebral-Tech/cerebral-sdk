import { ed25519ph } from '@noble/curves/ed25519';
import { describe, expect, it } from 'vitest';
import { CerebralClient } from './client.js';
import { CerebralErrorCode } from './errors.js';
import { bytesToHex, hexToBytes } from './codec.js';
import { domainHash } from './hash.js';
import {
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  fakeFetch,
  httpResponse,
  rpcMethod,
  type FetchHandler,
  type RecordedRequest,
} from './test-helpers.js';
import { decodeSignedTx } from './tx.js';
import type { AppAttestation, AttestationProvider, CerebralClientOptions } from './types.js';

// The signer, recipient and chain of the node golden vector `tx_instant_payment`
// (vectors/node/transactions.json), so a transfer built by the client can be
// compared with the node's bytes.
const SEED = hexToBytes('21'.repeat(32));
const FROM = bytesToHex(ed25519PublicKey(SEED));
const TO = 'a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0';
const CHAIN_ID = 'd2ba91eb136386826bd87d67b8acda46ae051bd7970e007f367cc90dcd70c351';
const VECTOR_REFERENCE = 'a332d294dcd745320568f8c1d97d1db278ef83785698170aa5fe54bba34f999f';
const VECTOR_BYTES =
  '0200d2ba91eb136386826bd87d67b8acda46ae051bd7970e007f367cc90dcd70c3510100884b8857f4eaa1613c61504db34d4beaf346517a0e31de3cddd4d9b4201d9d0b000000000000000000a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0e2040000000000000000000000000000a332d294dcd745320568f8c1d97d1db278ef83785698170aa5fe54bba34f999f005a9fe0187d67b6b963dcf6b0e372604d0efc12d44e1ab9f5a0d806fb23f816e49642065adafef574f7904bc61e357b8a6f62dc2037cdf0114d51d50ca43fd909';
const VECTOR_TX_ID = 'd6dd1ebaec37dccdef55feb656e6cd3bc5011c61431853ecaec9a4da8fa9247f';

/** What the fake enclave was asked to sign. */
interface SignRequest {
  domain: string;
  bytes: string;
}

/**
 * How the fake enclave signs. `contract` follows SignPayload; the others are
 * the ways an enclave can break it.
 */
type SigningMode = 'contract' | 'tag-and-bytes' | 'tag-zero-bytes' | 'ed25519ph' | 'other-key';

const OTHER_SEED = hexToBytes('42'.repeat(32));

function enclaveSignature(mode: SigningMode, domain: string, bytes: Uint8Array): Uint8Array {
  const tag = new TextEncoder().encode(domain);
  switch (mode) {
    case 'contract':
      return ed25519Sign(SEED, domainHash(domain, bytes));
    case 'tag-and-bytes':
      return ed25519Sign(SEED, new Uint8Array([...tag, ...bytes]));
    case 'tag-zero-bytes':
      return ed25519Sign(SEED, new Uint8Array([...tag, 0, ...bytes]));
    case 'ed25519ph':
      return ed25519ph.sign(domainHash(domain, bytes), SEED);
    case 'other-key':
      return ed25519Sign(OTHER_SEED, domainHash(domain, bytes));
  }
}

/** A provider that returns a fixed platform attestation. */
class StubAttestation implements AttestationProvider {
  async getAttestation(challenge: string): Promise<AppAttestation> {
    return { platform: 'ios', payload: `att:${challenge}` };
  }
}

/**
 * A fake enclave that answers reads, the handshake, signing, and submission.
 * `signerOverride` lets a test force a signer mismatch; `signFailFirst` forces a
 * single expired-capability response to exercise the re-handshake path.
 */
function enclave(
  options: {
    signer?: string;
    signFailFirst?: boolean;
    signed?: SignRequest[];
    mode?: SigningMode;
    status?: Record<string, unknown>;
  } = {},
): FetchHandler {
  let signAttempts = 0;
  return (request: RecordedRequest) => {
    if (request.url.endsWith('/v1/chain/status')) {
      return httpResponse(
        200,
        options.status ?? { height: 12, head_hash: 'aa', root_hash: 'bb', mempool_size: 0 },
      );
    }
    if (request.url.includes('/v1/accounts/')) {
      return httpResponse(200, { account: FROM, balance: 5000, nonce: 3, exists: true });
    }
    if (request.url.endsWith('/v1/submit_tx')) {
      const tx = (request.body as { tx: string }).tx;
      // The submitted transaction must decode as the node decodes it, for this chain.
      expect(decodeSignedTx(hexToBytes(tx), { chainId: CHAIN_ID, enabledKinds: [0x01] }).tx.body.type).toBe(
        'InstantPayment',
      );
      return httpResponse(202, { mempool_size: 1 });
    }
    if (request.url.endsWith('/rpc')) {
      const method = rpcMethod(request);
      if (method === 'enclave.handshake.challenge') {
        return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { challenge: 'ch' } });
      }
      if (method === 'enclave.handshake.complete') {
        return httpResponse(200, {
          jsonrpc: '2.0',
          id: 2,
          result: { token: `tok-${Date.now()}`, scopes: ['sign'], ttlSeconds: 3600 },
        });
      }
      if (method === 'enclave.sign') {
        signAttempts += 1;
        if (options.signFailFirst && signAttempts === 1) {
          return httpResponse(200, {
            jsonrpc: '2.0',
            id: 3,
            error: { code: -32000, message: 'token expired', data: { reason: 'token_expired' } },
          });
        }
        // By default, sign as the contract says: Ed25519 over SHA-256(domain || 0x00 || bytes).
        const params = (request.body as { params: SignRequest }).params;
        options.signed?.push(params);
        const signature = enclaveSignature(options.mode ?? 'contract', params.domain, hexToBytes(params.bytes));
        return httpResponse(200, {
          jsonrpc: '2.0',
          id: 3,
          result: { signer: options.signer ?? FROM, signature: bytesToHex(signature) },
        });
      }
    }
    throw new Error(`unexpected request ${request.method} ${request.url}`);
  };
}

function client(handler: FetchHandler, extra: Partial<CerebralClientOptions> = {}): CerebralClient {
  const { fetch } = fakeFetch(handler);
  return new CerebralClient({ fetch, attestation: new StubAttestation(), chainId: CHAIN_ID, ...extra });
}

describe('CerebralClient construction', () => {
  it('applies loopback defaults', () => {
    const cerebral = new CerebralClient();
    expect(cerebral.rpcBaseUrl).toBe('https://127.0.0.1:8443');
    expect(cerebral.eventsUrl).toBe('wss://127.0.0.1:8443/events');
  });

  it('derives the events URL from a custom base URL', () => {
    const cerebral = new CerebralClient({ baseUrl: 'https://127.0.0.1:9000' });
    expect(cerebral.eventsUrl).toBe('wss://127.0.0.1:9000/events');
  });

  it('derives a ws events URL from an http base URL', () => {
    const cerebral = new CerebralClient({ baseUrl: 'http://localhost:8080' });
    expect(cerebral.eventsUrl).toBe('ws://localhost:8080/events');
  });

  it('normalises the chain identifier and refuses one that is not 32 bytes', () => {
    expect(new CerebralClient({ chainId: '0x' + CHAIN_ID.toUpperCase() }).chainId).toBe(CHAIN_ID);
    expect(new CerebralClient().chainId).toBeUndefined();
    expect(() => new CerebralClient({ chainId: 'ab'.repeat(31) })).toThrowError(/chainId/);
  });

  it('refuses an all-zero chain identifier as a placeholder', () => {
    expect(() => new CerebralClient({ chainId: '00'.repeat(32) })).toThrowError(
      expect.objectContaining({ code: CerebralErrorCode.InvalidArgument, message: expect.stringMatching(/all zero/) }),
    );
    expect(() => new CerebralClient({ chainId: '0x' + '00'.repeat(32) })).toThrowError(/all zero/);
  });
});

describe('CerebralClient reads', () => {
  it('reads chain status without needing an attestation', async () => {
    const { fetch } = fakeFetch(enclave());
    const cerebral = new CerebralClient({ fetch });
    const status = await cerebral.getChainStatus();
    expect(status.height).toBe(12);
  });

  it('reads an account view and a balance', async () => {
    const cerebral = client(enclave());
    const account = await cerebral.getAccount(FROM);
    expect(account).toEqual({ address: FROM, balance: '5000', nonce: 3, exists: true });
    expect(await cerebral.getBalance(FROM)).toBe('5000');
  });

  it('rejects a malformed address before any request', async () => {
    const cerebral = client(enclave());
    await expect(cerebral.getAccount('xyz')).rejects.toMatchObject({
      code: CerebralErrorCode.InvalidArgument,
    });
  });
});

const STATUS = { protocol_version: 1, height: 12, head_hash: 'aa', root_hash: 'bb', mempool_size: 0 };

describe('CerebralClient chain identifier from the node', () => {
  it('reads chain_id from /v1/chain/status', async () => {
    const { fetch, calls } = fakeFetch(enclave({ status: { ...STATUS, chain_id: CHAIN_ID } }));
    const cerebral = new CerebralClient({ fetch });
    expect(await cerebral.getChainId()).toBe(CHAIN_ID);
    expect((await cerebral.getChainStatus()).chainId).toBe(CHAIN_ID);
    expect(calls[0]?.url).toBe('https://127.0.0.1:8443/v1/chain/status');
  });

  it('fails with an actionable error when the node does not report chain_id', async () => {
    const { fetch } = fakeFetch(enclave({ status: STATUS }));
    await expect(new CerebralClient({ fetch }).getChainId()).rejects.toMatchObject({
      code: CerebralErrorCode.EnclaveError,
      message: expect.stringMatching(/does not report chain_id/),
    });
  });

  it.each([
    ['upper case', CHAIN_ID.toUpperCase()],
    ['0x prefix', '0x' + CHAIN_ID],
    ['63 characters', CHAIN_ID.slice(1)],
    ['all zero', '00'.repeat(32)],
    ['not hex', 'zz'.repeat(32)],
  ])('refuses a reported chain_id with %s', async (_, chainId) => {
    const { fetch } = fakeFetch(enclave({ status: { ...STATUS, chain_id: chainId } }));
    await expect(new CerebralClient({ fetch }).getChainId()).rejects.toMatchObject({
      code: CerebralErrorCode.EnclaveError,
    });
  });

  it('builds a client for the reported chain with fromNode, and signs for it', async () => {
    const { fetch } = fakeFetch(enclave({ status: { ...STATUS, chain_id: CHAIN_ID } }));
    const cerebral = await CerebralClient.fromNode({ fetch, attestation: new StubAttestation() });
    expect(cerebral.chainId).toBe(CHAIN_ID);
    const tx = await cerebral.signTransfer({ from: FROM, to: TO, amount: '1250', nonce: 0, reference: VECTOR_REFERENCE });
    expect(tx.raw).toBe(VECTOR_BYTES);
  });

  it('refuses fromNode when the node runs another chain than the configured one', async () => {
    const { fetch } = fakeFetch(enclave({ status: { ...STATUS, chain_id: CHAIN_ID } }));
    await expect(CerebralClient.fromNode({ fetch, chainId: 'ee'.repeat(32) })).rejects.toMatchObject({
      code: CerebralErrorCode.InvalidArgument,
      message: expect.stringMatching(/runs chain/),
    });
    const same = await CerebralClient.fromNode({ fetch, chainId: '0x' + CHAIN_ID });
    expect(same.chainId).toBe(CHAIN_ID);
  });
});

describe('CerebralClient enclave signing contract', () => {
  it.each([
    ['signs tag || bytes without hashing', 'tag-and-bytes'],
    ['signs tag || 0x00 || bytes without hashing', 'tag-zero-bytes'],
    ['signs the digest with Ed25519ph', 'ed25519ph'],
    ['signs with another key while naming the sender', 'other-key'],
  ] as const)('refuses an enclave that %s, before submit', async (_, mode) => {
    const { fetch, calls } = fakeFetch(enclave({ mode }));
    const cerebral = new CerebralClient({ fetch, attestation: new StubAttestation(), chainId: CHAIN_ID });
    await expect(cerebral.transfer({ from: FROM, to: TO, amount: '250', nonce: 3 })).rejects.toMatchObject({
      code: CerebralErrorCode.SignatureInvalid,
      details: { reason: 'enclave_signature_invalid' },
    });
    expect(calls.some((c) => c.url.endsWith('/v1/submit_tx'))).toBe(false);
  });

  it('accepts an enclave that follows the contract and submits once', async () => {
    const { fetch, calls } = fakeFetch(enclave({ mode: 'contract' }));
    const cerebral = new CerebralClient({ fetch, attestation: new StubAttestation(), chainId: CHAIN_ID });
    expect(await cerebral.transfer({ from: FROM, to: TO, amount: '250', nonce: 3 })).toEqual({
      accepted: true,
      mempoolSize: 1,
    });
    expect(calls.filter((c) => c.url.endsWith('/v1/submit_tx'))).toHaveLength(1);
  });

  it('throws a typed error when the node refuses the signature', async () => {
    const handler: FetchHandler = (request) => {
      if (request.url.endsWith('/v1/submit_tx')) {
        return httpResponse(400, { reason: 'signature_invalid', detail: 'transaction refused: signature_invalid' });
      }
      return enclave()(request);
    };
    await expect(
      client(handler).transfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toMatchObject({ code: CerebralErrorCode.SignatureInvalid, details: { reason: 'signature_invalid' } });
  });
});

describe('CerebralClient signing and submission', () => {
  it('signs a transfer via the enclave and assembles a submittable transaction', async () => {
    const signed: SignRequest[] = [];
    const cerebral = client(enclave({ signed }));
    const tx = await cerebral.signTransfer({ from: FROM, to: TO, amount: '250', nonce: 3 });
    expect(tx.signer).toBe(FROM);
    expect(tx.chainId).toBe(CHAIN_ID);
    expect(tx.nonce).toBe(3n);
    expect(tx.reference).toBe('00'.repeat(32));
    expect(hexToBytes(tx.raw)).toHaveLength(222);
    // The enclave is asked to sign the transaction bytes under cerebral:tx:v2.
    expect(signed).toHaveLength(1);
    expect(signed[0]?.domain).toBe('cerebral:tx:v2');
    expect(tx.raw.startsWith(signed[0]?.bytes ?? 'missing')).toBe(true);
    expect(hexToBytes(signed[0]?.bytes ?? '')).toHaveLength(157);
    // The signature verifies over the transaction id, as the node checks it (rule G6).
    expect(ed25519Verify(hexToBytes(FROM), hexToBytes(tx.txId), hexToBytes(tx.signature))).toBe(true);
    // The signed transaction exposes only public fields, never key material.
    expect(Object.keys(tx).sort()).toEqual(
      ['amount', 'chainId', 'from', 'nonce', 'raw', 'reference', 'signature', 'signer', 'to', 'txId'].sort(),
    );
  });

  it('builds the node golden vector byte for byte from the same fields', async () => {
    const cerebral = client(enclave());
    const tx = await cerebral.signTransfer({
      from: FROM,
      to: TO,
      amount: '1250',
      nonce: 0,
      reference: VECTOR_REFERENCE,
    });
    expect(tx.raw).toBe(VECTOR_BYTES);
    expect(tx.txId).toBe(VECTOR_TX_ID);
  });

  it('binds the configured chain: the same transfer on another chain has another id and signature', async () => {
    const intent = { from: FROM, to: TO, amount: '1250', nonce: 0, reference: VECTOR_REFERENCE };
    const here = await client(enclave()).signTransfer(intent);
    const there = await client(enclave(), { chainId: 'ee'.repeat(32) }).signTransfer(intent);
    expect(there.txId).not.toBe(here.txId);
    expect(ed25519Verify(hexToBytes(FROM), hexToBytes(there.txId), hexToBytes(here.signature))).toBe(false);
  });

  it.each([
    ['the all-zero placeholder', '00'.repeat(32), 'small_order'],
    ['the identity', '01' + '00'.repeat(31), 'small_order'],
    ['a non-canonical encoding', 'ee' + 'ff'.repeat(30) + '7f', 'non_canonical'],
  ])('refuses a transfer to %s before any request', async (_, to, reason) => {
    const { fetch, calls } = fakeFetch(enclave());
    const cerebral = new CerebralClient({ fetch, chainId: CHAIN_ID, attestation: new StubAttestation() });
    await expect(cerebral.signTransfer({ from: FROM, to, amount: '250', nonce: 3 })).rejects.toMatchObject({
      code: CerebralErrorCode.InvalidArgument,
      details: { reason },
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses to sign without a chain identifier, before any request', async () => {
    const { fetch, calls } = fakeFetch(enclave());
    const cerebral = new CerebralClient({ fetch, attestation: new StubAttestation() });
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toThrowError(/Set chainId/);
    expect(calls).toHaveLength(0);
  });

  it('accepts a bigint nonce up to the u64 maximum and refuses unsafe numbers', async () => {
    const cerebral = client(enclave());
    const max = (1n << 64n) - 1n;
    const tx = await cerebral.signTransfer({ from: FROM, to: TO, amount: '1', nonce: max });
    expect(decodeSignedTx(hexToBytes(tx.raw)).tx.nonce).toBe(max);
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '1', nonce: 2 ** 53 }),
    ).rejects.toThrowError(/safe integer/);
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '1', nonce: max + 1n }),
    ).rejects.toThrowError(/nonce/);
  });

  it('refuses an amount above u128 and a reference that is not 32 bytes', async () => {
    const cerebral = client(enclave());
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: (1n << 128n).toString(), nonce: 0 }),
    ).rejects.toThrowError(/maximum/);
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '1', nonce: 0, reference: '00'.repeat(31) }),
    ).rejects.toThrowError(/reference/);
  });

  it('completes a sign-and-submit transfer end to end', async () => {
    const cerebral = client(enclave());
    const receipt = await cerebral.transfer({ from: FROM, to: TO, amount: '250', nonce: 3 });
    expect(receipt).toEqual({ accepted: true, mempoolSize: 1 });
  });

  it('re-runs the handshake and retries when the capability token expired', async () => {
    const cerebral = client(enclave({ signFailFirst: true }));
    const receipt = await cerebral.transfer({ from: FROM, to: TO, amount: '250', nonce: 3 });
    expect(receipt.accepted).toBe(true);
  });

  it('fails when the enclave signs with a different account', async () => {
    const cerebral = client(enclave({ signer: 'ff'.repeat(32) }));
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toMatchObject({ code: CerebralErrorCode.InvalidArgument });
  });

  it('rejects a self-transfer', async () => {
    const cerebral = client(enclave());
    await expect(
      cerebral.signTransfer({ from: FROM, to: FROM, amount: '250', nonce: 3 }),
    ).rejects.toThrowError(/different from and to/);
  });

  it('rejects a zero amount', async () => {
    const cerebral = client(enclave());
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '0', nonce: 3 }),
    ).rejects.toThrowError(/greater than 0/);
  });

  it('surfaces a business-rule submission rejection as a receipt', async () => {
    const handler: FetchHandler = (request) => {
      if (request.url.endsWith('/v1/submit_tx')) {
        return httpResponse(400, { reason: 'nonce_too_low', detail: 'expected 4 got 3' });
      }
      return enclave()(request);
    };
    const cerebral = client(handler);
    const receipt = await cerebral.transfer({ from: FROM, to: TO, amount: '250', nonce: 3 });
    expect(receipt).toMatchObject({ accepted: false, reason: 'nonce_too_low' });
  });

  it('throws an actionable error when the node refuses the chain identifier', async () => {
    const handler: FetchHandler = (request) => {
      if (request.url.endsWith('/v1/submit_tx')) {
        return httpResponse(400, { reason: 'wrong_chain', detail: 'transaction refused: wrong_chain' });
      }
      return enclave()(request);
    };
    await expect(
      client(handler).transfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toMatchObject({ code: CerebralErrorCode.InvalidArgument, details: { reason: 'wrong_chain' } });
  });

  it('throws on an encoding refusal rather than returning a receipt', async () => {
    const handler: FetchHandler = (request) => {
      if (request.url.endsWith('/v1/submit_tx')) {
        return httpResponse(400, { reason: 'bad_tx_encoding', detail: 'transaction refused: bad_tx_encoding' });
      }
      return enclave()(request);
    };
    await expect(
      client(handler).transfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toMatchObject({ code: CerebralErrorCode.InvalidArgument, details: { reason: 'bad_tx_encoding' } });
  });
});

describe('CerebralClient without an attestation provider', () => {
  it('fails signing with an actionable platform-unsupported error', async () => {
    const { fetch } = fakeFetch(enclave());
    const cerebral = new CerebralClient({ fetch, chainId: CHAIN_ID });
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toMatchObject({ code: CerebralErrorCode.PlatformUnsupported });
  });
});
