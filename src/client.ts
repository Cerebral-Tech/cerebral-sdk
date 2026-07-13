/**
 * CerebralClient: the primary entry point for third-party fintech apps.
 *
 * The client connects to a device-local enclave over loopback (ADR-002) and
 * exposes a typed API for reading chain state, signing, submitting transfers,
 * and subscribing to chain events.
 *
 * Private keys never leave the enclave. The SDK only requests signed operations
 * over the handshake-gated channel (ADR-003); it does not hold, cache, derive,
 * or export key material. The transfer path asks the enclave to sign the
 * canonical transfer bytes, then assembles a submittable transaction from the
 * public fields and the returned signature.
 */

import { canonicalTransferBytes, bytesToHex, encodeSignedTransfer, normaliseHex } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { EventsTransport, type EventHandler } from './events.js';
import { HandshakeManager, UnconfiguredAttestationProvider } from './handshake.js';
import { RpcTransport } from './rpc.js';
import { DomainTag } from './types.js';
import type {
  AccountView,
  Address,
  Balance,
  ChainEventKind,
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
 * const cerebral = new CerebralClient({ attestation: myAndroidProvider });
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

  /** @param options Connection, timeout, attestation, and transport overrides. */
  constructor(options: CerebralClientOptions = {}) {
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

  /**
   * Ask the enclave to sign a transfer, then assemble a submittable transaction.
   *
   * The SDK builds the canonical transfer bytes, asks the enclave to sign them
   * under {@link DomainTag.Transfer}, and confirms the returned signer matches
   * `intent.from`. No private-key material is handled at any step.
   *
   * @param intent The transfer to sign.
   * @returns A signed transaction whose `raw` field is ready for {@link submitTx}.
   * @throws {CerebralError} `invalid_argument` if the intent is malformed, or a signing error.
   */
  async signTransfer(intent: TransferIntent): Promise<SignedTransaction> {
    const from = normaliseAddress(intent.from, 'from');
    const to = normaliseAddress(intent.to, 'to');
    if (from === to) {
      throw CerebralError.invalidArgument('A transfer must have different from and to addresses.');
    }
    if (BigInt(assertDecimal(intent.amount, 'amount')) <= 0n) {
      throw CerebralError.invalidArgument('A transfer amount must be greater than 0.');
    }
    const normalisedIntent: TransferIntent = { from, to, amount: intent.amount, nonce: intent.nonce };

    // canonicalTransferBytes also range-checks amount and nonce.
    const canonical = canonicalTransferBytes(normalisedIntent);
    const signed = await this.sign({ domain: DomainTag.Transfer, bytes: bytesToHex(canonical) });

    if (signed.signer !== from) {
      throw new CerebralError(
        CerebralErrorCode.InvalidArgument,
        `The enclave signed with ${signed.signer}, which does not match the transfer's from address ${from}. Confirm the enclave holds the key for the sender account.`,
      );
    }

    const raw = bytesToHex(
      encodeSignedTransfer({ intent: normalisedIntent, signer: signed.signer, signature: signed.signature }),
    );
    return {
      from,
      to,
      amount: intent.amount,
      nonce: intent.nonce,
      signer: signed.signer,
      signature: signed.signature,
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
