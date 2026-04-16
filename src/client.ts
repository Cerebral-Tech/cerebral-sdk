/**
 * CerebralClient: the primary entry point for third-party fintech apps.
 *
 * The client connects to a local enclave over loopback TLS (see ADR-002)
 * and exposes a typed API for signing, submitting, and subscribing.
 *
 * Private keys never leave the enclave. The SDK only requests signed
 * operations; it does not hold, cache, or export key material.
 */

import { RpcTransport } from './rpc.js';
import { EventsTransport, type EventHandler } from './events.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type {
  CerebralClientOptions,
  Address,
  Balance,
  SignPayload,
  SignedPayload,
  Transaction,
  TransactionReceipt,
  SubscriptionHandle,
  ChainEventKind,
} from './types.js';

const DEFAULT_BASE_URL = 'https://127.0.0.1:8443';
const DEFAULT_EVENTS_URL = 'wss://127.0.0.1:8443/events';
const DEFAULT_TIMEOUT_MS = 10_000;

export class CerebralClient {
  private readonly rpc: RpcTransport;
  private readonly events: EventsTransport;

  constructor(options: CerebralClientOptions = {}) {
    const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    const eventsUrl = options.eventsUrl ?? DEFAULT_EVENTS_URL;
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.rpc = new RpcTransport({
      baseUrl,
      enclaveCertFingerprint: options.enclaveCertFingerprint,
      requestTimeoutMs,
    });
    this.events = new EventsTransport({
      eventsUrl,
      enclaveCertFingerprint: options.enclaveCertFingerprint,
    });
  }

  /**
   * Ask the enclave to sign a payload. The private key stays in the enclave;
   * only the signature and the signer's public address return.
   *
   * TODO: M19.
   */
  async sign(_payload: SignPayload): Promise<SignedPayload> {
    throw new CerebralError(
      CerebralErrorCode.EnclaveUnreachable,
      'CerebralClient.sign() is not implemented yet (scheduled for M19).',
    );
  }

  /**
   * Submit a signed transaction to the enclave for propagation to the chain.
   *
   * TODO: M19.
   */
  async submitTx(_tx: Transaction): Promise<TransactionReceipt> {
    throw new CerebralError(
      CerebralErrorCode.EnclaveUnreachable,
      'CerebralClient.submitTx() is not implemented yet (scheduled for M19).',
    );
  }

  /**
   * Read an account balance via the enclave's cached view of chain state.
   *
   * TODO: M19.
   */
  async getBalance(_address: Address): Promise<Balance> {
    throw new CerebralError(
      CerebralErrorCode.EnclaveUnreachable,
      'CerebralClient.getBalance() is not implemented yet (scheduled for M19).',
    );
  }

  /**
   * Subscribe to a stream of chain events over the WebSocket push channel.
   *
   * TODO: M19.
   */
  async subscribe<T>(
    kind: ChainEventKind,
    handler: EventHandler<T>,
  ): Promise<SubscriptionHandle> {
    return this.events.subscribe<T>(kind, handler);
  }

  /** Inspect the configured RPC base URL (useful for diagnostics). */
  get rpcBaseUrl(): string {
    return this.rpc.baseUrl;
  }

  /** Inspect the configured events URL (useful for diagnostics). */
  get eventsUrl(): string {
    return this.events.eventsUrl;
  }
}
