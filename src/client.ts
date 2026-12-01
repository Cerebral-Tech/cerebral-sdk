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

import { U128_MAX, U64_MAX, bytesToHex, fixedBytes, normaliseHex } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { EventsTransport, type EventHandler } from './events.js';
import { HandshakeManager, UnconfiguredAttestationProvider } from './handshake.js';
import { RpcTransport } from './rpc.js';
import { ZERO_REFERENCE, encodeSignedTx, encodeTransaction, transactionId, type Transaction } from './tx.js';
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
   * @throws {CerebralError} `invalid_argument` if `chainId` is set and is not 32 bytes of hex.
   */
  constructor(options: CerebralClientOptions = {}) {
    this.configuredChainId =
      options.chainId === undefined ? undefined : bytesToHex(fixedBytes(options.chainId, 32, 'chainId'));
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
   * @param address The 32-byte account address, hex-encoded.
   * @returns The account view. Unknown accounts return zeroed fields with `exists: false`.
   * @throws {CerebralError} `invalid_argument` if the address is malformed, or on transport failure.
   */
  async getAccount(address: Address): Promise<AccountView> {
    const normalised = normaliseAddress(address, 'address');
    return this.rpc.getAccount(normalised);
  }

  /**
   * Read an account balance. Convenience over {@link getAccount}.
   *
   * @param address The 32-byte account address, hex-encoded.
   * @returns The balance in the smallest unit, as a decimal string.
   * @throws {CerebralError} `invalid_argument` if the address is malformed, or on transport failure.
   */
  async getBalance(address: Address): Promise<Balance> {
    return (await this.getAccount(address)).balance;
  }

  /**
   * Ask the enclave to sign domain-tagged bytes.
   *
   * The private key stays in the enclave; only the signature and signer address
   * return. A capability token is obtained via the signed handshake (ADR-003)
   * before the request, and the handshake is retried once if the enclave
   * reports the token expired.
   *
   * @param payload Domain tag plus the hex-encoded bytes to sign.
   * @returns The signer address and the signature.
   * @throws {CerebralError} `platform_unsupported` if no attestation provider is configured,
   *   `handshake_rejected` if the handshake fails, or `capability_denied` if the scope is refused.
   */
  async sign(payload: SignPayload): Promise<SignedPayload> {
    const bytes = normaliseHex(payload.bytes, 'bytes');
    return this.withHandshakeRetry(async (token) => {
      const result = await this.rpc.call<SignedPayload>(
        SIGN_METHOD,
        { domain: payload.domain, bytes },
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
    const from = normaliseAddress(intent.from, 'from');
    const to = normaliseAddress(intent.to, 'to');
    if (from === to) {
      throw CerebralError.invalidArgument('A transfer must have different from and to addresses.');
    }
    const amount = parseBounded(assertDecimal(intent.amount, 'amount'), U128_MAX, 'amount');
    if (amount <= 0n) {
      throw CerebralError.invalidArgument('A transfer amount must be greater than 0.');
    }
    const nonce = parseNonce(intent.nonce);
    const reference =
      intent.reference === undefined ? ZERO_REFERENCE : bytesToHex(fixedBytes(intent.reference, 32, 'reference'));

    const tx: Transaction = {
      chainId,
      signer: from,
      nonce,
      body: { type: 'InstantPayment', to, amount, reference },
    };
    const signed = await this.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });

    if (signed.signer !== from) {
      throw new CerebralError(
        CerebralErrorCode.InvalidArgument,
        `The enclave signed with ${signed.signer}, which does not match the transfer's from address ${from}. Confirm the enclave holds the key for the sender account.`,
      );
    }

    // encodeSignedTx checks the signature is 64 bytes.
    const raw = bytesToHex(encodeSignedTx({ tx, signature: signed.signature }));
    return {
      chainId,
      from,
      to,
      amount: amount.toString(),
      nonce,
      reference,
      signer: signed.signer,
      signature: signed.signature,
      txId: transactionId(tx),
      raw,
    };
  }

  /**
   * Submit a signed transaction to the node for propagation.
   *
   * @param signed A transaction produced by {@link signTransfer}.
   * @returns A receipt. A business-rule rejection returns `accepted: false` with a reason.
   * @throws {CerebralError} on transport failure, timeout, or a malformed transaction.
   */
  async submitTx(signed: SignedTransaction): Promise<TransactionReceipt> {
    return this.rpc.submitRawTx(signed.raw);
  }

  /**
   * Sign and submit a transfer in one step. Convenience over
   * {@link signTransfer} followed by {@link submitTx}.
   *
   * @param intent The transfer to sign and submit.
   * @returns The submission receipt.
   * @throws {CerebralError} on validation, signing, or transport failure.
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

/** True when the enclave rejected a call because the capability token expired. */
function isExpiredCapability(error: unknown): boolean {
  if (!CerebralError.is(error) || error.code !== CerebralErrorCode.CapabilityDenied) {
    return false;
  }
  const reason = error.details?.reason ?? '';
  return reason === 'token_expired' || reason === 'expired';
}

/** Normalise and validate a 32-byte hex address. */
function normaliseAddress(address: Address, label: string): Address {
  const normalised = normaliseHex(address, label);
  if (normalised.length !== 64) {
    throw CerebralError.invalidArgument(
      `${label} must be a 32-byte hex string (64 hex digits); got ${normalised.length} digits.`,
    );
  }
  return normalised;
}

/** Assert a decimal-string amount and return it, for a pre-flight sign check. */
function assertDecimal(value: Balance, label: string): string {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw CerebralError.invalidArgument(
      `${label} must be a non-negative decimal integer string; got ${JSON.stringify(value)}.`,
    );
  }
  return value;
}

/** Parse a decimal string into a bigint no larger than `max`. */
function parseBounded(value: string, max: bigint, label: string): bigint {
  const parsed = BigInt(value);
  if (parsed > max) {
    throw CerebralError.invalidArgument(`${label} exceeds its maximum of ${max.toString()}.`);
  }
  return parsed;
}

/** Convert a nonce to a bigint, refusing non-integers and values outside u64. */
function parseNonce(nonce: number | bigint): bigint {
  if (typeof nonce === 'number') {
    if (!Number.isSafeInteger(nonce) || nonce < 0) {
      throw CerebralError.invalidArgument(
        `nonce must be a non-negative safe integer (pass a bigint above 2^53); got ${JSON.stringify(nonce)}.`,
      );
    }
    return BigInt(nonce);
  }
  if (typeof nonce !== 'bigint' || nonce < 0n || nonce > U64_MAX) {
    throw CerebralError.invalidArgument(`nonce must be between 0 and ${U64_MAX.toString()}.`);
  }
  return nonce;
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
