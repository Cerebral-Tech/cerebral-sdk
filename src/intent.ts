/**
 * Checks of the values an app passes in, each shared by the modules that take
 * the value. Internal: the package does not export this module.
 */

import { bytesToHex, fixedBytes } from './codec.js';
import { CerebralError } from './errors.js';
import type { ChainId } from './types.js';

/** The all-zero chain identifier, a placeholder rather than a network. */
export const ZERO_CHAIN_ID = '00'.repeat(32);

/** Normalise a chain identifier, refusing a wrong length and the all-zero value. */
export function checkChainId(chainId: ChainId, label: string): ChainId {
  const normalised = bytesToHex(fixedBytes(chainId, 32, label));
  if (normalised === ZERO_CHAIN_ID) {
    throw CerebralError.invalidArgument(
      `${label} is all zero, a placeholder rather than a network. Set it to the chain identifier of the network (the hash of its genesis file).`,
    );
  }
  return normalised;
}
