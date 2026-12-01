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

// Low-level wire-format helpers. The transaction encoding is public (ADR-001)
// and matches cerebral-node ADR-011 byte for byte; these let advanced
// integrations inspect or build signed transactions directly.
export { bytesToHex, hexToBytes, normaliseHex, SCHEME_ED25519, SCHEME_P256 } from './codec.js';
export {
  TxKind,
  TX_VERSION,
  MAX_TX_BYTES,
  MIN_TX_BYTES,
  ZERO_REFERENCE,
  encodeTransaction,
  encodeSignedTx,
  decodeSignedTx,
  transactionId,
  signedTxLength,
  saltedReference,
  randomReference,
  verifySignedTx,
  checkReceivingAddress,
  serialiseSignedTransaction,
  deserialiseSignedTransaction,
} from './tx.js';
export type {
  Transaction,
  SignedTx,
  TxBody,
  TxKindName,
  TxRules,
  UnspendableAddressReason,
  TxRefusalReason,
  SaltedReference,
  InstantPaymentBody,
  RefundBody,
  ProtectedPaymentBody,
  ReversalRequestBody,
  ReversalAcceptBody,
  ReversalRefuseBody,
  DisputeResolveBody,
  MandateCreateBody,
  MandateCollectBody,
  MandateCancelBody,
  IdentityAttestBody,
  NameRegisterBody,
} from './tx.js';

export type {
  CerebralClientOptions,
  Address,
  ChainId,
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
