/**
 * Builders of the transaction kinds of cerebral-node ADR-011 (build step 6),
 * one for each kind.
 *
 * A builder checks an app's values and returns the unsigned {@link Transaction}
 * of its kind for a chain. Every account, the signer's included, is an
 * {@link Address} of either scheme; whether the network takes scheme 1 is its
 * genesis file's to say. `encodeTransaction` gives the bytes a signer signs
 * under `cerebral:tx:v2`, and `encodeSignedTx` the bytes to submit once the
 * signature is back.
 *
 * It refuses what the node refuses without reading the chain, in the node's
 * order, with the node's reason code in the error's `details.reason`:
 *
 * | Kind | Refused | Rule of ADR-011 | Reason |
 * |---|---|---|---|
 * | each whose intent is a {@link NoReferenceIntent} | a `reference` that is not all zero | none, a later rule of the node | `reference_not_zero` |
 * | `InstantPayment`, `Refund`, `ProtectedPayment` | `amount` of 0 | IP1, RF1, PP1 | `zero_amount` |
 * | `InstantPayment`, `Refund`, `ProtectedPayment` | `to` equal to `from` | IP2, RF1, PP2 | `self_payment` |
 * | `ProtectedPayment` | `windowBlocks` of 0 | PP4 | `window_out_of_range` |
 * | `MandateCreate` | `payee` equal to `from` | MC1 | `self_mandate` |
 * | `MandateCreate` | `capPerPeriod` of 0 | MC2 | `zero_amount` |
 * | `MandateCreate` | `periodBlocks` of 0 | MC3 | `period_out_of_range` |
 * | `MandateCreate` | `termBlocks` of 0 | MC4 | `term_out_of_range` |
 * | `MandateCollect` | `amount` of 0 | ML3 | `zero_amount` |
 * | `NameRegister` | a `name` out of its form | NR1 | `bad_name` |
 * | `NameRegister` | a `name` with no letter | NR2 | `name_without_letter` |
 * | `NameRegister` | a `name` with a digit first | NR3 | `name_starts_with_digit` |
 * | `NameRegister` | a `name` that reads as a number or a part of an account | NR4 | `name_like_number` |
 *
 * A rule that reads the chain, such as a balance, a held payment, a name that is
 * taken (NR5 and NR6) or a limit of
 * the genesis file, stays the node's to judge, as the signature does.
 *
 * Four checks are the SDK's own. The last two are made after the node's, which
 * takes any 32 bytes in either place, and a block is public and permanent:
 *
 * - a name in place of an account is refused, as `name_in_place_of_account`,
 *   since a payer signs an account that a person checked (row ND4);
 * - a registration of a name is refused, as `rule_not_shown`, until it is given
 *   {@link HANDLE_RULE}, which a wallet shows first;
 * - a receiver no key can sign for is refused ({@link checkReceivingAddress}),
 *   since funds paid there are lost;
 * - a payment or a refund carries a reference only when `randomReference()` or
 *   `saltedReference(text)` made it in this process (rule PD3). Any other is
 *   refused, as `not_opaque` when it reads as text or as a padded value and as
 *   `reference_not_made` otherwise: it may be the hash of a personal value.
 *
 * `IdentityAttest` is reserved: its builder refuses every call, as every network
 * refuses the kind (rule G3, `kind_not_enabled`).
 */

import { CerebralError, CerebralErrorCode } from './errors.js';
import { checkChainId, parseAccount, parseAmount, parseHex32, parseU64 } from './intent.js';
import { measured } from './measure.js';
import { HANDLE_RULE, nameFromHex, nameToHex } from './names.js';
import { NODE_REASONS, RULE_REASONS } from './node.generated.js';
import {
  MADE_REFERENCES,
  ZERO_REFERENCE,
  checkOpaqueReference,
  checkReceivingAddress,
  type Transaction,
  type TxBody,
  type UnspendableAddressReason,
} from './tx.js';
import type { Address, Balance, ChainId, Hex, TransferIntent } from './types.js';

/**
 * Why a builder refuses an intent, in the error's `details.reason`: a reason of
 * the table above, one of the SDK's own checks, or the reserved kind's.
 */
export type BuilderRefusalReason =
  | (typeof RULE_REASONS)[keyof typeof RULE_REASONS]
  | Extract<(typeof NODE_REASONS)[number], 'reference_not_zero' | 'kind_not_enabled'>
  | UnspendableAddressReason
  | 'not_opaque'
  | 'reference_not_made'
  | 'name_in_place_of_account'
  | 'rule_not_shown';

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

