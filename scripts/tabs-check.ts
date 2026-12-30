/**
 * Two tabs of a real browser over one localStorage pay at the same time, for
 * one name and for two, and one of them is closed in the middle of a call.
 * Every name must be paid once.
 *
 * Usage: CHROMIUM=<program> npm run test:tabs -- [<rounds>] [no-revision | no-locks]
 *
 * The rounds show what the locks do. A read of an old record is too rare to show
 * in them, so before them the two tabs count in the store as fast as they can,
 * with and without the revision that `src/tabs.ts` keeps in the browser's
 * database, and tell how often a tab that had the lock read an old number.
 *
 * It takes a Chromium that is on the machine and downloads none. The network is
 * the small one of the tests, behind a server of this script, and loses answers
 * on the way. With the second word the sender goes without what lets a tab see
 * the last record, or without locks as well: a way to see that this finds doubles.
 */

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { build } from 'tsup';
import { CHAIN, FakeNetwork, wallet } from '../src/gateway-helpers.js';
import { Chromium, type Tab } from './chromium.js';

const program = process.env['CHROMIUM'];
const [rounds = '300', mode = ''] = process.argv.slice(2);
if (program === undefined || !['', 'no-revision', 'no-locks'].includes(mode)) {
  console.error('usage: CHROMIUM=<program> npm run test:tabs -- [<rounds>] [no-revision | no-locks]');
  process.exit(2);
}

const folder = mkdtempSync(join(tmpdir(), 'cerebral-tabs-page.'));
await build({ entry: ['scripts/tabs-page.ts'], format: 'esm', platform: 'browser', target: 'es2022', noExternal: [/./], outDir: folder, config: false, silent: true });
const script = readFileSync(join(folder, 'tabs-page.js'));
rmSync(folder, { recursive: true });

const payer = wallet(0xa1);
const shop = wallet(0xb2).address;
const network = new FakeNetwork();
network.balances.set(payer.address, 10n ** 12n);
network.submitWay = () => (Math.random() < 0.1 ? 'lost_before' : Math.random() < 0.1 ? 'lost_after' : 'pass');
const blocks = setInterval(() => network.commit(), 15);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const body = async (request: IncomingMessage): Promise<string> => {
  let text = '';
  for await (const part of request) text += String(part);
  return text;
};
const server = createServer(async (request, response) => {
  const path = request.url ?? '/';
  const text = await body(request);
  if (path === '/') return void response.setHeader('content-type', 'text/html').end('<script type="module" src="/page.js"></script>');
  if (path === '/page.js') return void response.setHeader('content-type', 'text/javascript').end(script);
  if (path === '/setup') return void response.end(JSON.stringify({ chainId: CHAIN, from: payer.address, to: shop }));
  await pause(Math.random() * 8);
  if (path === '/sign') return void response.end(JSON.stringify(await payer.sign(JSON.parse(text))));
  try {
    const init = { method: request.method as 'GET', headers: {}, signal: new AbortController().signal, cache: 'no-store', credentials: 'omit', redirect: 'error' } as const;
    const answer = await network.fetch(`http://network${path}`, text === '' ? init : { ...init, body: text });
    response.statusCode = answer.status;
    response.end(await answer.text());
  } catch {
    request.socket.destroy(); // the answer is lost
  }
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#${mode}`;

const browser = await Chromium.start(program);
let [one, two]: [Tab, Tab] = [await browser.open(url), await browser.open(url)];
const { version, pages } = await browser.about();
console.log(`${version}, two tabs, ${pages} processes for pages${mode ? `, ${mode}` : ''}`);

const TIMES = 25_000;
let lostCounts = 0;
for (const told of [false, true]) {
  const name = told ? 'with' : 'without';
  const old = await Promise.all([one, two].map((tab) => tab.run<number>(`count('${name}', ${TIMES}, ${told})`)));
  await pause(500);
  const count = Number(await one.run<string>(`localStorage.getItem('${name}')`));
  if (told) lostCounts = 2 * TIMES - count;
  console.log(`${2 * TIMES} steps of a count ${name} the revision: ${2 * TIMES - count} lost, an old number was read ${old[0]! + old[1]!} times`);
}

const paid = (amount: number): number => [...network.chain.values()].filter(({ signed }) => (signed.tx.body as { amount: bigint }).amount === BigInt(amount)).length;
const errors = new Map<string, number>();
const noted = (error: Error): { outcome: string } => {
  const what = error.message.split('\n')[0] as string;
  if (!what.includes('Inspected target')) errors.set(what, (errors.get(what) ?? 0) + 1); // that of a closed tab
  return { outcome: 'error' };
};
const pay = (tab: Tab, amount: number): Promise<{ outcome: string }> => tab.run<{ outcome: string }>(`pay('order ${amount}', '${amount}')`).catch(noted);
const counts = { 'one name': 0, 'two names': 0, 'a tab closed': 0 };
const doubles: number[] = [];
const left: number[] = [];
const names: number[] = [];
for (let round = 0; round < Number(rounds); round += 1) {
  const [first, second] = [2 * round + 1, 2 * round + 2];
  const kind = (['one name', 'two names', 'a tab closed'] as const)[round % 3] as keyof typeof counts;
  counts[kind] += 1;
  const other = kind === 'one name' || (kind === 'a tab closed' && round % 2 === 0) ? first : second;
  names.push(...new Set([first, other]));
  const calls = [pay(one, first), pay(two, other)];
  if (kind === 'a tab closed') {
    await pause(Math.random() * 60);
    await two.close();
    two = await browser.open(url);
    // What an app does at its start.
    await two.run('goOn()').catch(noted);
  }
  await (kind === 'a tab closed' ? calls[0] : Promise.all(calls)); // the call of a closed tab never answers
  // Each app asks again for an order that it has no outcome for.
  for (const amount of new Set([first, other])) {
    for (let again = 0; again < 5 && (await pay(two, amount)).outcome !== 'committed'; again += 1);
  }
  for (const amount of [first, other]) if (paid(amount) > 1 && !doubles.includes(amount)) doubles.push(amount);
}
clearInterval(blocks);
for (let i = 0; i < 4; i += 1) network.commit();
for (const amount of names) {
  if (paid(amount) > 1 && !doubles.includes(amount)) doubles.push(amount);
  if (paid(amount) === 0) left.push(amount);
}
await browser.end();
server.closeAllConnections();
server.close();
console.log(`${rounds} rounds: ${Object.entries(counts).map(([kind, count]) => `${count} with ${kind}`).join(', ')}`);
console.log(`${names.length} names, ${network.chain.size} payments in blocks, ${doubles.length} names paid twice, ${left.length} never paid`);
for (const [what, count] of errors) console.log(`${count} calls failed: ${what.slice(0, 260)}`);
process.exit(lostCounts === 0 && doubles.length === 0 && left.length === 0 && network.chain.size === names.length ? 0 : 1);
