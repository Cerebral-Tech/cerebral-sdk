/**
 * Error types raised by the Cerebral SDK.
 *
 * Every failure the SDK surfaces is a {@link CerebralError} carrying a stable
 * {@link CerebralErrorCode}. Callers should branch on `code` rather than
 * matching on message strings, which may change between releases. Messages are
 * written to be specific and actionable because they end up in third-party app
 * logs. A CerebralError never carries private-key material or raw secrets.
 */

/** Stable, machine-readable classification for every {@link CerebralError}. */
export enum CerebralErrorCode {
  /** Could not reach the local enclave over loopback. */
  EnclaveUnreachable = 'enclave_unreachable',
  /** TLS fingerprint check failed: the enclave identity does not match the pin. */
  EnclaveIdentityMismatch = 'enclave_identity_mismatch',
  /** The signed handshake was rejected by the enclave. */
  HandshakeRejected = 'handshake_rejected',
  /** The calling app is not permitted to invoke this capability. */
  CapabilityDenied = 'capability_denied',
  /** A request argument failed local validation before dispatch. */
  InvalidArgument = 'invalid_argument',
  /** The enclave or node responded with an application-level error. */
  EnclaveError = 'enclave_error',
  /**
   * A signature does not verify: the enclave returned one that fails over the
   * transaction id for the sender (`details.reason` is
   * `enclave_signature_invalid`), or the node refused a submitted transaction
   * as `signature_invalid`. Either means the enclave breaks the signing
   * contract of `SignPayload`; retrying with the same enclave will not help.
   */
  SignatureInvalid = 'signature_invalid',
  /** The request exceeded its configured timeout. */
  Timeout = 'timeout',
  /** A WebSocket subscription dropped and could not be re-established. */
  SubscriptionLost = 'subscription_lost',
  /**
   * A platform capability the SDK depends on (attestation, TLS pinning, a
   * WebSocket implementation, or `fetch`) is not available in this runtime and
   * was not supplied by the host app.
   */
  PlatformUnsupported = 'platform_unsupported',
  /** No answer came from the gateway: the connection failed or broke. */
  GatewayUnreachable = 'gateway_unreachable',
  /** The gateway refused the request. `details.reason` says why, `details.httpStatus` how. */
  GatewayError = 'gateway_error',
  /**
   * An answer of the gateway is not what its contract says, or does not hold:
   * a field is missing or of another type, or a check of the SDK failed, which
   * `details.reason` then names. Do not act on anything of it.
   */
  BadAnswer = 'bad_answer',
  /** The app ended the call with its `signal`. */
  Aborted = 'aborted',
}

/** Non-secret structured context attached to a {@link CerebralError}. */
export interface CerebralErrorDetails {
  /** Machine-readable reason code from the enclave or node, when present. */
  reason?: string;
  /** Human-readable detail returned by the enclave or node, when present. */
  detail?: string;
  /** HTTP status code, when the failure came from an HTTP response. */
  httpStatus?: number;
  /** With the reason `not_settled`: how many nonces a recovery still has to use up, each by one payment. */
  unsettled?: number;
  /** JSON-RPC error code, when the failure came from a `/rpc` response. */
  rpcCode?: number;
  /** Position of the refused item in a list, such as a transaction in a block payload. */
  index?: number;
  /** How long the gateway asks to wait before the next request, in milliseconds. */
  retryAfterMs?: number;
  /** The id of the transaction that was submitted when the answer was lost. It may still commit. */
  txId?: string;
}

/** Options accepted by the {@link CerebralError} constructor. */
export interface CerebralErrorOptions {
  /** Underlying error that triggered this one. */
  cause?: unknown;
  /** Non-secret structured context for logging and branching. */
  details?: CerebralErrorDetails;
}

/**
 * The single error type thrown by every SDK operation.
 *
 * `details` holds only non-secret diagnostic context that is safe to log in a
 * third-party app. Nothing on this object contains key material.
 */
export class CerebralError extends Error {
  /** Stable classification callers branch on. */
  readonly code: CerebralErrorCode;
  /** Underlying error that triggered this one, if any. */
  readonly cause?: unknown;
  /** Non-secret structured context for logging and branching. */
  readonly details?: CerebralErrorDetails;

  /**
   * @param code    Stable classification.
   * @param message Specific, actionable description of what failed and how to fix it.
   * @param options Optional underlying cause and structured details.
   */
  constructor(code: CerebralErrorCode, message: string, options: CerebralErrorOptions = {}) {
    super(message);
    this.name = 'CerebralError';
    this.code = code;
    this.cause = options.cause;
    this.details = options.details;
    // Restore the prototype chain so `instanceof CerebralError` holds after the
    // class is transpiled down to ES5-era output by a consumer bundler.
    Object.setPrototypeOf(this, CerebralError.prototype);
  }

  /** True when `value` is a CerebralError, narrowing its type for callers. */
  static is(value: unknown): value is CerebralError {
    return value instanceof CerebralError;
  }

  /** Build an {@link CerebralErrorCode.EnclaveUnreachable} error for a failed connection. */
  static unreachable(url: string, cause?: unknown): CerebralError {
    return new CerebralError(
      CerebralErrorCode.EnclaveUnreachable,
      `Could not reach the Cerebral enclave at ${url}. Confirm a Cerebral enclave is running on this device and listening on the loopback port.`,
      { cause },
    );
  }

  /** Build a {@link CerebralErrorCode.Timeout} error for a request that ran past its budget. */
  static timeout(url: string, timeoutMs: number): CerebralError {
    return new CerebralError(
      CerebralErrorCode.Timeout,
      `Request to ${url} did not complete within ${timeoutMs}ms. Increase requestTimeoutMs or check that the enclave is responsive.`,
      { details: { detail: `timeout after ${timeoutMs}ms` } },
    );
  }

  /** Build an {@link CerebralErrorCode.InvalidArgument} error for a caller-supplied value. */
  static invalidArgument(message: string): CerebralError {
    return new CerebralError(CerebralErrorCode.InvalidArgument, message);
  }
}
