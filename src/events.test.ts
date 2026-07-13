import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventsTransport } from './events.js';
import { CerebralErrorCode } from './errors.js';
import { FakeWebSocket } from './test-helpers.js';
import type { ChainEvent } from './types.js';

function newTransport(): EventsTransport {
  return new EventsTransport({
    eventsUrl: 'wss://127.0.0.1:8443/events',
    webSocketFactory: (url) => new FakeWebSocket(url),
  });
}

beforeEach(() => {
  FakeWebSocket.reset();
});

describe('EventsTransport', () => {
  it('opens one socket and sends a subscribe frame once open', async () => {
    const transport = newTransport();
    await transport.subscribe('block.committed', () => {});
    const socket = FakeWebSocket.latest();
    socket.open();
    expect(socket.sentFrames()).toEqual([{ op: 'subscribe', kind: 'block.committed' }]);
  });

  it('delivers only events whose kind matches the subscription', async () => {
    const transport = newTransport();
    const received: ChainEvent[] = [];
    await transport.subscribe('block.committed', (event) => received.push(event));
    const socket = FakeWebSocket.latest();
    socket.open();

    socket.emit({ kind: 'block.committed', height: 5, data: { hash: 'ab' } });
    socket.emit({ kind: 'tx.accepted', data: { txHash: 'cd' } });

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ kind: 'block.committed', height: 5, data: { hash: 'ab' } });
  });

  it('multiplexes multiple kinds over one socket', async () => {
    const transport = newTransport();
    const blocks: ChainEvent[] = [];
    const txs: ChainEvent[] = [];
    await transport.subscribe('block.committed', (event) => blocks.push(event));
    await transport.subscribe('tx.finalised', (event) => txs.push(event));
    const socket = FakeWebSocket.latest();
    socket.open();

    socket.emit({ kind: 'block.committed', data: 1 });
    socket.emit({ kind: 'tx.finalised', data: 2 });

    expect(blocks).toHaveLength(1);
    expect(txs).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('stops delivery and sends an unsubscribe frame after close()', async () => {
    const transport = newTransport();
    const received: ChainEvent[] = [];
    const handle = await transport.subscribe('block.committed', (event) => received.push(event));
    const socket = FakeWebSocket.latest();
    socket.open();
    await handle.close();

    expect(socket.sentFrames()).toContainEqual({ op: 'unsubscribe', kind: 'block.committed' });
    socket.emit({ kind: 'block.committed', data: 1 });
    expect(received).toHaveLength(0);
  });

  it('ignores malformed frames without throwing', async () => {
    const transport = newTransport();
    const received: ChainEvent[] = [];
    await transport.subscribe('block.committed', (event) => received.push(event));
    const socket = FakeWebSocket.latest();
    socket.open();

    socket.emit('not json');
    socket.emit({ noKind: true });
    expect(received).toHaveLength(0);
  });

  it('reconnects after a drop and re-sends the subscribe frame', async () => {
    vi.useFakeTimers();
    try {
      const transport = newTransport();
      await transport.subscribe('block.committed', () => {});
      const first = FakeWebSocket.latest();
      first.open();
      expect(FakeWebSocket.instances).toHaveLength(1);

      first.drop();
      // First reconnect backoff is 500ms.
      vi.advanceTimersByTime(500);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const second = FakeWebSocket.latest();
      second.open();
      expect(second.sentFrames()).toEqual([{ op: 'subscribe', kind: 'block.committed' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports subscription_lost after the reconnect budget is exhausted', async () => {
    vi.useFakeTimers();
    try {
      const transport = newTransport();
      const errors: unknown[] = [];
      await transport.subscribe('block.committed', () => {}, { onError: (error) => errors.push(error) });
      FakeWebSocket.latest().open();

      // Drive five failed reconnects, each dropping immediately after creation.
      for (let attempt = 0; attempt < 6; attempt++) {
        FakeWebSocket.latest().drop();
        vi.advanceTimersByTime(8_000);
      }
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: CerebralErrorCode.SubscriptionLost });
    } finally {
      vi.useRealTimers();
    }
  });
});

afterEach(() => {
  FakeWebSocket.reset();
});