/** A `MandateCreate` (0x20): a debit order, signed by its payer. */
export interface MandateCreateIntent extends NoReferenceIntent {
  /** Who may collect. Must differ from `from`. */
  payee: Address;
  /** The most the payee may collect in one period, as a decimal string. Must be greater than 0. */
  capPerPeriod: Balance;
  /** Blocks in one period. Must be greater than 0. */
  periodBlocks: number | bigint;
  /** Blocks the mandate lasts: from 1 to the network's `max_mandate_blocks`. */
  termBlocks: number | bigint;
}

/** A `MandateCollect` (0x21) by the payee of a mandate. */
export interface MandateCollectIntent extends NoReferenceIntent {
  /** Transaction id of the mandate's `MandateCreate`. */
  mandateId: Hex;
  /** Amount collected, as a decimal string. Must be greater than 0. */
  amount: Balance;
}

/** A `MandateCancel` (0x22) by the payer of a mandate. */
export interface MandateCancelIntent extends SignerIntent {
  /** Transaction id of the mandate's `MandateCreate`. */
  mandateId: Hex;
}

/** The reserved `IdentityAttest` (0x30), which no network enables yet. */
export interface IdentityAttestIntent extends SignerIntent {
  /** The account attested. */
  subject: Address;
  /** The issuer's 32-byte commitment. */
  commitment: Hex;
  /** Height at which the attestation expires. */
  expiresAt: number | bigint;
}

/** A `NameRegister` (0x40): a handle for the account that signs, public and permanent. */
export interface NameRegisterIntent extends SignerIntent {
  /**
   * The handle, such as `corner-shop`: 1 to 32 letters, digits and hyphens. It is not the person's name. Never fill it
   * from a profile, an e-mail address or a form that asks who somebody is.
   */
  name: string;
  /** {@link HANDLE_RULE}, once the person has read it in their own language. The builder refuses a call without it. */
  shown: typeof HANDLE_RULE;
}

/**
 * Build an `InstantPayment` (0x01), a payment final at commit.
 *
 * @param chainId The network's chain identifier.
 * @throws {CerebralError} `invalid_argument`, as every builder: with `details.reason` for a
 *   refusal this module's comment names, without it for a value out of its form.
 */
export function buildInstantPayment(chainId: ChainId, intent: TransferIntent): Transaction {
  return build(chainId, intent, (from) => {
    const amount = aboveZero(parseAmount(intent.amount, 'amount'), 'amount', 'IP1');
    const to = otherThan(from, parseAccount(intent.to, 'to'), 'to', 'IP2');
    return { type: 'InstantPayment', to: checkReceivingAddress(to, 'to'), amount, reference: madeReference(intent.reference) };
  });
}

/** Build a `Refund` (0x02). The node holds it to the rules of a payment (rule RF1). */
export function buildRefund(chainId: ChainId, intent: RefundIntent): Transaction {
  return build(chainId, intent, (from) => {
    const paymentId = parseHex32(intent.paymentId, 'paymentId');
    const amount = aboveZero(parseAmount(intent.amount, 'amount'), 'amount', 'IP1');
    const to = otherThan(from, parseAccount(intent.to, 'to'), 'to', 'IP2');
    return { type: 'Refund', paymentId, to: checkReceivingAddress(to, 'to'), amount, reference: madeReference(intent.reference) };
  });
}

/** Build a `ProtectedPayment` (0x10), held for `windowBlocks`. */
export function buildProtectedPayment(chainId: ChainId, intent: ProtectedPaymentIntent): Transaction {
  return build(chainId, intent, (from) => {
    const reference = noReference(intent.reference);
    const amount = aboveZero(parseAmount(intent.amount, 'amount'), 'amount', 'PP1');
    const to = otherThan(from, parseAccount(intent.to, 'to'), 'to', 'PP2');
    const windowBlocks = aboveZero(parseU64(intent.windowBlocks, 'windowBlocks'), 'windowBlocks', 'PP4');
    return { type: 'ProtectedPayment', to: checkReceivingAddress(to, 'to'), amount, windowBlocks, reference };
  });
}

/** Build a `ReversalRequest` (0x11), by which the sender of a held payment asks it back. */
export function buildReversalRequest(chainId: ChainId, intent: ReversalRequestIntent): Transaction {
  return build(chainId, intent, () => ({
    type: 'ReversalRequest',
    paymentId: parseHex32(intent.paymentId, 'paymentId'),
    reference: noReference(intent.reference),
  }));
}

