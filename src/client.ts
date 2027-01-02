/**
 * CerebralClient: the primary entry point for third-party fintech apps.
 *
 * The client connects to a device-local enclave over loopback (ADR-002) and
 * exposes a typed API for reading chain state, signing, submitting transfers,
 * and subscribing to chain events.
 *
 * Private keys never leave the enclave. The SDK only requests signed operations
 * over the handshake-gated channel (ADR-003); it does not hold, cache, derive,
 * or export key material. The transfer path builds the transaction bytes of
 * cerebral-node ADR-011 for the configured chain, asks the enclave to sign them
 * under `cerebral:tx:v2`, then assembles a submittable transaction from the
 * public fields and the returned signature.
 */

import { buildInstantPayment, checkBeforeSigning } from './build.js';
import { bytesToHex, hexToBytes, normaliseHex } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { EventsTransport, type EventHandler } from './events.js';
import { HandshakeManager, UnconfiguredAttestationProvider } from './handshake.js';
import { ZERO_CHAIN_ID, checkChainId, parseAccount } from './intent.js';
import { measure, measured, outcomeOf } from './measure.js';
import { NODE_REASONS } from './node.generated.js';
import { RpcTransport } from './rpc.js';
import { decodeTransaction, encodeTransaction, toSignedTransaction, verifySignedTx, type SignedTx } from './tx.js';
import { DomainTag } from './types.js';
import type {
  AccountView,
  Address,
  Balance,
  ChainEventKind,
  ChainId,
  ChainStatus,
  CerebralClientOptions,
  FetchLike,
  Hex,
  SignPayload,
  SignedPayload,
  SignedTransaction,
  SubscribeOptions,
  SubscriptionHandle,
  TransactionReceipt,
  TransferIntent,
  WebSocketFactory,
  WebSocketLike,
} from './types.js';

/** Default loopback HTTP base URL for the enclave. */
const DEFAULT_BASE_URL = 'https://127.0.0.1:8443';
/** Default loopback WebSocket URL for chain events. */
const DEFAULT_EVENTS_URL = 'wss://127.0.0.1:8443/events';
/** Default per-request timeout. */
const DEFAULT_TIMEOUT_MS = 10_000;
/** Enclave `/rpc` method that returns a signature for domain-tagged bytes. PROVISIONAL pending ADR-009. */
const SIGN_METHOD = 'enclave.sign';

/**
 * Typed client for a device-local Cerebral enclave.
 *
 * @example
 * ```typescript
 * const cerebral = new CerebralClient({ chainId: networkChainId, attestation: myAndroidProvider });
 * const status = await cerebral.getChainStatus();
 * const account = await cerebral.getAccount(myAddress);
 * const receipt = await cerebral.transfer({
 *   from: myAddress,
 *   to: recipient,
 *   amount: '1000000',
 *   nonce: account.nonce,
 * });
 * ```
 */
export class CerebralClient {
  private readonly rpc: RpcTransport;
  private readonly events: EventsTransport;
  private readonly handshake: HandshakeManager;
  private readonly configuredChainId: ChainId | undefined;

  /**
   * @param options Connection, chain, timeout, attestation, and transport overrides.
   * @throws {CerebralError} `invalid_argument` if `chainId` is set and is not 32 bytes of hex,
   *   or is all zero.
   */
  constructor(options: CerebralClientOptions = {}) {
    this.configuredChainId = options.chainId === undefined ? undefined : checkChainId(options.chainId, 'chainId');
    const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    const eventsUrl = options.eventsUrl ?? deriveEventsUrl(baseUrl) ?? DEFAULT_EVENTS_URL;
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.rpc = new RpcTransport({
      baseUrl,
      enclaveCertFingerprint: options.enclaveCertFingerprint,
      requestTimeoutMs,
      fetch: options.fetch ?? defaultFetch(),
    });
    this.events = new EventsTransport({
      eventsUrl,
      enclaveCertFingerprint: options.enclaveCertFingerprint,
      webSocketFactory: options.webSocketFactory ?? defaultWebSocketFactory(),
    });
    this.handshake = new HandshakeManager(
      this.rpc,
      options.attestation ?? new UnconfiguredAttestationProvider(),
    );
  }

  /**
   * Read the current chain status.
   *
   * @returns Height, head hash, root hash, and mempool size.
   * @throws {CerebralError} on transport failure, timeout, or an error response.
   */
  async getChainStatus(): Promise<ChainStatus> {
    return this.rpc.getChainStatus();
  }

