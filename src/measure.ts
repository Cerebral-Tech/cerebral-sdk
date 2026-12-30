/**
 * Counts of the SDK's checks in operation: how often each check passed, and
 * how often it refused and why.
 *
 * A check adds one to the count of its source and its outcome. An app reads the
 * counts with {@link measurements} and sends them to its own monitoring, where
 * a rise in a refusal shows a fault in operation, such as a genesis file that
 * is not the configured network's or a peer that serves false blocks. A count
 * holds its source and its outcome only, never an address, an amount or any
 * other value of the input. An outcome is one of a fixed set of codes, the
 * SDK's own and those of the node's interface, so the number of counts stays
 * bounded. In an app on a phone the counts still describe one user's activity,
 * so an app sends them only where it may send that activity, and as totals
 * over its users where it can.
 *
 * The counts belong to the loaded module and start at 0.
 */

import { CerebralError } from './errors.js';

/** Where a count comes from. */
export type MeasuredSource =
  /** A transaction made, or refused, by one of the builders. */
  | 'builder'
  /** A genesis file read by `networkFromGenesis`. */
  | 'genesis'
  /** A committed block or a block sync response read, by `decodeCommittedBlock` or `decodeBlockResponse`. */
  | 'block'
  /** A commit certificate checked, in either of those reads or by `verifyCommittedBlock`. */
  | 'certificate'
  /** The check of what the client asks the enclave to sign. */
  | 'signing'
  /** What came of a submission: `accepted`, the node's reason code, the SDK's error code when the node gave no reason, or `unknown_reason` for anything else. */
  | 'node'
  /** What a call of `SafeSender` ended with: `committed`, `unknown`, `refused`, `cannotCommit` or `replaced`. */
  | 'send';

const counts = new Map<string, number>();

/** Add one to the count of `source` and `outcome`. Internal: the package does not export it. */
export function measure(source: MeasuredSource, outcome: string): void {
  const key = `${source}:${outcome}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * Run `work` and count its outcome under `source`: `ok` when it returns, the
 * code of the refusal when it throws. It then returns or throws as `work` did.
 * Internal: the package does not export it.
 */
export function measured<T>(source: MeasuredSource, work: () => T): T {
  let outcome = 'ok';
  try {
    return work();
  } catch (error) {
    outcome = outcomeOf(error);
    throw error;
  } finally {
    measure(source, outcome);
  }
}

/** The reason code of a refusal, its error code when it has none, or `error` for anything the SDK did not raise. Internal. */
export function outcomeOf(error: unknown): string {
  return CerebralError.is(error) ? (error.details?.reason ?? error.code) : 'error';
}

/**
 * Every count since the module loaded or the last {@link resetMeasurements},
 * keyed `source:outcome` and sorted by key, for example `block:ok`,
 * `certificate:no_quorum` or `genesis:wrong_chain`.
 */
export function measurements(): Record<string, number> {
  return Object.fromEntries([...counts].sort());
}

/** Set every count back to 0. */
export function resetMeasurements(): void {
  counts.clear();
}
