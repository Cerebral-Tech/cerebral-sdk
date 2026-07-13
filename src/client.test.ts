import { describe, expect, it } from 'vitest';
import { CerebralClient } from './client.js';
import { CerebralErrorCode } from './errors.js';
import { hexToBytes } from './codec.js';
import { fakeFetch, httpResponse, rpcMethod, type FetchHandler, type RecordedRequest } from './test-helpers.js';
import type { AppAttestation, AttestationProvider, CerebralClientOptions } from './types.js';

const FROM = 'aa'.repeat(32);
const TO = 'bb'.repeat(32);
const SIGNATURE = 'cd'.repeat(64);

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
function enclave(options: { signer?: string; signFailFirst?: boolean } = {}): FetchHandler {
  let signAttempts = 0;
  return (request: RecordedRequest) => {
    if (request.url.endsWith('/v1/chain/status')) {
      return httpResponse(200, { height: 12, head_hash: 'aa', root_hash: 'bb', mempool_size: 0 });
    }
    if (request.url.includes('/v1/accounts/')) {
      return httpResponse(200, { account: FROM, balance: 5000, nonce: 3, exists: true });
    }
    if (request.url.endsWith('/v1/submit_tx')) {
      const tx = (request.body as { tx: string }).tx;
      // The submitted transaction must be the 184-byte canonical encoding.
      expect(hexToBytes(tx)).toHaveLength(184);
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
        return httpResponse(200, {
          jsonrpc: '2.0',
          id: 3,
          result: { signer: options.signer ?? FROM, signature: SIGNATURE },
        });
      }
    }
    throw new Error(`unexpected request ${request.method} ${request.url}`);
  };
}

function client(handler: FetchHandler, extra: Partial<CerebralClientOptions> = {}): CerebralClient {
  const { fetch } = fakeFetch(handler);
  return new CerebralClient({ fetch, attestation: new StubAttestation(), ...extra });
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

describe('CerebralClient signing and submission', () => {
  it('signs a transfer via the enclave and assembles a submittable transaction', async () => {
    const cerebral = client(enclave());
    const signed = await cerebral.signTransfer({ from: FROM, to: TO, amount: '250', nonce: 3 });
    expect(signed.signer).toBe(FROM);
    expect(signed.signature).toBe(SIGNATURE);
    expect(hexToBytes(signed.raw)).toHaveLength(184);
    // The signed transaction exposes only public fields, never key material.
    expect(Object.keys(signed).sort()).toEqual(
      ['amount', 'from', 'nonce', 'raw', 'signature', 'signer', 'to'].sort(),
    );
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
});

describe('CerebralClient without an attestation provider', () => {
  it('fails signing with an actionable platform-unsupported error', async () => {
    const { fetch } = fakeFetch(enclave());
    const cerebral = new CerebralClient({ fetch });
    await expect(
      cerebral.signTransfer({ from: FROM, to: TO, amount: '250', nonce: 3 }),
    ).rejects.toMatchObject({ code: CerebralErrorCode.PlatformUnsupported });
  });
});
