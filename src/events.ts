/**
 * WebSocket event subscription transport.
 *
 * The enclave exposes a push channel at wss://<host>/events with the same
 * pinned TLS identity as the HTTP surface. Chain events, balance updates,
 * and transaction finalisation notifications arrive here.
 */

import type { ChainEvent, ChainEventKind, SubscriptionHandle } from './types.js';
import { CerebralError, CerebralErrorCode } from './errors.js';

export interface EventsTransportOptions {
  eventsUrl: string;
  enclaveCertFingerprint?: string;
}

export type EventHandler<T = unknown> = (event: ChainEvent<T>) => void;

export class EventsTransport {
  private readonly options: EventsTransportOptions;

  constructor(options: EventsTransportOptions) {
    this.options = options;
  }

  /**
   * Subscribe to a stream of chain events.
   *
   * TODO: M19. Implement WebSocket client with auto-reconnect,
   * backpressure-aware delivery, and event filtering by kind.
   */
  async subscribe<T>(
    _kind: ChainEventKind,
    _handler: EventHandler<T>,
  ): Promise<SubscriptionHandle> {
    throw new CerebralError(
      CerebralErrorCode.EnclaveUnreachable,
      'EventsTransport.subscribe() is not implemented yet (scheduled for M19).',
    );
  }

  /** URL configured for this transport. */
  get eventsUrl(): string {
    return this.options.eventsUrl;
  }
}
