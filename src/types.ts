/**
 * Shared type definitions for the Cerebral SDK.
 *
 * Wire formats are documented in cerebral-node ADR-009 (dual-protocol IPC).
 */

/** Hex-encoded byte string, no 0x prefix. */
export type Hex = string;

/** Cerebral account address (hex-encoded ed25519 public key). */
export type Address = Hex;

/** Fixed-point balance in the smallest unit (u128 serialised as string). */
export type Balance = string;

/** Options passed when constructing a CerebralClient. */
export interface CerebralClientOptions {
  /**
   * Loopback base URL for the enclave HTTP endpoint.
   * Defaults to the platform-standard enclave port once M19 wires this up.
   */
  baseUrl?: string;
  /**
   * Loopback WebSocket URL for chain event subscriptions.
   * Defaults to the same host as baseUrl with `wss://` + `/events`.
   */
  eventsUrl?: string;
  /**
   * Pinned enclave TLS certificate fingerprint (hex SHA-256).
   * Required at runtime; made optional on the type to allow partial
   * construction in tests and examples prior to M19.
   */
  enclaveCertFingerprint?: Hex;
  /** Optional request timeout in milliseconds. Defaults to 10000. */
  requestTimeoutMs?: number;
}

/** Arbitrary payload the caller wants the enclave to sign. */
export interface SignPayload {
  /** Domain tag byte (matches cerebral-crypto DomainTag enum). */
  domain: number;
  /** Raw bytes to sign (hex-encoded for transport). */
  bytes: Hex;
}

/** Result of a signing operation. The private key never leaves the enclave. */
export interface SignedPayload {
  /** Signer address (public key derived from the enclave-held key). */
  signer: Address;
  /** ed25519 signature, 64 bytes hex-encoded. */
  signature: Hex;
}

/** A transfer transaction ready for submission. */
export interface Transaction {
  from: Address;
  to: Address;
  amount: Balance;
  nonce: number;
  signature: Hex;
}

/** Receipt returned after submitting a transaction. */
export interface TransactionReceipt {
  txHash: Hex;
  accepted: boolean;
  reason?: string;
}

/** Kinds of chain events a subscriber may receive. */
export type ChainEventKind =
  | 'block.committed'
  | 'tx.accepted'
  | 'tx.finalised'
  | 'account.balance';

/** Generic event envelope for chain subscriptions. */
export interface ChainEvent<T = unknown> {
  kind: ChainEventKind;
  height?: number;
  data: T;
}

/** Handle returned by subscribe(); call .close() to unsubscribe. */
export interface SubscriptionHandle {
  close(): Promise<void>;
}
