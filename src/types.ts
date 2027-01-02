/**
 * Shared type definitions for the Cerebral SDK.
 *
 * Wire formats are documented in cerebral-node ADR-009 (dual-protocol IPC).
 * The transaction encoding mirrors `cerebral-state::SignedTx` (cerebral-node
 * ADR-011) and is treated as a public format (see ADR-001).
 */

import { HashTag } from './hash.js';

/** Hex-encoded byte string, lower-case, no `0x` prefix. */
export type Hex = string;

/**
 * Cerebral account address: the encoded account in hex, its scheme byte then
 * its key. A scheme 0 (Ed25519) account is 66 characters, `00` first, and a
 * scheme 1 (ECDSA P-256) account 68, `01` first, with the key in compressed
 * form. This is what the node's interface version 5 takes and returns.
 */
export type Address = Hex;

/**
 * Chain identifier of a Cerebral network: 32 bytes, hex-encoded.
 *
 * It is the hash of the network's genesis file under `cerebral:genesis:v1`.
 * `cerebral-validator genesis build` prints it when it builds the file, and
 * the node prints it when it starts with `serve --genesis`. Every transaction
 * binds it, so a transaction signed for one network fails on another.
 */
export type ChainId = Hex;

/**
 * A balance in the smallest unit, held as a decimal string.
 *
 * Balances are `u128` on the node and can exceed the range JavaScript numbers
 * represent exactly, so they cross the SDK boundary as strings. Convert with
 * `BigInt(balance)` when you need arithmetic.
 */
export type Balance = string;

/**
 * Domain-separation tags understood by the Cerebral enclave and node.
 *
 * Every signature is produced over `SHA-256(tag || 0x00 || bytes)` so a
 * signature made for one protocol cannot be replayed against another. Values
 * mirror the tags defined in `cerebral-crypto` on the node side.
 */
export const DomainTag = {
  /**
   * Signed transactions of every kind (cerebral-node ADR-011). The signed
   * digest is also the transaction id. Replaces `cerebral:transfer:v1`, which
   * the node no longer accepts.
   */
  Transaction: HashTag.Transaction,
} as const;

/** A domain-separation tag value. See {@link DomainTag}. */
export type DomainTag = (typeof DomainTag)[keyof typeof DomainTag];

/**
 * Minimal response shape the SDK consumes from a {@link FetchLike}.
 *
 * The runtime global `fetch` returns a `Response`, which satisfies this shape
 * structurally, so no adapter is needed for the default path.
 */
export interface HttpResponse {
  /** True for a 2xx status. */
  readonly ok: boolean;
  /** Numeric HTTP status code. */
  readonly status: number;
  /** Resolve the response body as text. */
  text(): Promise<string>;
}

/** Minimal request options the SDK passes to a {@link FetchLike}. */
export interface HttpRequestInit {
  /** HTTP method. Defaults to GET when omitted. */
  method?: string;
  /** Request headers as a flat map. */
  headers?: Record<string, string>;
  /** Request body, already serialised to a string. */
  body?: string;
  /** Abort signal used to enforce the request timeout. */
  signal?: AbortSignal;
}

/**
 * Injectable HTTP function. Defaults to the runtime global `fetch`.
 *
 * Supply a TLS-pinning-capable implementation in production so the pinned
 * enclave certificate fingerprint (ADR-002) is actually enforced. The portable
 * global `fetch` cannot pin a certificate on its own.
 */
export type FetchLike = (url: string, init?: HttpRequestInit) => Promise<HttpResponse>;

/**
 * Minimal WebSocket surface the events transport drives.
 *
 * Both the runtime global `WebSocket` and a test double satisfy this shape. In
 * production, build the socket with certificate pinning so the events channel
 * shares the enclave identity pin used by the HTTP channel (ADR-002).
 */
export interface WebSocketLike {
  /** Send a text frame. */
  send(data: string): void;
  /** Close the socket. */
  close(code?: number, reason?: string): void;
  /** Current ready state; `1` means open. */
  readonly readyState: number;
  /** Fires once the socket is open. */
  onopen: ((event: unknown) => void) | null;
  /** Fires for each inbound frame; `event.data` holds the payload. */
  onmessage: ((event: { data: unknown }) => void) | null;
  /** Fires when the socket closes. */
  onclose: ((event: unknown) => void) | null;
  /** Fires on a transport error. */
  onerror: ((event: unknown) => void) | null;
}

/** Builds a {@link WebSocketLike} for a given URL. Defaults to the global `WebSocket`. */
export type WebSocketFactory = (url: string) => WebSocketLike;

