// A stub for A11's tests slice: the names and types this slice's tests use from genesis, each function
// throwing until A11's implementation slices land (the brief's rules 6 and 7).

import type { Network } from './block.js';
import type { ChainId } from './types.js';

function notBuilt(name: string, ..._inputs: unknown[]): Error {
  return new Error(`A11: ${name} is not built yet`);
}

/**
 * The networks {@link networkFromGenesis} returned, each frozen whole: the only
 * networks the block readers accept. Private to this module, which the package
 * does not export, so no code outside the package can add a network to it; a
 * second copy of the package in one process keeps its own.
 */
export const GENESIS_NETWORKS = new WeakSet<Network>();

/** Read a network from its `genesis.bin` and check that its hash is `chainId`, the chain identifier the app holds from its configuration or its operator. */
export function networkFromGenesis(genesisBin: Uint8Array, chainId: ChainId): Network {
  throw notBuilt('networkFromGenesis', genesisBin, chainId);
}
