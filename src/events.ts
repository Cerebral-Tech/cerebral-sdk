/**
 * WebSocket event-subscription transport (ADR-002).
 *
 * The enclave exposes a push channel at `wss://<host>/events` with the same
 * pinned TLS identity as the HTTP surface. Chain events, balance updates, and
 * finalisation notices arrive here. One socket multiplexes every active
 * subscription; the transport connects lazily on the first subscribe and closes
 * the socket once the last subscription is released.
 *
 * The subscribe and message framing is provisional: the enclave `/events`
 * protocol is specified in cerebral-node ADR-009, which is not yet ratified. The
 * frames are marked below so they can be aligned once the enclave lands.
 */

import { CerebralError, CerebralErrorCode } from './errors.js';
import type {
  ChainEvent,
  ChainEventKind,
  SubscribeOptions,
  SubscriptionHandle,
  WebSocketFactory,
  WebSocketLike,
} from './types.js';

/** Ready-state value that means the socket is open. */
const WS_OPEN = 1;
/** Maximum reconnect attempts before subscriptions are declared lost. */
const MAX_RECONNECT_ATTEMPTS = 5;
/** Base backoff between reconnect attempts, doubled each attempt and capped. */
const RECONNECT_BASE_MS = 500;
/** Upper bound on a single reconnect backoff. */
const RECONNECT_CAP_MS = 8_000;

/** Handler invoked for each event delivered to a subscription. */
export type EventHandler<T = unknown> = (event: ChainEvent<T>) => void;

/** Options for constructing an {@link EventsTransport}. */
export interface EventsTransportOptions {
  /** Loopback WebSocket URL for chain event subscriptions. */
  eventsUrl: string;
  /** Pinned enclave TLS certificate fingerprint (hex SHA-256), if configured. */
  enclaveCertFingerprint?: string;
  /** Factory that builds the underlying socket. */
  webSocketFactory: WebSocketFactory;
}

/** Internal record of one live subscription. */
interface Subscription {
  kind: ChainEventKind;
  handler: EventHandler;
  onError?: (error: unknown) => void;
  closed: boolean;
}

/**
 * Manages the WebSocket push channel and fans events out to subscribers.
 *
 * Instances are created by {@link import('./client.js').CerebralClient}; most
 * consumers do not construct this directly.
 */
export class EventsTransport {
  private readonly options: EventsTransportOptions;
  private socket: WebSocketLike | undefined;
  private readonly subscriptions = new Set<Subscription>();
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private closing = false;

  /** @param options Events URL, socket factory, and optional pin. */
  constructor(options: EventsTransportOptions) {
    this.options = options;
  }

  /** URL configured for this transport. */
  get eventsUrl(): string {
    return this.options.eventsUrl;
  }

  /**
   * Subscribe to a stream of chain events of a single kind.
   *
   * The first subscription opens the socket. The handler is invoked for every
   * inbound event whose kind matches. If the socket drops and cannot be
   * re-established within the reconnect budget, `options.onError` is invoked
   * with a {@link CerebralErrorCode.SubscriptionLost} error.
   *
   * @param kind    Event kind to receive.
   * @param handler Invoked for each matching event.
   * @param options Optional error callback.
   * @returns A handle whose `close()` cancels the subscription.
   */
  async subscribe<T>(
    kind: ChainEventKind,
    handler: EventHandler<T>,
    options: SubscribeOptions = {},
  ): Promise<SubscriptionHandle> {
    const subscription: Subscription = {
      kind,
      handler: handler as EventHandler,
      onError: options.onError,
      closed: false,
    };
    this.subscriptions.add(subscription);
    this.ensureSocket();
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.sendFrame({ op: 'subscribe', kind });
    }
    return {
      close: async () => {
        this.removeSubscription(subscription);
      },
    };
  }

  /** Close the socket and drop every subscription. Idempotent. */
  async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    for (const subscription of this.subscriptions) {
      subscription.closed = true;
    }
    this.subscriptions.clear();
    this.teardownSocket();
  }

  /** Open the socket if it is not already open or connecting. */
  private ensureSocket(): void {
    if (this.socket || this.closing) {
      return;
    }
    let socket: WebSocketLike;
    try {
      socket = this.options.webSocketFactory(this.options.eventsUrl);
    } catch (cause) {
      this.failAll(
        new CerebralError(
          CerebralErrorCode.SubscriptionLost,
          `Could not open the event channel at ${this.options.eventsUrl}. Supply a webSocketFactory in CerebralClientOptions if this runtime has no global WebSocket.`,
          { cause },
        ),
      );
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.reconnectAttempts = 0;
      for (const subscription of this.subscriptions) {
        this.sendFrame({ op: 'subscribe', kind: subscription.kind });
      }
    };
    socket.onmessage = (event) => {
      this.dispatch(event.data);
    };
    socket.onclose = () => {
      this.handleDrop();
    };
    socket.onerror = () => {
      this.handleDrop();
    };
  }

  /** Parse one inbound frame and deliver it to matching subscriptions. PROVISIONAL framing. */
  private dispatch(data: unknown): void {
    let parsed: unknown;
    try {
      parsed = typeof data === 'string' ? JSON.parse(data) : data;
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== 'object') {
      return;
    }
    const frame = parsed as { kind?: unknown; height?: unknown; data?: unknown };
    if (typeof frame.kind !== 'string') {
      return;
    }
    const event: ChainEvent = {
      kind: frame.kind as ChainEventKind,
      height: typeof frame.height === 'number' ? frame.height : undefined,
      data: frame.data,
    };
    for (const subscription of this.subscriptions) {
      if (!subscription.closed && subscription.kind === event.kind) {
        subscription.handler(event);
      }
    }
  }

  /** Remove one subscription and tear the socket down if it was the last. */
  private removeSubscription(subscription: Subscription): void {
    if (subscription.closed) {
      return;
    }
    subscription.closed = true;
    this.subscriptions.delete(subscription);
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.sendFrame({ op: 'unsubscribe', kind: subscription.kind });
    }
    if (this.subscriptions.size === 0) {
      this.closing = true;
      this.teardownSocket();
      this.closing = false;
    }
  }

  /** Handle a socket close or error by scheduling a reconnect, unless closing. */
  private handleDrop(): void {
    this.teardownSocket();
    if (this.closing || this.subscriptions.size === 0) {
      return;
    }
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.failAll(
        new CerebralError(
          CerebralErrorCode.SubscriptionLost,
          `The event channel at ${this.options.eventsUrl} dropped and could not be re-established after ${MAX_RECONNECT_ATTEMPTS} attempts.`,
        ),
      );
      return;
    }
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempts, RECONNECT_CAP_MS);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.ensureSocket();
    }, delay);
  }

  /** Detach handlers and close the current socket without scheduling a reconnect. */
  private teardownSocket(): void {
    const socket = this.socket;
    if (!socket) {
      return;
    }
    this.socket = undefined;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // A socket that is already closed throws on close; nothing to do.
    }
  }

  /** Deliver a terminal error to every subscription and clear them. */
  private failAll(error: CerebralError): void {
    const subscriptions = [...this.subscriptions];
    this.subscriptions.clear();
    for (const subscription of subscriptions) {
      subscription.closed = true;
      if (subscription.onError) {
        subscription.onError(error);
      }
    }
  }

  /** Send a JSON control frame if the socket is open. PROVISIONAL framing. */
  private sendFrame(frame: { op: 'subscribe' | 'unsubscribe'; kind: ChainEventKind }): void {
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.socket.send(JSON.stringify(frame));
    }
  }
}