/** Options passed when constructing a {@link import('./client.js').CerebralClient}. */
export interface CerebralClientOptions {
  /**
   * Loopback base URL for the enclave HTTP endpoint. Defaults to
   * `https://127.0.0.1:8443`.
   */
  baseUrl?: string;
  /**
   * Loopback WebSocket URL for chain event subscriptions. Defaults to the
   * `wss://` form of `baseUrl` with the `/events` path.
   */
  eventsUrl?: string;
  /**
   * Pinned enclave TLS certificate fingerprint (hex SHA-256).
   *
   * Threaded to the HTTP and WebSocket transports so a pinning-capable `fetch`
   * or `webSocketFactory` can enforce it. The portable defaults record the
   * fingerprint but cannot pin on their own; see ADR-002.
   */
  enclaveCertFingerprint?: Hex;
  /** Per-request timeout in milliseconds. Defaults to 10000. */
  requestTimeoutMs?: number;
  /**
   * Chain identifier of the network this client signs for (see {@link ChainId}).
   *
   * Required before any transfer is signed: the transaction binds it, and a
   * node of another network refuses the transaction with `wrong_chain`. Reads
   * work without it. Take it from the network's operator. A node reports its
   * own, which {@link import('./client.js').CerebralClient.fromNode} compares
   * with this value.
   */
  chainId?: ChainId;
  /**
   * Supplies the platform attestation for the signed handshake (ADR-003).
   *
   * Required before any signing operation. Without it, {@link SignPayload}
   * signing fails with {@link import('./errors.js').CerebralErrorCode.PlatformUnsupported}.
   */
  attestation?: AttestationProvider;
  /** Override the HTTP function. Defaults to the runtime global `fetch`. */
  fetch?: FetchLike;
  /** Override the WebSocket factory. Defaults to the runtime global `WebSocket`. */
  webSocketFactory?: WebSocketFactory;
}

/**
 * A payload the caller asks the enclave to sign. The private key never leaves the enclave.
 *
 * The enclave signing contract, which the node verifies (cerebral-node
 * `cerebral_crypto::sign_under_tag`):
 *
 * 1. `digest = SHA-256(utf8(domain) || 0x00 || bytes)`, 32 bytes.
 * 2. For a scheme 0 account, `signature = Ed25519.sign(privateKey, digest)`:
 *    pure Ed25519 (RFC 8032) with the 32-byte digest as the message. It is not
 *    Ed25519ph.
 * 3. For a scheme 1 account, `signature` is ECDSA P-256 with SHA-256 over the
 *    digest as the message, so the curve operation takes `SHA-256(digest)`
 *    (`SHA256withECDSA` on Android, `.ecdsaSignatureMessageX962SHA256` on
 *    iOS). It is `r` then `s`, 32 bytes each, big-endian, with `s` at most half
 *    the group order. A keystore returns DER and either `s`, so the enclave
 *    converts both.
 *
 * It does not sign `domain || bytes` directly. For a
 * transaction the digest is the transaction id, and
 * {@link import('./client.js').CerebralClient.signTransfer} verifies the
 * returned signature over it before returning.
 */
export interface SignPayload {
  /** Domain-separation tag hashed in front of the bytes. See {@link DomainTag}. */
  domain: DomainTag;
  /** The bytes to sign, hex-encoded: a transaction's, as `encodeTransaction` writes them. The enclave hashes them under `domain` and signs the digest. */
  bytes: Hex;
}

/** Result of a signing operation. The private key never leaves the enclave. */
export interface SignedPayload {
  /** Signer address: the account of the enclave-held private key, see {@link Address}. */
  signer: Address;
  /** The signature under the scheme of `signer`, 64 bytes hex-encoded. */
  signature: Hex;
}

/**
 * An unsigned transfer intent. The SDK signs it as an `InstantPayment`
 * (cerebral-node ADR-011, kind 0x01), final at commit.
 *
 * `nonce` must equal the sender's current account nonce exactly. Read it with
 * {@link import('./client.js').CerebralClient.getAccount}.
 */
export interface TransferIntent {
  /** Sender address. Must match the enclave key that signs the transfer. */
  from: Address;
  /** Recipient address. Must differ from `from`. */
  to: Address;
  /** Amount in the smallest unit, as a decimal string. Must be greater than 0. */
  amount: Balance;
  /** Sender nonce this transfer is valid at. Must equal the account's current nonce. */
  nonce: number | bigint;
  /**
   * Optional 32-byte payment reference, hex: one that `randomReference()` or
   * `saltedReference(text)` made in this process, and no other. Defaults to all
   * zero, the value for none. The reference of `saltedReference(text)` binds an
   * invoice number without publishing it.
   */
  reference?: Hex;
}

/**
 * A transfer the enclave has signed, ready to submit.
 *
 * `raw` is the hex-encoded signed transaction the node accepts (222 bytes for
 * an `InstantPayment`, and one more for each scheme 1 account). It is derived from public transfer fields plus the
 * enclave signature and holds no private key material.
 */