/** Build a `ReversalAccept` (0x12), by which the receiver of a held payment gives it back. */
export function buildReversalAccept(chainId: ChainId, intent: ReversalAcceptIntent): Transaction {
  return build(chainId, intent, () => ({ type: 'ReversalAccept', paymentId: parseHex32(intent.paymentId, 'paymentId') }));
}

/** Build a `ReversalRefuse` (0x13), by which the receiver of a payment asked back leaves it to the network's arbiter. */
export function buildReversalRefuse(chainId: ChainId, intent: ReversalRefuseIntent): Transaction {
  return build(chainId, intent, () => ({
    type: 'ReversalRefuse',
    paymentId: parseHex32(intent.paymentId, 'paymentId'),
    reference: noReference(intent.reference),
  }));
}

/** Build a `DisputeResolve` (0x14), by which the network's arbiter shares out a disputed payment. */
export function buildDisputeResolve(chainId: ChainId, intent: DisputeResolveIntent): Transaction {
  return build(chainId, intent, () => ({
    type: 'DisputeResolve',
    paymentId: parseHex32(intent.paymentId, 'paymentId'),
    amountToSender: parseAmount(intent.amountToSender, 'amountToSender'),
    reference: noReference(intent.reference),
  }));
}

/** Build a `MandateCreate` (0x20), by which a payer lets a payee collect. */
export function buildMandateCreate(chainId: ChainId, intent: MandateCreateIntent): Transaction {
  return build(chainId, intent, (from) => {
    const reference = noReference(intent.reference);
    const payee = otherThan(from, parseAccount(intent.payee, 'payee'), 'payee', 'MC1');
    const capPerPeriod = aboveZero(parseAmount(intent.capPerPeriod, 'capPerPeriod'), 'capPerPeriod', 'MC2');
    const periodBlocks = aboveZero(parseU64(intent.periodBlocks, 'periodBlocks'), 'periodBlocks', 'MC3');
    const termBlocks = aboveZero(parseU64(intent.termBlocks, 'termBlocks'), 'termBlocks', 'MC4');
    checkReceivingAddress(payee, 'payee');
    return { type: 'MandateCreate', payee, capPerPeriod, periodBlocks, termBlocks, reference };
  });
}

/** Build a `MandateCollect` (0x21), by which the payee of a mandate collects. */
export function buildMandateCollect(chainId: ChainId, intent: MandateCollectIntent): Transaction {
  return build(chainId, intent, () => {
    const reference = noReference(intent.reference);
    const mandateId = parseHex32(intent.mandateId, 'mandateId');
    const amount = aboveZero(parseAmount(intent.amount, 'amount'), 'amount', 'ML3');
    return { type: 'MandateCollect', mandateId, amount, reference };
  });
}

/** Build a `MandateCancel` (0x22), by which the payer of a mandate ends it. */
export function buildMandateCancel(chainId: ChainId, intent: MandateCancelIntent): Transaction {
  return build(chainId, intent, () => ({ type: 'MandateCancel', mandateId: parseHex32(intent.mandateId, 'mandateId') }));
}

/**
 * The builder of the reserved `IdentityAttest` (0x30): it refuses every call,
 * as every network refuses the kind (`kind_not_enabled`). No check can tell an
 * issuer's commitment from a hash of personal data, so the SDK builds no
 * attestation until the kind's design settles what it may hold.
 */
export function buildIdentityAttest(chainId: ChainId, intent: IdentityAttestIntent): Transaction {
  return build(chainId, intent, () => {
    throw reserved('IdentityAttest');
  });
}

/**
 * Build a `NameRegister` (0x40), by which an account takes a handle.
 *
 * **A name is public and permanent. It leads to every payment of this account,
 * past and future. Nobody can change or remove it. Never use a legal name, a
 * birth date, a phone number or an identity number, nor the name or brand of
 * someone else.** No check can tell a person's name from a
 * handle, so show the person that rule ({@link HANDLE_RULE}) and let them
 * choose the handle themselves. A registration written by hand is signed with no
 * word of the rule: only this builder asks for it.
 *
 * A network takes it when 64 is in the `enabledKinds` of its parameters. An
 * account takes one name. Whether the name is free is the chain's word:
 * `name_taken` when another account has it, or has one that reads the same,
 * and `account_has_name` when this account has one. Neither costs a fee.
 */
