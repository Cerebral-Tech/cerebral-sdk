/**
 * HTTP transport for the enclave's request/response surface (ADR-002).
 *
 * Two request shapes are served on the same loopback origin:
 *
 * - REST reads and the transfer submit, matching the node endpoints
 *   `GET /v1/chain/status`, `GET /v1/accounts/:hex`, and `POST /v1/submit_tx`.
 * - JSON-RPC 2.0 at `POST /rpc` for named methods, including the enclave-only
 *   signing and handshake methods.
 *
 * TLS pinning (ADR-002) is enforced by the injected {@link FetchLike}. The
 * portable global `fetch` cannot pin a certificate, so production builds pass a
 * pinning-capable implementation. The transport records the fingerprint for
 * that implementation to consult.
 */

import { CerebralError, CerebralErrorCode } from './errors.js';
import type {
  AccountView,
  ChainStatus,
  FetchLike,
  Hex,
  HttpRequestInit,
  HttpResponse,
} from './types.js';

/** Options for constructing an {@link RpcTransport}. */
export interface RpcTransportOptions {
  /** Loopback base URL for the enclave HTTP endpoint. */
  baseUrl: string;
  /** Pinned enclave TLS certificate fingerprint (hex SHA-256), if configured. */
  enclaveCertFingerprint?: Hex;
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs: number;
  /** HTTP function used for all requests. */
  fetch: FetchLike;
}

/** Options for a single {@link RpcTransport.call}. */
export interface RpcCallOptions {
  /** Capability token attached as a bearer credential (ADR-003). */
  token?: string;
}

/**
 * Node `submit_tx` rejection reasons that indicate a malformed request rather
 * than a business-rule rejection. These are surfaced as thrown errors because
 * they signal a bug in how the transfer was built, not a transfer the caller
 * can retry with different inputs.
 */
const MALFORMED_SUBMIT_REASONS = new Set(['bad_tx_hex', 'bad_tx_encoding', 'unknown_kind', 'bad_account_hex']);

/**
 * Node rejection reason for a transaction signed for another network. It is
 * a configuration fault of the client, so it is thrown with its own message.
 */
const WRONG_CHAIN_REASON = 'wrong_chain';

/**
 * Node rejection reason for a signature that fails for its signer. The SDK
 * verifies every enclave signature before it returns a transaction, so this
 * means a broken enclave or an altered transaction, and it is thrown.
 */
const SIGNATURE_INVALID_REASON = 'signature_invalid';

/** JSON-RPC 2.0 envelope returned by the enclave `/rpc` endpoint. */
interface RpcEnvelope {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: { reason?: string } };
}

/**
 * Drives the enclave HTTP surface.
 *
 * Instances are created by {@link import('./client.js').CerebralClient}; most
 * consumers do not construct this directly.
 */
export class RpcTransport {
  private readonly options: RpcTransportOptions;
  private rpcId = 0;

  /** @param options Base URL, timeout, fetch implementation, and optional pin. */
  constructor(options: RpcTransportOptions) {
    this.options = options;
  }

  /** Base URL configured for this transport. */
  get baseUrl(): string {
    return this.options.baseUrl;
  }

  /**
   * Pinned enclave certificate fingerprint, if one was configured.
   *
   * A pinning-capable {@link FetchLike} consults this to verify the peer
   * certificate. The portable default fetch cannot enforce it.
   */
  get enclaveCertFingerprint(): Hex | undefined {
    return this.options.enclaveCertFingerprint;
  }

  /**
   * Read the current chain status (`GET /v1/chain/status`).
   *
   * @returns Height, head hash, root hash, and mempool size.
   * @throws {CerebralError} on transport failure, timeout, or a non-2xx status.
   */
  async getChainStatus(): Promise<ChainStatus> {
    const path = '/v1/chain/status';
    const res = await this.httpRequest(path, { method: 'GET' });
    const text = await res.text();
    if (!res.ok) {
      throw this.responseError(path, res.status, text);
    }
    const body = parseJson(text, path);
    const chainId = body['chain_id'];
    return {
      ...(typeof chainId === 'string' ? { chainId } : {}),
      height: numberField(body, 'height', path),
      headHash: stringField(body, 'head_hash', path),
      rootHash: stringField(body, 'root_hash', path),
      mempoolSize: numberField(body, 'mempool_size', path),
    };
  }

