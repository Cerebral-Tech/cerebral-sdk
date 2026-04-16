/**
 * Error types raised by the Cerebral SDK.
 *
 * Callers should catch CerebralError and branch on its `code` field rather
 * than matching message strings.
 */

export enum CerebralErrorCode {
  /** Could not reach the local enclave. */
  EnclaveUnreachable = 'enclave_unreachable',
  /** TLS fingerprint check failed: the enclave identity does not match. */
  EnclaveIdentityMismatch = 'enclave_identity_mismatch',
  /** The signed handshake was rejected by the enclave. */
  HandshakeRejected = 'handshake_rejected',
  /** The caller app is not permitted to invoke this capability. */
  CapabilityDenied = 'capability_denied',
  /** Request argument failed validation. */
  InvalidArgument = 'invalid_argument',
  /** The enclave responded with an error status. */
  EnclaveError = 'enclave_error',
  /** The request timed out. */
  Timeout = 'timeout',
  /** WebSocket subscription dropped and could not be re-established. */
  SubscriptionLost = 'subscription_lost',
}

export class CerebralError extends Error {
  readonly code: CerebralErrorCode;
  readonly cause?: unknown;

  constructor(code: CerebralErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'CerebralError';
    this.code = code;
    this.cause = cause;
  }
}