export function buildNameRegister(chainId: ChainId, intent: NameRegisterIntent): Transaction {
  return build(chainId, intent, () => {
    const name = nameToHex(intent.name);
    if (intent.shown !== HANDLE_RULE) {
      throw refusal('rule_not_shown', 'shown must be HANDLE_RULE, and the person must have read it: a name is public and permanent, and nobody can remove it.');
    }
    return { type: 'NameRegister', name };
  });
}

/**
 * The checks that keep funds and personal data safe, on a transaction however
 * it was made: a receiver it names is one a key can sign for, and a reference
 * it holds is all zero where the node asks that, and opaque or all zero
 * elsewhere, and a name it registers is one that an account can take. A reserved
 * kind is refused as its builder refuses it. The checks
 * are for what the client asks the enclave to sign, so that a transaction
 * written by hand meets them too. Internal: the package does not export them.
 *
 * @throws {CerebralError} `invalid_argument`, with the builders' `details.reason`.
 */
export function checkBeforeSigning({ body }: Transaction): void {
  // Each kind names its receiver and its reference here: a kind added to TxBody without a case does not compile.
  switch (body.type) {
    case 'InstantPayment':
    case 'Refund':
      checkReceivingAddress(body.to, 'to');
      checkOpaqueReference(body.reference);
      return;
    case 'ProtectedPayment':
      checkReceivingAddress(body.to, 'to');
      noReference(body.reference);
      return;
    case 'MandateCreate':
      checkReceivingAddress(body.payee, 'payee');
      noReference(body.reference);
      return;
    case 'ReversalRequest':
    case 'ReversalRefuse':
    case 'DisputeResolve':
    case 'MandateCollect':
      noReference(body.reference);
      return;
    case 'ReversalAccept':
    case 'MandateCancel':
      return;
    case 'NameRegister':
      nameFromHex(body.name);
      return;
    case 'IdentityAttest':
      throw reserved(body.type);
    default:
      body satisfies never;
      throw CerebralError.invalidArgument('body.type must name a transaction kind.');
  }
}

/** Check the fields every kind shares, then make the body, and count the outcome. */
function build(chainId: ChainId, intent: SignerIntent, body: (from: Address) => TxBody): Transaction {
  return measured('builder', () => {
    const signer = parseAccount(intent.from, 'from');
    return {
      chainId: checkChainId(chainId, 'chainId'),
      signer,
      nonce: parseU64(intent.nonce, 'nonce'),
      body: body(signer),
    };
  });
}

/** `value`, refused under `rule` when it is 0. */
function aboveZero(value: bigint, label: string, rule: keyof typeof RULE_REASONS): bigint {
  if (value === 0n) {
    throw refusal(RULE_REASONS[rule], `${label} must be greater than 0 (ADR-011 rule ${rule}).`);
  }
  return value;
}

/** `address`, refused under `rule` when it is the signer's own. */
function otherThan(from: Address, address: Address, label: string, rule: keyof typeof RULE_REASONS): Address {
  if (address === from) {
    throw refusal(RULE_REASONS[rule], `${label} must be another account than from (ADR-011 rule ${rule}).`);
  }
  return address;
}

/** The reference of a kind that must carry none: all zero, and any other refused. */
function noReference(given: Hex | undefined): Hex {
  if (given !== undefined && parseHex32(given, 'reference') !== ZERO_REFERENCE) {
    throw refusal(
      'reference_not_zero',
      'reference must be left out, or all zero: the node refuses a transaction of this kind that carries one.',
    );
  }
  return ZERO_REFERENCE;
}

/** The reference of a payment or a refund: all zero for none, else one this process made. */
function madeReference(given: Hex | undefined): Hex {
  const reference = given === undefined ? ZERO_REFERENCE : checkOpaqueReference(given);
  if (reference !== ZERO_REFERENCE && !MADE_REFERENCES.has(reference)) {
    throw refusal(
      'reference_not_made',
      'reference must be one that randomReference() or saltedReference(text) gave in this process: one made elsewhere may be the hash of a personal value, which no check can tell from a salted hash, and a block is public and permanent. To let another party match the payment, send them the salt outside the chain.',
    );
  }
  return reference;
}

function reserved(kind: 'IdentityAttest'): CerebralError {
  return refusal('kind_not_enabled', `${kind} is reserved: every network refuses it, and the SDK neither builds nor signs one.`);
}

function refusal(reason: BuilderRefusalReason, message: string): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { details: { reason } });
}
