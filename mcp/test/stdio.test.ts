/**
 * The built server as a process, spoken to over stdio, before a gateway on this
 * machine that gives the recorded answers. Run by `npm test` of this package.
 */

import { deepEqual, doesNotMatch, equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTls } from 'node:https';
import { createServer as createTcp, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { REVISIONS, SERVER, served, type Connected } from './client.ts';

const recording = JSON.parse(readFileSync(new URL('../../recordings/gateway.json', import.meta.url), 'utf8'));
const exchange = (name: string): any => recording.exchanges.find((one: any) => one.name === name);
const { ann } = recording.accounts;
const KEY = '7e'.repeat(16) + '3c'.repeat(16); // a fixed test value

/** Everything that was asked of the gateway: the line of each request and its body. */
const asked: string[] = [];
const gateway = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  asked.push(`${request.method} ${request.url} ${body}`);
  const one = ['status', 'account', 'tx_not_found', 'submit_accepted'].map(exchange).find(({ path, method }) => path === request.url && method === request.method);
  response.writeHead(one?.status ?? 404, { 'content-type': 'application/json' }).end(one?.text ?? '{"reason":"not_found","detail":""}');
});
let env: Record<string, string> = {};
let port = 0;
before(async () => {
  await once(gateway.listen(0, '127.0.0.1'), 'listening');
  ({ port } = gateway.address() as AddressInfo);
  env = { CEREBRAL_GATEWAY_URL: `http://127.0.0.1:${port}`, CEREBRAL_MCP_SUBMIT: 'on' };
});
after(() => {
  gateway.close();
  gateway.closeAllConnections();
});

for (const revision of REVISIONS) {
  test(`serves a client of revision ${revision}`, async () => {
    const work = async ({ client, call }: Connected): Promise<void> => {
      equal(client.getNegotiatedProtocolVersion(), revision);
      const { tools } = await client.listTools();
      deepEqual(tools.map(({ name }) => name), ['get_chain_status', 'get_account', 'get_transaction', 'get_account_history', 'submit_signed_transaction']);
      ok(tools.every(({ outputSchema, annotations }) => outputSchema && annotations));
      match(client.getInstructions() ?? '', /data/);

      equal((await call('get_chain_status')).chainId, recording.chainId);
      equal((await call('get_account', { account: ann })).balance, JSON.parse(exchange('account').text).balance);
      equal((await call('get_transaction', { id: `tx:${recording.payment.id}` })).state, 'not_in_a_block');
      equal((await call('submit_signed_transaction', { signedTransaction: recording.payment.raw })).state, 'waits');
      equal((await call('get_account', { account: KEY })).error, 'maybe_private_key');
      // A tool that is not there is an error of the protocol, and its words repeat nothing.
      await rejects(call(KEY), (error: any) => {
        equal(error.code, -32602);
        match(error.message, /no such tool.*get_chain_status/i);
        doesNotMatch(String(error.message), new RegExp(KEY));
        return true;
      });
    };
    const { log } = await served(env, work, { revision });
    match(log(), /get_chain_status/);
    doesNotMatch(log(), new RegExp([ann, KEY, recording.payment.id, recording.payment.raw].join('|')));
  });
}

test('connects to nothing but the gateway, and what prints goes to stderr', async () => {
  // Reports each connection of the server's process, and prints as a careless dependency would.
  const spy = `import net from 'node:net';
const { connect } = net.Socket.prototype;
net.Socket.prototype.connect = function (...args) {
  const { host, port } = [args].flat(9)[0] ?? {};
  process.stderr.write('CONNECT ' + host + ':' + port + '\\n');
  return connect.apply(this, args);
};
setInterval(() => { console.log('NOISE'); console.info('NOISE'); console.debug('NOISE'); }, 20).unref();`;
  const work = async ({ call }: Connected): Promise<void> => {
    await call('get_account', { account: ann });
    await new Promise((done) => setTimeout(done, 100));
    await call('submit_signed_transaction', { signedTransaction: recording.payment.raw });
  };
  const { log } = await served(env, work, { node: ['--import', `data:text/javascript,${encodeURIComponent(spy)}`] });
  const connections = [...log().matchAll(/^CONNECT (.*)$/gm)].map(([, to]) => to);
  ok(connections.length > 0);
  deepEqual([...new Set(connections)], [`127.0.0.1:${port}`]);
  match(log(), /NOISE/);
});

