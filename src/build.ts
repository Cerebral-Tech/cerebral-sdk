// Stubs for the cases of queue row A11's slice 8, with the types its code declares: that code replaces them.

import type { Transaction } from './tx.js';
import type { Address, Balance, ChainId, Hex, TransferIntent } from './types.js';

/** What every intent holds: the account that signs, and its nonce. */
export interface SignerIntent {
  /** The signing account. */
  from: Address;
  /** The account's current nonce. */
  nonce: number | bigint;
}

/** What an intent holds whose kind has a reference that must be all zero. */
export interface NoReferenceIntent extends SignerIntent {
  /**
   * Leave it out. The node refuses a transaction of this kind whose reference
   * is not all zero (`reference_not_zero`), so the builder writes all zero.
   */
  reference?: never;
}

/** A `Refund` (0x02) of an earlier payment by the account that received it. */
export interface RefundIntent extends SignerIntent {
  /** Transaction id of the payment refunded. */
  paymentId: Hex;
  /** Who receives the refund. Must differ from `from`. */
  to: Address;
  /** Amount in the smallest unit, as a decimal string. Must be greater than 0. */
  amount: Balance;
  /** Optional: what `randomReference()` or `saltedReference(text)` gave. Defaults to all zero, the value for none. */
  reference?: Hex;
}

/** A `ProtectedPayment` (0x10), which its sender can ask back while it is held. */
export interface ProtectedPaymentIntent extends NoReferenceIntent {
  /** Recipient. Must differ from `from`. */
  to: Address;
  /** Amount in the smallest unit, as a decimal string. Must be greater than 0. */
  amount: Balance;
  /** Blocks the payment is held for: from 1 to the network's `max_hold_blocks`. */
  windowBlocks: number | bigint;
}

/** A `ReversalRequest` (0x11) by the sender of a held payment. */
export interface ReversalRequestIntent extends NoReferenceIntent {
  /** Transaction id of the held payment. */
  paymentId: Hex;
}

/** A `ReversalAccept` (0x12) by the receiver of a held payment. */
export interface ReversalAcceptIntent extends SignerIntent {
  /** Transaction id of the held payment. */
  paymentId: Hex;
}

/** A `ReversalRefuse` (0x13) by the receiver of a held payment. */
export interface ReversalRefuseIntent extends NoReferenceIntent {
  /** Transaction id of the held payment. */
  paymentId: Hex;
}

/** A `DisputeResolve` (0x14) by the network's arbiter. */
export interface DisputeResolveIntent extends NoReferenceIntent {
  /** Transaction id of the disputed payment. */
  paymentId: Hex;
  /** What the sender gets back, as a decimal string, from 0 to the payment's amount; the receiver gets the rest. */
  amountToSender: Balance;
}

/**
 * Build an `InstantPayment` (0x01), a payment final at commit.
 *
 * @param chainId The network's chain identifier.
 * @throws {CerebralError} `invalid_argument`, as every builder: with `details.reason` for a
 *   refusal this module's comment names, without it for a value out of its form.
 */
export function buildInstantPayment(_chainId: ChainId, _intent: TransferIntent): Transaction {
  throw new Error('A11: buildInstantPayment is not built yet');
}

/** Build a `Refund` (0x02). The node holds it to the rules of a payment (rule RF1). */
export function buildRefund(_chainId: ChainId, _intent: RefundIntent): Transaction {
  throw new Error('A11: buildRefund is not built yet');
}

/** Build a `ProtectedPayment` (0x10), held for `windowBlocks`. */
export function buildProtectedPayment(_chainId: ChainId, _intent: ProtectedPaymentIntent): Transaction {
  throw new Error('A11: buildProtectedPayment is not built yet');
}

/** Build a `ReversalRequest` (0x11), by which the sender of a held payment asks it back. */
export function buildReversalRequest(_chainId: ChainId, _intent: ReversalRequestIntent): Transaction {
  throw new Error('A11: buildReversalRequest is not built yet');
}

/** Build a `ReversalAccept` (0x12), by which the receiver of a held payment gives it back. */
export function buildReversalAccept(_chainId: ChainId, _intent: ReversalAcceptIntent): Transaction {
  throw new Error('A11: buildReversalAccept is not built yet');
}

/** Build a `ReversalRefuse` (0x13), by which the receiver of a payment asked back leaves it to the network's arbiter. */
export function buildReversalRefuse(_chainId: ChainId, _intent: ReversalRefuseIntent): Transaction {
  throw new Error('A11: buildReversalRefuse is not built yet');
}

/** Build a `DisputeResolve` (0x14), by which the network's arbiter shares out a disputed payment. */
export function buildDisputeResolve(_chainId: ChainId, _intent: DisputeResolveIntent): Transaction {
  throw new Error('A11: buildDisputeResolve is not built yet');
}