  /**
   * Read an account's balance, nonce, and existence.
   *
   * @param address The account, see {@link Address}.
   * @returns The account view. Unknown accounts return zeroed fields with `exists: false`.
   * @throws {CerebralError} `invalid_argument` if the address is malformed, or on transport failure.
   */
  async getAccount(address: Address): Promise<AccountView> {
    const normalised = parseAccount(address, 'address');
    return this.rpc.getAccount(normalised);
  }

  /**
   * Read an account balance. Convenience over {@link getAccount}.
   *
   * @param address The account, see {@link Address}.
   * @returns The balance in the smallest unit, as a decimal string.
   * @throws {CerebralError} `invalid_argument` if the address is malformed, or on transport failure.
   */
  async getBalance(address: Address): Promise<Balance> {
    return (await this.getAccount(address)).balance;
  }

  /**
   * Ask the enclave to sign the bytes of a transaction.
   *
   * The private key stays in the enclave; only the signature and signer address
   * return. A capability token is obtained via the signed handshake (ADR-003)
   * before the request, and the handshake is retried once if the enclave
   * reports the token expired.
   *
   * However the transaction was made, by a builder or by hand, the client reads
   * it before the enclave sees it. It refuses one that names a receiver no key
   * can sign for, one whose reference is text, a padded value or one that the
   * node refuses, a name that no account can take, and one of a reserved kind.
   *
   * @param payload Domain tag plus the hex-encoded bytes to sign.
   * @returns The signer address and the signature.
   * @throws {CerebralError} `invalid_argument` for a domain that is none of {@link DomainTag}, for
   *   bytes that are no transaction, or for one that check refuses; `platform_unsupported` if no
   *   attestation provider is configured, `handshake_rejected` if the handshake fails, or
   *   `capability_denied` if the scope is refused.
   */
  async sign(payload: SignPayload): Promise<SignedPayload> {
    // Each is read once, so the enclave is asked for what the check saw, though the object changes while the handshake runs.
    const { domain } = payload;
    const bytes = normaliseHex(payload.bytes, 'bytes');
    measured('signing', () => checkPayload(domain, bytes));
    return this.withHandshakeRetry(async (token) => {
      const result = await this.rpc.call<SignedPayload>(
        SIGN_METHOD,
        { domain, bytes },
        { token },
      );
      if (!result || typeof result.signer !== 'string' || typeof result.signature !== 'string') {
        throw new CerebralError(
          CerebralErrorCode.EnclaveError,
          `The enclave returned an unexpected signing result. Expected a signer address and signature.`,
        );
      }
      return { signer: normaliseHex(result.signer, 'signer'), signature: normaliseHex(result.signature, 'signature') };
    });
  }

  /**
   * Read the chain identifier the node runs from `GET /v1/chain/status`.
   *
   * Compare it with a configured value, or use {@link CerebralClient.fromNode}
   * to build a client for the node's chain.
   *
   * @returns 64 lowercase hex characters.
   * @throws {CerebralError} `enclave_error` if the node does not report a
   *   chain identifier (builds before cerebral-node added `chain_id` to the
   *   status) or reports one that is not 32 bytes of lowercase hex, or on
   *   transport failure.
   */
  async getChainId(): Promise<ChainId> {
    const { chainId } = await this.rpc.getChainStatus();
    if (chainId === undefined) {
      throw new CerebralError(
        CerebralErrorCode.EnclaveError,
        'The node does not report chain_id in /v1/chain/status. It runs a build from before that field; set chainId in CerebralClientOptions from the network operator instead.',
      );
    }
    if (!CHAIN_ID_RE.test(chainId) || chainId === ZERO_CHAIN_ID) {
      throw new CerebralError(
        CerebralErrorCode.EnclaveError,
        `The node reported chain_id ${JSON.stringify(chainId.slice(0, 80))}, which is not 32 non-zero bytes of lowercase hex.`,
        { details: { detail: chainId.slice(0, 200) } },
      );
    }
    return chainId;
  }

