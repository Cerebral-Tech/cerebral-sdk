import { describe, expect, it } from 'vitest';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { RpcTransport } from './rpc.js';
import { fakeFetch, httpResponse, rpcMethod, type FetchHandler } from './test-helpers.js';
import type { FetchLike } from './types.js';

const ADDR = 'aa'.repeat(32);

function transport(handler: FetchHandler, timeoutMs = 10_000): RpcTransport {
  const { fetch } = fakeFetch(handler);
  return new RpcTransport({ baseUrl: 'https://127.0.0.1:8443', requestTimeoutMs: timeoutMs, fetch });
}

describe('RpcTransport.getChainStatus', () => {
  it('maps the node snake_case fields to camelCase', async () => {
    const rpc = transport(() =>
      httpResponse(200, { height: 7, head_hash: 'ab', root_hash: 'cd', mempool_size: 3 }),
    );
    const status = await rpc.getChainStatus();
    expect(status).toEqual({ height: 7, headHash: 'ab', rootHash: 'cd', mempoolSize: 3 });
  });

  it('throws an EnclaveError on a non-2xx status', async () => {
    const rpc = transport(() => httpResponse(500, 'upstream boom'));
    await expect(rpc.getChainStatus()).rejects.toMatchObject({ code: CerebralErrorCode.EnclaveError });
  });
});

describe('RpcTransport.getAccount', () => {
  it('parses a known account with balance as a string', async () => {
    const rpc = transport(() =>
      httpResponse(200, { account: ADDR, balance: 1000, nonce: 4, exists: true }),
    );
    const account = await rpc.getAccount(ADDR);
    expect(account).toEqual({ address: ADDR, balance: '1000', nonce: 4, exists: true });
  });

  it('reads a balance that is a decimal string, as a node writes it now', async () => {
    const read = (balance: unknown) => transport(() => httpResponse(200, { account: ADDR, balance, nonce: 0, exists: true })).getAccount(ADDR);
    expect((await read('340282366920938463463374607431768211455')).balance).toBe('340282366920938463463374607431768211455');
    for (const wrong of ['', '-5', '1e9', '0x5', null, true]) {
      await expect(read(wrong)).rejects.toThrow("'balance'");
    }
  });

  it('preserves a u128 balance beyond the JS safe-integer range', async () => {
    const big = '340282366920938463463374607431768211455';
    // Hand-build the compact JSON so the balance is a raw integer literal.
    const rpc = transport(() =>
      httpResponse(200, `{"account":"${ADDR}","balance":${big},"nonce":0,"exists":true}`),
    );
    const account = await rpc.getAccount(ADDR);
    expect(account.balance).toBe(big);
  });

  it('reports an unknown account as exists false', async () => {
    const rpc = transport(() => httpResponse(200, { account: ADDR, balance: 0, nonce: 0, exists: false }));
    const account = await rpc.getAccount(ADDR);
    expect(account.exists).toBe(false);
    expect(account.balance).toBe('0');
  });
});

describe('RpcTransport.submitRawTx', () => {
  it('returns accepted with the mempool size on 202', async () => {
    const rpc = transport(() => httpResponse(202, { mempool_size: 1 }));
    const receipt = await rpc.submitRawTx('00');
    expect(receipt).toEqual({ accepted: true, mempoolSize: 1 });
  });

  it('returns a rejected receipt for a business-rule reason', async () => {
    const rpc = transport(() =>
      httpResponse(400, { reason: 'nonce_too_low', detail: 'mempool rejected transfer' }),
    );
    const receipt = await rpc.submitRawTx('00');
    expect(receipt.accepted).toBe(false);
    expect(receipt.reason).toBe('nonce_too_low');
  });

  it('throws InvalidArgument for a malformed-transaction reason', async () => {
    const rpc = transport(() => httpResponse(400, { reason: 'bad_tx_encoding', detail: 'transaction refused: bad_tx_encoding' }));
    await expect(rpc.submitRawTx('00')).rejects.toMatchObject({
      code: CerebralErrorCode.InvalidArgument,
    });
  });
});

describe('RpcTransport.call', () => {
  it('sends a JSON-RPC envelope and returns the result', async () => {
    const rpc = transport((request) => {
      expect(request.method).toBe('POST');
      expect(rpcMethod(request)).toBe('get_node_info');
      return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { height: 0 } });
    });
    const result = await rpc.call<{ height: number }>('get_node_info', {});
    expect(result.height).toBe(0);
  });

  it('attaches a capability token as a bearer credential', async () => {
    const rpc = transport((request) => {
      expect(request.headers?.authorization).toBe('Cerebral tok-123');
      return httpResponse(200, { jsonrpc: '2.0', id: 1, result: { ok: true } });
    });
    await rpc.call('enclave.sign', {}, { token: 'tok-123' });
  });

  it('maps a JSON-RPC application error with a reason', async () => {
    const rpc = transport(() =>
      httpResponse(200, {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32000, message: 'mempool rejected', data: { reason: 'signature_invalid' } },
      }),
    );
    await expect(rpc.call('submit_tx', [])).rejects.toMatchObject({
      code: CerebralErrorCode.EnclaveError,
    });
  });

  it('maps method-not-found to a version-mismatch EnclaveError', async () => {
    const rpc = transport(() =>
      httpResponse(200, { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }),
    );
    await expect(rpc.call('enclave.sign', {})).rejects.toMatchObject({
      code: CerebralErrorCode.EnclaveError,
    });
  });
});

describe('RpcTransport transport faults', () => {
  it('maps a network failure to EnclaveUnreachable', async () => {
    const rpc = transport(() => {
      throw new Error('ECONNREFUSED');
    });
    await expect(rpc.getChainStatus()).rejects.toMatchObject({
      code: CerebralErrorCode.EnclaveUnreachable,
    });
  });

  it('maps an aborted request to a Timeout error', async () => {
    // Honour the abort signal directly so the timeout fires promptly.
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by timeout')));
      });
    const rpc = new RpcTransport({ baseUrl: 'https://127.0.0.1:8443', requestTimeoutMs: 5, fetch });
    await expect(rpc.getChainStatus()).rejects.toMatchObject({ code: CerebralErrorCode.Timeout });
  });
});

describe('CerebralError export surface', () => {
  it('exposes the error class for instanceof checks', () => {
    expect(new CerebralError(CerebralErrorCode.Timeout, 'x')).toBeInstanceOf(CerebralError);
  });
});
