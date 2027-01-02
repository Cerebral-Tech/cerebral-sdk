/**
 * What each reason of a refused submit says about the other copies of the same
 * bytes, of which the sender may not know. Internal.
 */

import type { KnownSubmitReason } from './gateway.js';

/**
 * - `final`: no node of the chain takes these bytes, now or ever. The reason
 *   follows from the bytes, from the genesis file, which the chain identifier
 *   names and which never changes, or from the record of a name, which no
 *   transaction changes or removes (row ND3 of ADR-011).
 * - `state`: this node does not take them by what it knows now. Another node
 *   may hold a copy, and this one may take the next.
 * - `queue`: as `state`, for what passes by itself when blocks are made.
 *
 * A reason that is not here, of a newer gateway, counts as `state`.
 */
export type Verdict = 'final' | 'state' | 'queue';

export const VERDICTS: Readonly<Record<KnownSubmitReason, Verdict>> = {
  // The bytes, by themselves.
  bad_tx_encoding: 'final', // they decode in one way or not at all, by the kinds and key schemes of the genesis file
  zero_amount: 'final',
  self_payment: 'final',
  self_mandate: 'final',
  period_out_of_range: 'final', // the period is 0
  bad_commitment: 'final', // the commitment and the end do not go together
  bad_name: 'final',
  name_without_letter: 'final',
  name_starts_with_digit: 'final',
  name_like_number: 'final',
  // The bytes against the names of the chain. Such a record is never changed, so each node that has the block says the same.
  account_has_name: 'final',
  name_taken: 'final',
  // The bytes against the genesis file.
  unknown_kind: 'final', // a node starts only with a genesis file whose kinds it knows, so this one is not among them
  kind_not_enabled: 'final',
  term_out_of_range: 'final', // against max_mandate_blocks
  window_out_of_range: 'final', // against max_hold_blocks
  fee_account_signer: 'final',
  fee_account_is_party: 'final',
  arbiter_is_party: 'final',
  not_arbiter: 'final',
  not_attestation_issuer: 'final',

  // The sender has checked the opposite of each before it sends: the hex, the
  // signature, the chain and the reference. So these are not about the bytes
  // it sent, or come from a node of another chain, where they prove nothing here.
  bad_tx_hex: 'state',
  signature_invalid: 'state',
  wrong_chain: 'state',
  reference_not_zero: 'state',

  // What an account, a mandate, a payment or an attestation is at this node now.
  unknown_signer: 'state',
  insufficient_balance: 'state',
  too_many_mandates: 'state',
  mandate_not_found: 'state',
  not_mandate_payee: 'state',
  not_mandate_payer: 'state',
  over_mandate_cap: 'state',
  too_many_held: 'state',
  payment_not_found: 'state',
  not_payment_sender: 'state',
  not_payment_receiver: 'state',
  payment_not_held: 'state',
  payment_disputed: 'state',
  payment_not_disputed: 'state',
  no_open_request: 'state',
  award_over_amount: 'state',
  unknown_subject: 'state',
  attestation_not_found: 'state',
  expiry_out_of_range: 'state', // against the height
  nonce_too_low: 'state', // the sender takes this one for a reason to look, and never for an answer

  nonce_too_high: 'queue',
  nonce_mismatch: 'queue', // an earlier nonce of the account is not used yet
  duplicate_slot: 'queue',
  out_of_order_full: 'queue',
  sender_out_of_order_full: 'queue',
  per_sender_full: 'queue',
  mempool_full: 'queue',
};

/** The verdict of a reason, known or not. */
export function verdictOf(reason: string): Verdict {
  return Object.hasOwn(VERDICTS, reason) ? VERDICTS[reason as KnownSubmitReason] : 'state';
}