export interface SignedTransaction {
  /** Chain identifier the transaction is bound to. */
  chainId: ChainId;
  /** Sender address. */
  from: Address;
  /** Recipient address. */
  to: Address;
  /** Amount in the smallest unit, as a decimal string. */
  amount: Balance;
  /** Sender nonce. */
  nonce: bigint;
  /** 32-byte payment reference, hex; all zero for none. */
  reference: Hex;
  /** Signer address returned by the enclave. Equals `from` for a valid transfer. */
  signer: Address;
  /** Signature of the signer over the transaction digest under `cerebral:tx:v2`, hex-encoded. */
  signature: Hex;
  /** Transaction id: the digest the enclave signed, hex-encoded. */
  txId: Hex;
  /** Hex-encoded signed transaction, ready for submission. */
  raw: Hex;
}

/**
 * Receipt returned after submitting a transaction.
 *
 * `accepted` reflects whether the node admitted the transfer into its mempool.
 * A rejected transfer returns `accepted: false` with a `reason` code such as
 * `nonce_too_low` or `mempool_full`; it does not throw.
 */
export interface TransactionReceipt {
  /** Whether the node admitted the transfer into its mempool. */
  accepted: boolean;
  /** Mempool size reported by the node after an accepted insert. */
  mempoolSize?: number;
  /** Machine-readable rejection reason when `accepted` is false. */
  reason?: string;
  /** Human-readable rejection detail when `accepted` is false. */
  detail?: string;
}

/** Current chain view reported by the node. */
export interface ChainStatus {
  /**
   * Chain identifier the node runs, 64 lowercase hex characters. Present when
   * the node reports it (cerebral-node builds that carry `chain_id` in
   * `GET /v1/chain/status`); read it validated with
   * {@link import('./client.js').CerebralClient.getChainId}.
   */
  chainId?: ChainId;
  /** Current committed height. 0 at genesis. */
  height: number;
  /** Hex-encoded head block hash. */
  headHash: Hex;
  /** Hex-encoded ledger root hash. */
  rootHash: Hex;
  /** Number of pending transfers in the mempool. */
  mempoolSize: number;
}

/** Account view reported by the node. Unknown accounts return zeroed fields with `exists: false`. */
export interface AccountView {
  /** The queried account address, echoed back. */
  address: Address;
  /** Current spendable balance in the smallest unit, as a decimal string. */
  balance: Balance;
  /** Next expected nonce for this account's transfers. */
  nonce: number;
  /** Whether the account has ever been funded. */
  exists: boolean;
}

/** Kinds of chain events a subscriber may receive. */
export type ChainEventKind =
  | 'block.committed'
  | 'tx.accepted'
  | 'tx.finalised'
  | 'account.balance';

/** Generic event envelope for chain subscriptions. */
export interface ChainEvent<T = unknown> {
  /** Event kind this envelope carries. */
  kind: ChainEventKind;
  /** Block height associated with the event, when applicable. */
  height?: number;
  /** Event payload, shaped per `kind`. */
  data: T;
}

/** Options for a single subscription. */
export interface SubscribeOptions {
  /**
   * Invoked when the subscription is permanently lost after reconnect attempts
   * are exhausted. Receives a {@link import('./errors.js').CerebralError} with
   * code `subscription_lost`.
   */
  onError?: (error: unknown) => void;
}

/** Handle returned by `subscribe()`. Call `close()` to unsubscribe. */
export interface SubscriptionHandle {
  /** Stop delivering events for this subscription and release its resources. */
  close(): Promise<void>;
}

/**
 * A platform-signed identity attestation the enclave verifies during the
 * signed handshake (ADR-003).
 */
export interface AppAttestation {
  /** Platform the attestation was produced on. */
  platform: 'android' | 'ios';
  /**
   * Opaque platform attestation payload bound to the handshake challenge. On
   * Android this is the Play Integrity token; on iOS the App Attest assertion.
   * Encoded as the enclave expects (base64 or hex).
   */
  payload: string;
}

/**
 * Supplies a fresh platform attestation for the signed handshake (ADR-003).
 *
 * The host app implements this against the platform APIs. The SDK never
 * fabricates an attestation; it only relays what this provider returns.
 */
export interface AttestationProvider {
  /**
   * Produce a platform attestation bound to the enclave's handshake challenge.
   *
   * @param challenge Hex-encoded challenge bytes issued by the enclave.
   * @returns The platform attestation to send back to the enclave.
   */
  getAttestation(challenge: Hex): Promise<AppAttestation>;
}

/** A capability scope an app may be granted by the enclave (ADR-003). */
export type CapabilityScope = 'sign' | 'submitTx' | 'getBalance' | `subscribe:${ChainEventKind}`;

/**
 * Short-lived capability token issued by the enclave after a successful
 * handshake. Held in memory only and never persisted.
 */
export interface CapabilityToken {
  /** Opaque bearer token attached to subsequent enclave requests. */
  token: string;
  /** Scopes this token authorises. */
  scopes: CapabilityScope[];
  /** Epoch milliseconds after which the token is no longer valid. */
  expiresAt: number;
}
