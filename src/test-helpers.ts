/**
 * Shared test doubles for the SDK test suite.
 *
 * Not part of the published package: the tsup build only bundles the graph
 * reachable from `index.ts`, and this file is imported solely by `*.test.ts`.
 */

import { createECDH, createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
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

/**
 * Test-only Ed25519 over `node:crypto`. The SDK never signs; these stand in
 * for the enclave and for the node's verifier in tests.
 */

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Sign `message` with the Ed25519 secret key `seed` (32 bytes). */
export function ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  return new Uint8Array(nodeSign(null, message, key));
}

/** The Ed25519 public key of the secret key `seed`. */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
  return new Uint8Array(spki.subarray(spki.length - 32));
}

/** Verify an Ed25519 signature over `message` for the 32-byte public key. */
export function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, publicKey]), format: 'der', type: 'spki' });
  return nodeVerify(null, message, key, signature);
}

/** The order of the P-256 group. */
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/**
 * Test-only scheme 1 account over `node:crypto`: its address (`01` and the
 * compressed key, hex) and a signer as SignPayload asks one, ECDSA-SHA256 over
 * the digest with `r` then `s`, `s` in the low half. `scalar` is the secret key.
 */
export function p256Account(scalar: Uint8Array): { address: string; sign: (digest: Uint8Array) => Uint8Array } {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(scalar);
  const point = ecdh.getPublicKey();
  const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
  const key = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64(scalar), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) },
    format: 'jwk',
  });
  return {
    address: `01${ecdh.getPublicKey('hex', 'compressed')}`,
    sign: (digest) => {
      const signature = nodeSign('sha256', digest, { key, dsaEncoding: 'ieee-p1363' });
      const s = BigInt(`0x${signature.toString('hex', 32)}`);
      const low = s > P256_N / 2n ? P256_N - s : s;
      return new Uint8Array(Buffer.concat([signature.subarray(0, 32), Buffer.from(low.toString(16).padStart(64, '0'), 'hex')]));
    },
  };
}