/** Write lines to the server and end its input. */
async function raw(lines: string[], settings: Record<string, string>, args: string[] = []) {
  const child = spawn(process.execPath, [SERVER, ...args], { env: settings, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdin.on('error', () => undefined);
  const closed = once(child, 'close');
  child.stdin.write(lines.map((line) => `${line}\n`).join(''));
  if (lines.length > 0) await new Promise((done) => setTimeout(done, 700));
  child.stdin.end();
  const [code] = await closed;
  return { stdout, stderr, code };
}
const initialize = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

test('writes nothing but messages to stdout, repeats no input that does not read, and ends with its input', async () => {
  const { stdout, stderr, code } = await raw(
    [initialize, `{"key": "${KEY}"`, KEY, JSON.stringify({ [KEY]: 1 }), JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 7, arguments: KEY } }), JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })],
    env,
  );
  equal(code, 0);
  const messages = stdout.trimEnd().split('\n').map((line) => JSON.parse(line));
  ok(messages.every(({ jsonrpc }) => jsonrpc === '2.0'));
  deepEqual(messages.map(({ id }) => id).filter((id) => id === 1 || id === 3), [1, 3]);
  doesNotMatch(stdout + stderr, new RegExp(KEY.slice(0, 12)));
});

/** A server on this machine for one test, and its port. */
async function listening<S extends Server>(server: S, work: (port: number) => Promise<void>): Promise<void> {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  try {
    await work((server.address() as AddressInfo).port);
  } finally {
    server.close();
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
  }
}
const submitting = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'submit_signed_transaction', arguments: { signedTransaction: recording.payment.raw } } });
/** How long the server takes to end once its input has, with a submit under way. */
async function msToEnd(settings: Record<string, string>): Promise<number> {
  const child = spawn(process.execPath, [SERVER], { env: settings, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = once(child, 'close');
  child.stdin.write(`${initialize}\n${submitting}\n`);
  await new Promise((done) => setTimeout(done, 1000));
  const start = performance.now();
  child.stdin.end();
  const kill = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const [code] = await closed;
  clearTimeout(kill);
  equal(code, 0);
  return performance.now() - start;
}

test('ends soon after its input, also when the gateway never answers a submit or a read', async () => {
  const silent = (method: string): RequestListener => (request, response) => {
    if (request.method !== method) response.writeHead(200).end(exchange('status').text);
  };
  for (const method of ['POST', 'GET']) {
    await listening(createServer(silent(method)), async (at) => {
      const ms = await msToEnd({ ...env, CEREBRAL_GATEWAY_URL: `http://127.0.0.1:${at}` });
      ok(ms < 2_500, `${method}: ${ms} ms`);
    });
  }
});

test('goes on with a submit when nobody reads its log any more', async () => {
  const slow = createServer((request, response) => {
    request.resume();
    const text = exchange(request.method === 'POST' ? 'submit_accepted' : 'status').text;
    setTimeout(() => response.writeHead(request.method === 'POST' ? 202 : 200).end(text), request.method === 'POST' ? 1_000 : 0);
  });
  await listening(slow, async (at) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...env, CEREBRAL_GATEWAY_URL: `http://127.0.0.1:${at}` }, stdio: 'pipe' });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stdin.on('error', () => undefined);
    try {
      child.stdin.write(`${initialize}\n`);
      await new Promise((done) => setTimeout(done, 500));
      child.stderr.destroy();
      child.stdin.write(`${submitting}\n`);
      for (const id of [6, 7, 8]) {
        await new Promise((done) => setTimeout(done, 150));
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_chain_status', arguments: {} } })}\n`);
      }
      for (const end = Date.now() + 8_000; !/"id":5\b/.test(stdout) && child.exitCode === null && child.signalCode === null && Date.now() < end; ) await new Promise((done) => setTimeout(done, 50));
      const answered = stdout.trimEnd().split('\n').map((line) => JSON.parse(line)).find(({ id }) => id === 5);
      equal(answered?.result.structuredContent.state, 'waits');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

test('goes on for a client that asks what it speaks and then opens with a handshake', async () => {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stdin.on('error', () => undefined);
  const closed = once(child, 'close');
  const answered = (id: number): any => stdout.split('\n').slice(0, -1).map((line) => JSON.parse(line)).find((message) => message.id === id);
  const ask = async (id: number, message: string, ms = 5_000): Promise<any> => {
    child.stdin.write(`${message}\n`);
    for (const end = Date.now() + ms; !answered(id) && child.exitCode === null && Date.now() < end; ) await new Promise((done) => setTimeout(done, 20));
    return answered(id);
  };
  try {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': {},
    };
    ok((await ask(7, JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'server/discover', params: { _meta } })))?.result);
    equal((await ask(1, initialize))?.result?.protocolVersion, '2025-11-25');
    await new Promise((done) => setTimeout(done, 1_500));
    equal(child.exitCode, null);
    const { result } = await ask(8, JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_chain_status', arguments: {} } }));
    equal(result.structuredContent.chainId, recording.chainId);
  } finally {
    child.stdin.end();
    await closed;
  }
});

test('uses no proxy, whatever the environment says', async () => {
  let connections = 0;
  const proxy = createTcp((socket) => {
    connections += 1;
    socket.on('error', () => undefined).on('data', () => socket.destroy());
  });
  await listening(proxy, async (at) => {
    const address = `http://127.0.0.1:${at}`;
    const settings = { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: address, HTTPS_PROXY: address, http_proxy: address, https_proxy: address };
    await served(settings, async ({ call }) => {
      equal((await call('get_chain_status')).chainId, recording.chainId);
    });
    ok((await msToEnd(settings)) < 2_500);
  });
  equal(connections, 0);
});

test('makes one connection for each try when the gateway drops them all, and ends', async () => {
  let connections = 0;
  const dropping = createTcp((socket) => {
    connections += 1;
    socket.on('error', () => undefined).on('data', () => socket.destroy());
  });
  await listening(dropping, async (at) => {
    await served({ CEREBRAL_GATEWAY_URL: `http://127.0.0.1:${at}` }, async ({ call }) => {
      equal((await call('get_chain_status')).error, 'gateway_unreachable');
    });
  });
  equal(connections, 3);
});

test('speaks https to a gateway whose certificate holds, and to no other', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'cerebral-mcp-test.'));
  const [key, cert] = [join(folder, 'key.pem'), join(folder, 'cert.pem')];
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const secure = createTls({ key: readFileSync(key), cert: readFileSync(cert) }, (_, response) => void response.writeHead(200).end(exchange('status').text));
    await listening(secure, async (at) => {
      const settings = { CEREBRAL_GATEWAY_URL: `https://127.0.0.1:${at}` };
      await served({ ...settings, NODE_EXTRA_CA_CERTS: cert }, async ({ call }) => equal((await call('get_chain_status')).chainId, recording.chainId));
      await served(settings, async ({ call }) => equal((await call('get_chain_status')).error, 'gateway_unreachable'));
    });
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('does not start without its address, or with arguments, and says why on stderr alone', async () => {
  for (const [settings, args, why] of [
    [{}, [], /CEREBRAL_GATEWAY_URL/], [{ ...env, CEREBRAL_MCP_SUBMIT: 'yes' }, [], /CEREBRAL_MCP_SUBMIT/], [env, [KEY], /no arguments/],
  ] as const) {
    const { stdout, stderr, code } = await raw([], settings as Record<string, string>, [...args]);
    equal(code, 2);
    equal(stdout, '');
    match(stderr, why);
    doesNotMatch(stderr, new RegExp(KEY));
  }
});

test('submits nothing when that is not turned on', async () => {
  const { CEREBRAL_GATEWAY_URL = '' } = env;
  await served({ CEREBRAL_GATEWAY_URL }, async ({ call }) => {
    const before = asked.length;
    equal((await call('submit_signed_transaction', { signedTransaction: recording.payment.raw })).error, 'submit_off');
    equal(asked.length, before);
  });
});

test('gave the gateway no key in all of this', () => {
  ok(asked.length > 5);
  ok(asked.every((one) => !one.includes(KEY)));
});
