/** The server's own way to the gateway, against servers on this machine. */

import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTcp, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayClient } from '@cerebral/sdk';
import { readJson } from '../../src/gateway-helpers.js';
import { direct } from './direct.js';

const recording = readJson('recordings/gateway.json');
const status = recording.exchanges.find(({ name }: any) => name === 'status').text;
const open: Server[] = [];
afterEach(() => open.splice(0).forEach((server) => server.close()));

async function client(server: Server): Promise<GatewayClient> {
  open.push(server.listen(0, '127.0.0.1'));
  await once(server, 'listening');
  return new GatewayClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fetch: direct, readRetries: 2, retryBaseMs: 1, timeoutMs: 500 });
}
const http = (listener: RequestListener): Promise<GatewayClient> => client(createServer(listener));

describe('the way to the gateway', () => {
  it('reads an answer and sends bytes as they are', async () => {
    const bodies: string[] = [];
    const gateway = await http(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      if (request.method === 'POST') bodies.push(body);
      response.writeHead(request.method === 'POST' ? 202 : 200).end(request.method === 'POST' ? '{"status":"accepted","mempool_size":1}' : status);
    });
    expect((await gateway.getChainStatus()).chainId).toBe(recording.chainId);
    expect(await gateway.submitTransaction(recording.payment.raw)).toMatchObject({ waits: true });
    expect(bodies).toEqual([JSON.stringify({ tx: recording.payment.raw })]);
  });

  it('gives how long to wait', async () => {
    const gateway = await http((_, response) => response.writeHead(429, { 'retry-after': '60' }).end('{"reason":"rate_limited","detail":""}'));
    await expect(gateway.getChainStatus()).rejects.toMatchObject({ details: { reason: 'rate_limited', retryAfterMs: 60_000 } });
  });

  it('follows no redirect', async () => {
    const asked: Array<string | undefined> = [];
    const gateway = await http((request, response) => {
      asked.push(request.url);
      response.writeHead(307, { location: '/elsewhere' }).end();
    });
    await expect(gateway.getChainStatus()).rejects.toMatchObject({ code: 'bad_answer' });
    expect(asked).toEqual(['/v1/chain/status']);
  });

  it('makes one connection for each try when each is dropped', async () => {
    let connections = 0;
    const gateway = await client(
      createTcp((socket) => {
        connections += 1;
        socket.on('error', () => undefined).on('data', () => socket.destroy());
      }),
    );
    await expect(gateway.getChainStatus()).rejects.toMatchObject({ code: 'gateway_unreachable' });
    await new Promise((done) => setTimeout(done, 50));
    expect(connections).toBe(3);
  });

  it('ends an answer that is too long, or that stops in its middle', async () => {
    const long = await http((_, response) => response.writeHead(200).end('x'.repeat(5_000_000)));
    await expect(long.getChainStatus()).rejects.toMatchObject({ details: { reason: 'answer_too_large' } });
    const cut = await http((_, response) => {
      response.writeHead(200, { 'content-length': '100' }).write('{');
      setTimeout(() => response.destroy(), 5);
    });
    await expect(cut.getChainStatus()).rejects.toMatchObject({ code: 'gateway_unreachable' });
  });

  it('closes the connection when the time is over', async () => {
    let closed = 0;
    const gateway = await http((request) => void request.socket.on('close', () => (closed += 1)));
    await expect(gateway.submitTransaction(recording.payment.raw)).rejects.toMatchObject({ code: 'timeout' });
    await new Promise((done) => setTimeout(done, 50));
    expect(closed).toBe(1);
  });
});
