import { describe, expect, it } from 'vitest';
import { CerebralError, CerebralErrorCode } from './errors.js';

describe('CerebralError', () => {
  it('carries code, message, cause, and details', () => {
    const cause = new Error('socket closed');
    const error = new CerebralError(CerebralErrorCode.EnclaveError, 'boom', {
      cause,
      details: { reason: 'nonce_too_low', httpStatus: 400 },
    });
    expect(error.code).toBe(CerebralErrorCode.EnclaveError);
    expect(error.message).toBe('boom');
    expect(error.cause).toBe(cause);
    expect(error.details?.reason).toBe('nonce_too_low');
    expect(error.name).toBe('CerebralError');
  });

  it('is an instanceof Error and CerebralError', () => {
    const error = new CerebralError(CerebralErrorCode.Timeout, 'slow');
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CerebralError);
    expect(CerebralError.is(error)).toBe(true);
    expect(CerebralError.is(new Error('plain'))).toBe(false);
  });

  it('builds an actionable unreachable error naming the URL', () => {
    const error = CerebralError.unreachable('https://127.0.0.1:8443/v1/chain/status');
    expect(error.code).toBe(CerebralErrorCode.EnclaveUnreachable);
    expect(error.message).toContain('127.0.0.1:8443');
    expect(error.message).toContain('enclave');
  });

  it('builds a timeout error naming the budget', () => {
    const error = CerebralError.timeout('https://127.0.0.1:8443/rpc', 10_000);
    expect(error.code).toBe(CerebralErrorCode.Timeout);
    expect(error.message).toContain('10000ms');
  });
});