  /**
   * Read an account view (`GET /v1/accounts/:hex`).
   *
   * The balance is parsed losslessly from the raw response so `u128` values
   * beyond the JavaScript safe-integer range survive as an exact decimal string.
   *
   * @param addressHex The encoded account, hex: 66 or 68 characters.
   * @returns Balance, nonce, and existence for the account.
   * @throws {CerebralError} on transport failure, timeout, or a non-2xx status.
   */
  async getAccount(addressHex: Hex): Promise<AccountView> {
    const path = `/v1/accounts/${addressHex}`;
    const res = await this.httpRequest(path, { method: 'GET' });
    const text = await res.text();
    if (!res.ok) {
      throw this.responseError(path, res.status, text);
    }
    const body = parseJson(text, path);
    return {
      address: stringField(body, 'account', path),
      balance: balanceOf(body, text, path),
      nonce: numberField(body, 'nonce', path),
      exists: boolField(body, 'exists', path),
    };
  }

  /**
   * Submit a hex-encoded signed transaction (`POST /v1/submit_tx`).
   *
   * A node that admits the transfer returns `accepted: true` and the mempool
   * size. A business-rule rejection (for example `nonce_too_low` or
   * `mempool_full`) returns `accepted: false` with the reason. A malformed
   * request (bad hex or bad encoding) throws, because it signals a bug in how
   * the transfer was built.
   *
   * @param txHex Hex-encoded signed transaction.
   * @returns A receipt describing acceptance or rejection.
   * @throws {CerebralError} on transport failure, timeout, malformed input, or an unexpected status.
   */
  async submitRawTx(txHex: Hex): Promise<{
    accepted: boolean;
    mempoolSize?: number;
    reason?: string;
    detail?: string;
  }> {
    const path = '/v1/submit_tx';
    const res = await this.httpRequest(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tx: txHex }),
    });
    const text = await res.text();

    if (res.ok) {
      const body = parseJson(text, path);
      return { accepted: true, mempoolSize: numberField(body, 'mempool_size', path) };
    }

    if (res.status === 400) {
      const body = parseJsonOrUndefined(text);
      const reason = typeof body?.['reason'] === 'string' ? (body['reason'] as string) : undefined;
      const detail = typeof body?.['detail'] === 'string' ? (body['detail'] as string) : undefined;
      if (reason === SIGNATURE_INVALID_REASON) {
        throw new CerebralError(
          CerebralErrorCode.SignatureInvalid,
          `The node refused the transaction because its signature does not verify for the sender (signature_invalid). The enclave signed something other than the transaction id; check that it signs SHA-256(tag || 0x00 || bytes) under the scheme of the sender account. Detail: ${detail ?? 'none'}.`,
          { details: { reason, detail, httpStatus: 400 } },
        );
      }
      if (reason === WRONG_CHAIN_REASON) {
        throw new CerebralError(
          CerebralErrorCode.InvalidArgument,
          `The node refused the transaction because it was signed for another network (wrong_chain). Set chainId in CerebralClientOptions to this network's chain identifier and sign again. Detail: ${detail ?? 'none'}.`,
          { details: { reason, detail, httpStatus: 400 } },
        );
      }
      if (reason && MALFORMED_SUBMIT_REASONS.has(reason)) {
        throw new CerebralError(
          CerebralErrorCode.InvalidArgument,
          `The node could not decode the submitted transfer (${reason}). This indicates a malformed transaction; rebuild it with signTransfer(). Detail: ${detail ?? 'none'}.`,
          { details: { reason, detail, httpStatus: 400 } },
        );
      }
      if (reason) {
        return { accepted: false, reason, detail };
      }
    }

    throw this.responseError(path, res.status, text);
  }

  /**
   * Invoke a JSON-RPC 2.0 method on the enclave (`POST /rpc`).
   *
   * @param method Method name.
   * @param params Positional or named parameters.
   * @param options Optional capability token.
   * @returns The method result, typed as `TResult`.
   * @throws {CerebralError} on transport failure, timeout, or a JSON-RPC error.
   */
  async call<TResult>(method: string, params: unknown, options: RpcCallOptions = {}): Promise<TResult> {
    const path = '/rpc';
    const id = ++this.rpcId;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.token) {
      headers.authorization = `Cerebral ${options.token}`;
    }
    const res = await this.httpRequest(path, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw this.responseError(`${path} (${method})`, res.status, text);
    }
    const envelope = parseJson(text, `${path} (${method})`) as RpcEnvelope;
    if (envelope.error) {
      throw rpcError(method, envelope.error);
    }
    if (!('result' in envelope)) {
      throw new CerebralError(
        CerebralErrorCode.EnclaveError,
        `Enclave method '${method}' returned a response with neither a result nor an error field.`,
        { details: { detail: text.slice(0, 200) } },
      );
    }
    return envelope.result as TResult;
  }

  /** Issue an HTTP request with the configured timeout, mapping transport faults to typed errors. */
  private async httpRequest(path: string, init: HttpRequestInit): Promise<HttpResponse> {
    const url = `${this.options.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);
    try {
      return await this.options.fetch(url, { ...init, signal: controller.signal });
    } catch (cause) {
      if (controller.signal.aborted) {
        throw CerebralError.timeout(url, this.options.requestTimeoutMs);
      }
      throw CerebralError.unreachable(url, cause);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Build an {@link CerebralErrorCode.EnclaveError} from a non-2xx HTTP response. */
  private responseError(path: string, status: number, text: string): CerebralError {
    const body = parseJsonOrUndefined(text);
    const reason = typeof body?.['reason'] === 'string' ? (body['reason'] as string) : undefined;
    const detail = typeof body?.['detail'] === 'string' ? (body['detail'] as string) : text.slice(0, 200);
    return new CerebralError(
      CerebralErrorCode.EnclaveError,
      `Enclave request ${path} failed with HTTP ${status}${reason ? ` (${reason})` : ''}: ${detail}`,
      { details: { reason, detail, httpStatus: status } },
    );
  }
}

/**
 * Enclave application-error reasons that mean the capability token was denied
 * or has expired. These map to {@link CerebralErrorCode.CapabilityDenied} so the
 * client can re-run the handshake and retry transparently (ADR-003).
 */
const CAPABILITY_REASONS = new Set(['capability_denied', 'scope_denied', 'token_expired', 'expired']);

/** Map a JSON-RPC error object to a typed {@link CerebralError}. */
function rpcError(method: string, error: NonNullable<RpcEnvelope['error']>): CerebralError {
  const code = error.code;
  const reason = error.data?.reason;
  const message = error.message ?? 'unknown error';
  const details = { reason, detail: message, rpcCode: code };
  if (reason && CAPABILITY_REASONS.has(reason)) {
    return new CerebralError(
      CerebralErrorCode.CapabilityDenied,
      `The enclave denied the capability for '${method}' (${reason}). The SDK will re-run the signed handshake and retry.`,
      { details },
    );
  }
  if (code === -32602) {
    return new CerebralError(
      CerebralErrorCode.InvalidArgument,
      `Enclave rejected parameters for '${method}': ${message}`,
      { details },
    );
  }
  if (code === -32601) {
    return new CerebralError(
      CerebralErrorCode.EnclaveError,
      `Enclave does not support the method '${method}'. This SDK build expects a newer enclave protocol.`,
      { details },
    );
  }
  return new CerebralError(
    CerebralErrorCode.EnclaveError,
    `Enclave method '${method}' failed${reason ? ` (${reason})` : ''}: ${message}`,
    { details },
  );
}

/** Parse JSON, mapping a parse failure to a typed {@link CerebralError}. */
function parseJson(text: string, path: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object') {
      throw new Error('expected a JSON object');
    }
    return value as Record<string, unknown>;
  } catch (cause) {
    throw new CerebralError(
      CerebralErrorCode.EnclaveError,
      `Enclave response for ${path} was not valid JSON: ${text.slice(0, 200)}`,
      { cause },
    );
  }
}

/** Parse JSON, returning undefined on any failure. */
function parseJsonOrUndefined(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract an unsigned integer field from raw compact JSON as an exact string.
 *
 * Used for `u128` balances that exceed the JavaScript safe-integer range, which
 * `JSON.parse` would round. Returns undefined if the field is absent, letting
 * the caller fall back to the parsed value.
 */
function extractDecimalField(rawJson: string, field: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*(\\d+)`).exec(rawJson);
  return match ? match[1] : undefined;
}

