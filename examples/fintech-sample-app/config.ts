/**
 * Network configuration for the sample app.
 *
 * Set CEREBRAL_CHAIN_ID to the chain identifier your network operator
 * publishes: 64 hex characters, the hash of the network's genesis file. Leave
 * it undefined to read the identifier from the node instead, which needs a
 * node that reports `chain_id` in `GET /v1/chain/status`.
 *
 * There is no default on purpose. A transaction signed for the wrong chain is
 * refused by the node, and the SDK refuses an all-zero placeholder.
 */
export const CEREBRAL_CHAIN_ID: string | undefined = undefined;