  /**
   * Build a client for the chain the node reports.
   *
   * With `options.chainId` set, the node's chain identifier must equal it,
   * which catches a client pointed at the wrong network. Without it, the
   * client signs for whatever chain the node reports, so prefer a configured
   * value in production and use this form where the node is trusted to name
   * its network.
   *
   * @param options Client options; `chainId` is optional here.
   * @throws {CerebralError} `invalid_argument` if the node's chain differs from
   *   `options.chainId`, or any error of {@link getChainId}.
   */
  static async fromNode(options: CerebralClientOptions = {}): Promise<CerebralClient> {
    const probe = new CerebralClient({ ...options, chainId: undefined });
    let reported: ChainId;
    try {
      reported = await probe.getChainId();
    } finally {
      await probe.close();
    }
    if (options.chainId !== undefined) {
      const configured = checkChainId(options.chainId, 'chainId');
      if (configured !== reported) {
        throw CerebralError.invalidArgument(
          `The node runs chain ${reported}, but chainId is configured as ${configured}. Point the client at a node of the configured network, or correct the configuration.`,
        );
      }
    }
    return new CerebralClient({ ...options, chainId: reported });
  }

  /** The chain identifier this client signs for, if one was configured. */
  get chainId(): ChainId | undefined {
    return this.configuredChainId;
  }

  /**
   * Ask the enclave to sign a transfer, then assemble a submittable transaction.
   *
   * The SDK builds an `InstantPayment` (cerebral-node ADR-011, kind 0x01) for
   * the configured `chainId`, asks the enclave to sign its bytes under
   * {@link DomainTag.Transaction}, and confirms the returned signer matches
   * `intent.from`. No private-key material is handled at any step.
   *
   * @param intent The transfer to sign.
   * @returns A signed transaction whose `raw` field is ready for {@link submitTx}.
   * @throws {CerebralError} `invalid_argument` if no `chainId` is configured, if the intent is
   *   malformed, or a signing error.
   */
  async signTransfer(intent: TransferIntent): Promise<SignedTransaction> {
    const chainId = this.configuredChainId;
    if (chainId === undefined) {
      throw CerebralError.invalidArgument(
        'Set chainId in CerebralClientOptions before signing. It is the 32-byte chain identifier of the network (the hash of its genesis file), which the network operator publishes; a transaction without the right one is refused with wrong_chain.',
      );
    }
    const tx = buildInstantPayment(chainId, intent);
    const from = tx.signer;
    const signed = await this.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });

    if (signed.signer !== from) {
      throw new CerebralError(
        CerebralErrorCode.InvalidArgument,
        `The enclave signed with ${signed.signer}, which does not match the transfer's from address ${from}. Confirm the enclave holds the key for the sender account.`,
      );
    }

    // The enclave contract of SignPayload: a signature by `from`, under the
    // scheme of its account, over the transaction id. Anything else is refused before it can be submitted.
    const signedTx: SignedTx = { tx, signature: signed.signature };
    if (!verifySignedTx(signedTx)) {
      throw new CerebralError(
        CerebralErrorCode.SignatureInvalid,
        `The enclave returned a signature that does not verify for ${from} over the transaction id. The enclave must sign D = SHA-256(tag || 0x00 || bytes), not the raw bytes: for a 00 account with pure Ed25519 (not Ed25519ph), for a 01 account with ECDSA P-256 over SHA-256(D) with a low s; the transaction was not submitted.`,
        { details: { reason: 'enclave_signature_invalid' } },
      );
    }
    return toSignedTransaction(signedTx);
  }

  /**
   * Submit a signed transaction to the node for propagation.
   *
   * What came of it is counted under `node`: `accepted`, the node's reason code,
   * the SDK's error code when the node gave no reason, or `unknown_reason` for
   * anything else.
   *
   * @param signed What {@link signTransfer} returned, or any object whose `raw` is the hex of a
   *   signed transaction's bytes, of any kind (`encodeSignedTx`).
   * @returns A receipt. A business-rule rejection returns `accepted: false` with a reason.
   * @throws {CerebralError} on transport failure, timeout, or a malformed transaction. After a
   *   transport failure or a timeout the node may still have taken the transaction: look its id up
   *   before signing another.
   */
  async submitTx(signed: Pick<SignedTransaction, 'raw'>): Promise<TransactionReceipt> {
    try {
      const receipt = await this.rpc.submitRawTx(signed.raw);
      measure('node', receipt.accepted ? 'accepted' : nodeReason(receipt.reason));
      return receipt;
    } catch (error) {
      measure('node', failedSubmission(error));
      throw error;
    }
  }

  /**
   * Sign and submit a transfer in one step. Convenience over
   * {@link signTransfer} followed by {@link submitTx}. When this throws, the
   * caller holds neither the id nor the signed bytes, so a program that pays
   * for real calls the two itself and keeps what the first returned.
   *
   * @param intent The transfer to sign and submit.
   * @returns The submission receipt.
   * @throws {CerebralError} on validation, signing, or transport failure. After a transport failure
   *   the transfer may still go through: never call this again with a later nonce before the
   *   account shows whether it did.
   */
  async transfer(intent: TransferIntent): Promise<TransactionReceipt> {
    const signed = await this.signTransfer(intent);
    return this.submitTx(signed);
  }

  /**
   * Subscribe to a stream of chain events over the WebSocket push channel.
   *
   * @param kind    Event kind to receive.
   * @param handler Invoked for each matching event.
   * @param options Optional error callback for permanent subscription loss.
   * @returns A handle whose `close()` cancels the subscription.
   */
  async subscribe<T>(
    kind: ChainEventKind,
    handler: EventHandler<T>,
    options?: SubscribeOptions,
  ): Promise<SubscriptionHandle> {
    return this.events.subscribe<T>(kind, handler, options);
  }

  /** Close the event channel and release its socket. Idempotent. */
  async close(): Promise<void> {
    await this.events.close();
  }

  /** The configured RPC base URL (useful for diagnostics). */
  get rpcBaseUrl(): string {
    return this.rpc.baseUrl;
  }

  /** The configured events URL (useful for diagnostics). */
  get eventsUrl(): string {
    return this.events.eventsUrl;
  }

  /** Run an authenticated call, refreshing the token once if the enclave denies an expired capability. */
  private async withHandshakeRetry<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.handshake.ensureToken();
    try {
      return await fn(token.token);
    } catch (error) {
      if (isExpiredCapability(error)) {
        this.handshake.invalidate();
        const refreshed = await this.handshake.ensureToken();
        return fn(refreshed.token);
      }
      throw error;
    }
  }
}

