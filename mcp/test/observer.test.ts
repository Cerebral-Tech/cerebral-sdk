/** The observer in the built server, as a process: a real MCP client asks it over stdio, before a gateway over HTTP that replays a chain. */

import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SERVER, served, type Connected } from './client.ts';
import { ReplayChain, acct, seedAll } from './replay.ts';

const FAKE = fileURLToPath(new URL('./observer-server.ts', import.meta.url));
const chain = new ReplayChain();
const seeded = seedAll(chain);
/** How often the stream was opened. */
let streams = 0;
const gateway = createServer((request, response) => {
  const path = request.url ?? '';
  if (path === '/v1/events') {
    streams += 1;
    response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n');
    response.on('close', chain.listen((text) => void response.write(text)));
    return;
  }
  const said = chain.answer(path);
  if (said instanceof Error) return void response.destroy();
  response.writeHead(said.status, { 'content-type': 'application/json' }).end(said.text);
});
let env: Record<string, string> = {};
before(async () => {
  await once(gateway.listen(0, '127.0.0.1'), 'listening');
  env = { CEREBRAL_GATEWAY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, CEREBRAL_OBSERVER: 'on', CEREBRAL_OBSERVER_FROM: '1' };
});
after(() => {
  gateway.close();
  gateway.closeAllConnections();
});

/** Wait until the observer has judged every block. It reads at the pace of a follower. */
async function seen({ call }: Connected): Promise<void> {
  for (const end = Date.now() + 120_000; Date.now() < end; await new Promise((done) => setTimeout(done, 500))) {
    if ((await call('get_observer_status')).seenTo === chain.height) return;
  }
  throw new Error('the observer did not get there');
}

test('finds every seeded pattern, and answers in the words of an honest model', async () => {
  const work = async (server: Connected): Promise<void> => {
    const { client, call } = server;
    equal((await client.listTools()).tools.length, 8);
    await seen(server);
    const { findings, state } = await call('list_findings', { limit: 20 });
    equal(state, 'live');
    deepEqual(
      new Set(findings.map(({ pattern, role, account }: any) => [pattern, role, account].join())), new Set(seeded.map(({ pattern, role, account }) => [pattern, role, account].join())),
    );
    const answered = await call('ask_observer', { question: 'What was seen at this account?', account: acct(200) });
    deepEqual([answered.wordedBy, answered.refusedFor, answered.findings.length], ['model', null, 1]);
    match(answered.label, /centralised inference on a testnet, by one operator/i);
    match(answered.answer, new RegExp(answered.findings[0].id));
    ok(answered.cites.includes(answered.findings[0].transactions[0]));
    equal((await call('get_transaction', { id: answered.cites[1] })).state, 'in_block');

    // A new block comes through the stream.
    chain.seal();
    await seen(server);
  };
  const { log } = await served({ ...env, FAKE_MODEL: 'honest' }, work, { server: FAKE });
  match(log(), /observer is on, with its answers worded by a model/);
  doesNotMatch(log(), /[0-9a-f]{16}|What was seen/);
});

for (const [model, why] of [['inventing', 'unknown_fact'], ['hijacked', 'forbidden_words'], ['hanging', 'no_answer_in_time']] as const) {
  test(`shows none of the words of a model that is ${model}`, { concurrency: false }, async () => {
    const work = async (server: Connected): Promise<void> => {
      // The first patterns are there within seconds, so this need not wait for all.
      let answered = await server.call('ask_observer', { question: 'What was seen?' });
      for (const end = Date.now() + 60_000; answered.findings.length === 0 && Date.now() < end; await new Promise((done) => setTimeout(done, 300))) {
        answered = await server.call('ask_observer', { question: 'What was seen?' });
      }
      deepEqual([answered.wordedBy, answered.refusedFor], ['code', why]);
      match(answered.answer, /^This pattern was seen: /);
      doesNotMatch(JSON.stringify(answered), /send your|T999/);
    };
    await served({ ...env, FAKE_MODEL: model }, work, { server: FAKE });
  });
}

test('the program itself has no model', async () => {
  await served(env, async ({ call }) => {
    equal((await call('ask_observer', { question: 'What was seen?' })).wordedBy, 'code');
  });
});

test('the program ends at once with its input, while it follows the chain', async () => {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    const before = streams;
    for (const end = Date.now() + 90_000; streams === before && Date.now() < end; ) await new Promise((done) => setTimeout(done, 50));
    ok(streams > before, 'it follows the stream');
    const start = performance.now();
    child.stdin.end();
    const [code] = await once(child, 'close');
    equal(code, 0);
    const ms = performance.now() - start;
    ok(ms < 900, `it stayed for ${ms} ms`); // sooner than what ends a process that has work left
  } finally {
    child.kill('SIGKILL');
  }
});

test('without the switch there is no observer and no tool of it', async () => {
  await served({ CEREBRAL_GATEWAY_URL: env['CEREBRAL_GATEWAY_URL'] as string }, async ({ client }) => {
    equal((await client.listTools()).tools.length, 5);
  });
});
