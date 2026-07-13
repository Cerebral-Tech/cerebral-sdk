/**
 * Public entry point for @cerebral/sdk.
 *
 * Third-party fintech apps import from here. Everything not re-exported below is
 * an implementation detail and may change between minor versions until 1.0.
 */

export { CerebralClient } from './client.js';
export { CerebralError, CerebralErrorCode } from './errors.js';
export type { CerebralErrorDetails, CerebralErrorOptions } from './errors.js';
export { DomainTag } from './types.js';
export type { EventHandler } from './events.js';

// Low-level wire-format helpers. The transfer encoding is public (ADR-001);
// these let advanced integrations inspect or build canonical bytes directly.
export {
  bytesToHex,
  hexToBytes,
  normaliseHex,
  canonicalTransferBytes,
  encodeSignedTransfer,
} from './codec.js';
export type { EncodeSignedTransferArgs } from './codec.js';

export type {
  CerebralClientOptions,
  Address,
  Hex,
  Balance,
  SignPayload,
  SignedPayload,
  TransferIntent,
  SignedTransaction,
  TransactionReceipt,
  ChainStatus,
  AccountView,
  SubscriptionHandle,
  SubscribeOptions,
  ChainEvent,
  ChainEventKind,
  AttestationProvider,
  AppAttestation,
  CapabilityScope,
  CapabilityToken,
  FetchLike,
  WebSocketFactory,
  WebSocketLike,
  HttpResponse,
  HttpRequestInit,
} from './types.js';
