/**
 * Shared test doubles for the SDK test suite.
 *
 * Not part of the published package: the tsup build only bundles the graph
 * reachable from `index.ts`, and this file is imported solely by `*.test.ts`.
 */

import type { FetchLike, HttpRequestInit, HttpResponse, WebSocketLike } from './types.js';

/** Build an {@link HttpResponse} from a status and a JSON-serialisable body. */
export function httpResponse(status: number, body: unknown): HttpResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

/** A recorded HTTP request, captured by {@link fakeFetch}. */
export interface RecordedRequest {
  url: string;
  method: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/** Handler that maps a recorded request to a response. */
export type FetchHandler = (request: RecordedRequest) => HttpResponse | Promise<HttpResponse>;

/** Build a {@link FetchLike} that routes through `handler` and records every call. */
export function fakeFetch(handler: FetchHandler): { fetch: FetchLike; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fetch: FetchLike = async (url: string, init?: HttpRequestInit) => {
    const request: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : undefined,
      headers: init?.headers,
    };
    calls.push(request);
    return handler(request);
  };
  return { fetch, calls };
}

/** Extract the JSON-RPC method name from a recorded `/rpc` request body. */
export function rpcMethod(request: RecordedRequest): string | undefined {
  const body = request.body as { method?: string } | undefined;
  return body?.method;
}

/**
 * A controllable WebSocket double.
 *
 * Tests drive it with {@link open}, {@link emit}, and {@link drop}, and inspect
 * {@link sent} to assert the control frames the transport wrote.
 */
export class FakeWebSocket implements WebSocketLike {
  /** Every instance created during a test, newest last. */
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  /** Text frames the transport sent. */
  readonly sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  /** Reset the static instance registry between tests. */
  static reset(): void {
    FakeWebSocket.instances = [];
  }

  /** The most recently created instance. */
  static latest(): FakeWebSocket {
    const last = FakeWebSocket.instances.at(-1);
    if (!last) {
      throw new Error('no FakeWebSocket has been created');
    }
    return last;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  /** Transition to open and fire `onopen`. */
  open(): void {
    this.readyState = 1;
    this.onopen?.(undefined);
  }

  /** Deliver a frame to `onmessage`, serialising objects to JSON text. */
  emit(frame: unknown): void {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }

  /** Fire `onclose` as if the peer dropped the connection. */
  drop(): void {
    this.readyState = 3;
    this.onclose?.(undefined);
  }

  /** Parsed view of the control frames the transport sent. */
  sentFrames(): Array<{ op: string; kind: string }> {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}
