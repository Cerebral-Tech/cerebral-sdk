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

/**
 * The account this app sends from and the account it pays, each 64 hex
 * characters (the Ed25519 public key of the account). A real app takes the
 * sender from enrollment and the recipient from the user.
 *
 * There are no defaults on purpose. Nobody can sign for a placeholder such as
 * all zeros, so funds sent there are lost, and a sender nobody holds the key
 * for cannot send. While either is unset or fails `checkReceivingAddress`, the
 * app shows the error and keeps the send button disabled.
 */
export const CEREBRAL_SENDER_ADDRESS: string | undefined = undefined;
export const CEREBRAL_RECIPIENT_ADDRESS: string | undefined = undefined;