/** The balance: a decimal string as a node writes it now, or the exact digits of the number that an older one writes. */
function balanceOf(body: Record<string, unknown>, text: string, path: string): string {
  const { balance } = body;
  if (typeof balance === 'string' && /^[0-9]+$/.test(balance)) {
    return balance;
  }
  return extractDecimalField(text, 'balance') ?? String(numberField(body, 'balance', path));
}

/** Read a required string field, or throw a typed error naming the field and endpoint. */
function stringField(body: Record<string, unknown>, field: string, path: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw missingField(field, path, 'string', value);
  }
  return value;
}

/** Read a required number field, or throw a typed error naming the field and endpoint. */
function numberField(body: Record<string, unknown>, field: string, path: string): number {
  const value = body[field];
  if (typeof value !== 'number') {
    throw missingField(field, path, 'number', value);
  }
  return value;
}

/** Read a required boolean field, or throw a typed error naming the field and endpoint. */
function boolField(body: Record<string, unknown>, field: string, path: string): boolean {
  const value = body[field];
  if (typeof value !== 'boolean') {
    throw missingField(field, path, 'boolean', value);
  }
  return value;
}

/** Build a typed error for a missing or mistyped response field. */
function missingField(field: string, path: string, expected: string, got: unknown): CerebralError {
  return new CerebralError(
    CerebralErrorCode.EnclaveError,
    `Enclave response for ${path} is missing a ${expected} '${field}' field (got ${typeof got}). The enclave protocol may be newer than this SDK build.`,
    { details: { detail: `field ${field}` } },
  );
}
