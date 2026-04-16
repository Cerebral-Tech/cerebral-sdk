/**
 * JSON-RPC transport over HTTPS loopback.
 *
 * Wraps the enclave's request/response surface. The full implementation
 * (TLS pinning, signed handshake, retries) lands in M19.
 */

import { CerebralError, CerebralErrorCode } from './errors.js';

export interface RpcTransportOptions {
  baseUrl: string;
  enclaveCertFingerprint?: string;
  requestTimeoutMs: number;
}

export class RpcTransport {
  private readonly options: RpcTransportOptions;

  constructor(options: RpcTransportOptions) {
    this.options = options;
  }

  /**
   * Invoke a JSON-RPC method on the enclave.
   *
   * TODO: M19. Implement TLS pinning via a custom https.Agent, signed
   * handshake on first use, and JSON-RPC 2.0 envelope handling.
   */
  async call<TResult>(method: string, _params: unknown): Promise<TResult> {
    throw new CerebralError(
      CerebralErrorCode.EnclaveUnreachable,
      `RpcTransport.call('${method}') is not implemented yet (scheduled for M19).`,
    );
  }

  /** Base URL configured for this transport. */
  get baseUrl(): string {
    return this.options.baseUrl;
  }
}
