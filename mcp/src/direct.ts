/**
 * The way to the gateway: one connection for each request, straight to the
 * address, by Node's own HTTP client.
 *
 * The runtime's `fetch` is not used, since with `NODE_USE_ENV_PROXY` it goes
 * through the proxy that the environment names, and connects to one that drops
 * its connections again without an end. An agent that is made here knows of no
 * proxy, and it keeps no connection open that would hold the process up.
 */

import * as http from 'node:http';
import * as https from 'node:https';
import type { GatewayFetch, GatewayResponse } from '@cerebral/sdk';

const plain = new http.Agent();
const secure = new https.Agent();

/** A `fetch` of the SDK's client. It follows no redirect: the client refuses an answer that is one. */
export const direct: GatewayFetch = (url, { method, headers, body, signal }) =>
  new Promise((done, fail) => {
    const options = { method, signal, headers: { ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) } };
    const take = (answer: http.IncomingMessage): void => done(responseOf(answer));
    const asked = url.startsWith('https:') ? https.request(url, { ...options, agent: secure }, take) : http.request(url, { ...options, agent: plain }, take);
    asked.on('error', fail);
    asked.end(body);
  });

function responseOf(answer: http.IncomingMessage): GatewayResponse {
  const chunks = answer[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
  return {
    status: answer.statusCode ?? 0,
    headers: { get: (name) => [answer.headers[name.toLowerCase()] ?? null].flat().join(', ') || null },
    async text() {
      const parts: Uint8Array[] = [];
      for await (const part of answer) parts.push(part as Uint8Array);
      return Buffer.concat(parts).toString('utf8');
    },
    // The client reads this one, and ends an answer that is too long.
    body: {
      getReader: () => ({
        async read() {
          const { done, value } = await chunks.next();
          return { done: done === true, value };
        },
        async cancel() {
          answer.destroy();
        },
      }),
    },
  };
}
