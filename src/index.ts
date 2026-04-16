/**
 * Public entry point for @cerebral/sdk.
 *
 * Third-party fintech apps import from here. Everything else in the package
 * is an implementation detail and may change between minor versions until 1.0.
 */

export { CerebralClient } from './client.js';
export { CerebralError, CerebralErrorCode } from './errors.js';
export type {
  CerebralClientOptions,
  Address,
  Hex,
  Balance,
  SignPayload,
  SignedPayload,
  Transaction,
  TransactionReceipt,
  SubscriptionHandle,
  ChainEvent,
  ChainEventKind,
} from './types.js';
