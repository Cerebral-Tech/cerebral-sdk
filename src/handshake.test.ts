import { describe, expect, it, vi } from 'vitest';
import { CerebralErrorCode } from './errors.js';
import { HandshakeManager, UnconfiguredAttestationProvider } from './handshake.js';
import { RpcTransport } from './rpc.js';
import { fakeFetch, httpResponse, rpcMethod } from './test-helpers.js';
import type { AppAttestation, AttestationProvider } from './types.js';

/** An attestation provider that returns a fixed payload and counts its calls. */
class StubAttestation implements AttestationProvider {
  calls = 0;
  async getAttestation(challenge: string): Promise<AppAttestation> {
    this.calls += 1;
    return { platform: 'android', payload: `attested:${challenge}` };
  }
}

function rpcFor(handler: Parameters<typeof fakeFetch>[0]): RpcTransport {
  const { fetch } = fakeFetch(handler);
  return new RpcTransport({ baseUrl: 'https://127.0.0.1:8443', requestTimeoutMs: 10_000, fetch });
}

describe('UnconfiguredAttestationProvider', () => {
  it('fails with an actionable platform-unsupported error', async () => {
    const provider = new UnconfiguredAttestationProvider();
    await expect(provider.getAttestation('00')).rejects.toMatchObject({
      code: CerebralErrorCode.PlatformUnsupported,
    });
  });
});

describe('HandshakeManager', () => {
  it('runs challenge then complete and caches the token', async () => {
    const attestation = new StubAttestation();
    const rpc = rpcFor((request) => {
      const method = rpcMethod(request);
      if (method === 'enclave.handshake.challenge') {
        return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { challenge: 'c0ffee' } });
      }
      if (method === 'enclave.handshake.complete') {
        expect((request.body as { params: { payload: string } }).params.payload).toBe('attested:c0ffee');
        return httpResponse(200, {
          jsonrpc: '2.0',
          id: 2,
          result: { token: 'tok-1', scopes: ['sign'], ttlSeconds: 3600 },
        });
      }
      throw new Error(`unexpected method ${method}`);
    });
    const manager = new HandshakeManager(rpc, attestation);

    const now = 1_000_000;
    const token = await manager.ensureToken(now);
    expect(token.token).toBe('tok-1');
    expect(token.scopes).toEqual(['sign']);
    expect(token.expiresAt).toBe(now + 3_600_000);

    // A second call within the validity window reuses the cached token.
    const again = await manager.ensureToken(now + 1_000);
    expect(again).toBe(token);
    expect(attestation.calls).toBe(1);
  });

  it('re-handshakes once the token nears expiry', async () => {
    const attestation = new StubAttestation();
    let issued = 0;
    const rpc = rpcFor((request) => {
      const method = rpcMethod(request);
      if (method === 'enclave.handshake.challenge') {
        return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { challenge: 'ab' } });
      }
      issued += 1;
      return httpResponse(200, {
        jsonrpc: '2.0',
        id: 2,
        result: { token: `tok-${issued}`, scopes: [], ttlSeconds: 10 },
      });
    });
    const manager = new HandshakeManager(rpc, attestation);

    const first = await manager.ensureToken(0);
    expect(first.token).toBe('tok-1');
    // 9500ms later the 10s token is inside the refresh skew, forcing a new handshake.
    const second = await manager.ensureToken(9_500);
    expect(second.token).toBe('tok-2');
  });

  it('surfaces a rejected challenge as handshake_rejected', async () => {
    const rpc = rpcFor(() =>
      httpResponse(200, { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'no' } }),
    );
    const manager = new HandshakeManager(rpc, new StubAttestation());
    await expect(manager.ensureToken()).rejects.toMatchObject({
      code: CerebralErrorCode.HandshakeRejected,
    });
  });

  it('propagates the platform-unsupported error from the default provider', async () => {
    const rpc = rpcFor(() =>
      httpResponse(200, { jsonrpc: '2.0', id: 1, result: { challenge: 'ab' } }),
    );
    const manager = new HandshakeManager(rpc, new UnconfiguredAttestationProvider());
    await expect(manager.ensureToken()).rejects.toMatchObject({
      code: CerebralErrorCode.PlatformUnsupported,
    });
  });

  it('shares one in-flight handshake across concurrent callers', async () => {
    const attestation = new StubAttestation();
    const rpc = rpcFor((request) => {
      const method = rpcMethod(request);
      if (method === 'enclave.handshake.challenge') {
        return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { challenge: 'ab' } });
      }
      return httpResponse(200, {
        jsonrpc: '2.0',
        id: 2,
        result: { token: 'tok-1', scopes: [], ttlSeconds: 3600 },
      });
    });
    const manager = new HandshakeManager(rpc, attestation);
    const [a, b] = await Promise.all([manager.ensureToken(0), manager.ensureToken(0)]);
    expect(a).toBe(b);
    expect(attestation.calls).toBe(1);
  });

  it('invalidate() forces a fresh handshake', async () => {
    const spy = vi.fn();
    const attestation = new StubAttestation();
    const rpc = rpcFor((request) => {
      const method = rpcMethod(request);
      spy(method);
      if (method === 'enclave.handshake.challenge') {
        return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { challenge: 'ab' } });
      }
      return httpResponse(200, {
        jsonrpc: '2.0',
        id: 2,
        result: { token: 'tok', scopes: [], ttlSeconds: 3600 },
      });
    });
    const manager = new HandshakeManager(rpc, attestation);
    await manager.ensureToken(0);
    manager.invalidate();
    await manager.ensureToken(0);
    expect(attestation.calls).toBe(2);
  });
});