/** Refuse what the enclave must not sign: bytes under any other domain, and a transaction that {@link checkBeforeSigning} refuses. */
function checkPayload(domain: DomainTag, bytes: Hex): void {
  if (domain !== DomainTag.Transaction) {
    throw new CerebralError(
      CerebralErrorCode.InvalidArgument,
      'domain must be DomainTag.Transaction: the client asks the enclave to sign only what it can check first.',
      { details: { reason: 'unknown_domain' } },
    );
  }
  checkBeforeSigning(decodeTransaction(hexToBytes(bytes)));
}

/** True when the enclave rejected a call because the capability token expired. */
function isExpiredCapability(error: unknown): boolean {
  if (!CerebralError.is(error) || error.code !== CerebralErrorCode.CapabilityDenied) {
    return false;
  }
  const reason = error.details?.reason ?? '';
  return reason === 'token_expired' || reason === 'expired';
}

const CHAIN_ID_RE = /^[0-9a-f]{64}$/;

/** The reason codes of the node's interface, the only text of a node that a count keeps. */
const KNOWN_REASONS: ReadonlySet<string | undefined> = new Set(NODE_REASONS);

/** The outcome a count keeps for a reason of the node: its code, and `unknown_reason` for any other text. */
function nodeReason(reason: string | undefined): string {
  return KNOWN_REASONS.has(reason) ? (reason as string) : 'unknown_reason';
}

/** The outcome a count keeps for a submission that threw. */
function failedSubmission(error: unknown): string {
  return CerebralError.is(error) && error.details?.reason === undefined ? error.code : nodeReason(outcomeOf(error));
}

/** Derive a `wss://.../events` URL from an HTTP base URL. Returns undefined if the base URL is unparseable. */
function deriveEventsUrl(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    url.pathname = '/events';
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Resolve the runtime global `fetch`, or throw an actionable error if absent. */
function defaultFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== 'function') {
    throw new CerebralError(
      CerebralErrorCode.PlatformUnsupported,
      'This runtime has no global fetch. Supply `fetch` in CerebralClientOptions (for example undici on older Node, or the React Native fetch).',
    );
  }
  return (url, init) => (candidate as FetchLike)(url, init);
}

/** Resolve a factory over the runtime global `WebSocket`, deferring the error to first use. */
function defaultWebSocketFactory(): WebSocketFactory {
  return (url: string): WebSocketLike => {
    const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
    if (typeof ctor !== 'function') {
      throw new CerebralError(
        CerebralErrorCode.PlatformUnsupported,
        'This runtime has no global WebSocket. Supply `webSocketFactory` in CerebralClientOptions (React Native provides WebSocket; on older Node pass the ws package).',
      );
    }
    const Ctor = ctor as new (url: string) => WebSocketLike;
    return new Ctor(url);
  };
}
