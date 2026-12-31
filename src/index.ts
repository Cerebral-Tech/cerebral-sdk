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

// One builder for each transaction kind of ADR-011.
export {
  buildInstantPayment,
  buildRefund,
  buildProtectedPayment,
  buildReversalRequest,
  buildReversalAccept,
  buildReversalRefuse,
  buildDisputeResolve,
  buildMandateCreate,
  buildMandateCollect,
  buildMandateCancel,
  buildIdentityAttest,
  buildNameRegister,
} from './build.js';

// The name of an account: its rule, and what a lookup of it gives.
export { HANDLE_RULE, checkName, nameFromHex } from './names.js';
export type { NameRefusalReason } from './names.js';
export type { NameCases, NameCheck, NameLookup, NameWarning } from './lookup.js';
export type {
  BuilderRefusalReason,
  SignerIntent,
  NoReferenceIntent,
  RefundIntent,
  ProtectedPaymentIntent,
  ReversalRequestIntent,
  ReversalAcceptIntent,
  ReversalRefuseIntent,
  DisputeResolveIntent,
  MandateCreateIntent,
  MandateCollectIntent,
  MandateCancelIntent,
  IdentityAttestIntent,
  NameRegisterIntent,
} from './build.js';

// Blocks from a peer, each returned only once its commit certificate holds for
// a network read from its genesis file. The codec that reads and writes blocks
// without that check stays internal.
export { networkFromGenesis } from './genesis.js';
export {
  MAX_FRAME_BYTES,
  MAX_BLOCKS_PER_RESPONSE,
  MAX_BLOCK_RESPONSE_BYTES,
  verifyCommittedBlock,
  decodeCommittedBlock,
  decodeBlockResponse,
  encodeBlockRequest,
  decodeBlockRequest,
  blockHash,
} from './block.js';
export type {
  Network,
  Validator,
  Block,
  CommitCertificate,
  CertificateSigner,
  CertificateRefusalReason,
  CommittedBlock,
  BlockPayload,
  BlockRequest,
  VerifiedBlock,
  VerifiedBlockResponse,
} from './block.js';

// What was passed and refused, and why, at each of the sources that MeasuredSource names.
export { measurements, resetMeasurements } from './measure.js';
export type { MeasuredSource } from './measure.js';

// A public gateway: what it answers, the events of its chain, and paying through it without paying twice.
export { GatewayClient, isKnownReason } from './gateway.js';
export type {
  CallOptions,
  ChainBlock,
  FollowOptions,
  GatewayClientOptions,
  GatewayFetch,
  GatewayRequest,
  GatewayResponse,
  KnownReason,
  KnownSubmitReason,
  PageOptions,
  StreamOptions,
  SubmitAnswer,
} from './gateway.js';
export type * as Gateway from './gateway.generated.js';
export { SafeSender } from './send.js';
export type {
  CommittedPayment,
  OutcomeCases,
  RecoverOptions,
  RecoveredStore,
  RefusedPayment,
  ReplacedPayment,
  SafeSenderOptions,
  SendOptions,
  SendOutcome,
  SendStore,
  SentPayment,
  TransactionBuilder,
  TransactionSigner,
  UnknownPayment,
} from './send.js';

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
