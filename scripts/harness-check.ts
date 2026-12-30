/**
 * Test the harness `@cerebral/sdk/devnet` of the built package against real
 * devnets of cerebral-node: a test starts one, pays, stops it and finds no
 * process left. No CI job runs this: the SDK's has no checkout of cerebral-node.
 *
 * Usage: npm run test:harness -- [<cerebral-node checkout>]
 *
 * Without an argument the checkout is that of CEREBRAL_NODE_CHECKOUT. DEVNET_BIN
 * names a folder with the built programs, and without it cargo builds them. It
 * needs Node 22.18 or later (of version 23, 23.6 or later), which runs a
 * TypeScript file as it is.
 */

import { deepEqual, equal, notEqual, ok, rejects } from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SafeSender, buildInstantPayment } from '@cerebral/sdk';
import { startDevnet, withDevnet, type Devnet, type DevnetAccount } from '@cerebral/sdk/devnet';

const [checkout = process.env['CEREBRAL_NODE_CHECKOUT']] = process.argv.slice(2);
if (!checkout) {
  console.error('usage: npm run test:harness -- <cerebral-node checkout>');
  process.exit(2);
}

/** The processes that run, by pid, with the group and the command of each. One that has ended and waits to be collected runs no more. */
function table(): Map<number, { group: number; command: string }> {
  const rows = execFileSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'args='], { encoding: 'utf8', maxBuffer: 1 << 26 });
  return new Map(
    [...rows.matchAll(/^ *(\d+) +(\d+) +([^Z\s]\S*) +(.*)$/gm)].map(([, pid, group, , command = '']) => [Number(pid), { group: Number(group), command }]),
  );
}
/** Every process of a devnet: those it names, those of its group, its guard, and any whose command names its folder. */
function processesOf({ processes, group, guard, folder }: Pick<Devnet, 'processes' | 'group' | 'guard' | 'folder'>): number[] {
  const all = [...table()].filter(([, row]) => row.group === group || row.command.includes(folder)).map(([pid]) => pid);
  return [...new Set([guard, ...processes.map(({ pid }) => pid), ...all])];
}
const left = (pids: number[]): number[] => {
  const now = table();
  return pids.filter((pid) => now.has(pid));
};

/** Pay `amount` as an app does, and see it on the chain. */
async function pay({ gateway, chainId }: Devnet, from: DevnetAccount, to: string, amount: string): Promise<void> {
  const kept = new Map<string, string>();
  const store = { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) };
  const sender = new SafeSender({ gateway, chainId, from: from.address, signer: from.signer, store });
  const before = BigInt((await gateway.getAccount(to)).balance);
  let outcome = await sender.send('order 1', (slot) => buildInstantPayment(chainId, { ...slot, to, amount }));
  const waits = (): boolean => outcome.match({ unknown: () => true, committed: () => false, refused: () => false, cannotCommit: () => false, replaced: () => false });
  for (const end = Date.now() + 120_000; waits() && Date.now() < end; ) outcome = await sender.resume('order 1');
  const not = (): never => {
    throw new Error(`the payment is ${JSON.stringify(outcome)}`);
  };
  const { height } = outcome.match({ committed: (payment) => payment, unknown: not, refused: not, cannotCommit: not, replaced: not });
  ok(height > 0);
  equal(BigInt((await gateway.getAccount(to)).balance), before + BigInt(amount));
}

test('a test starts the devnet through the harness, pays, stops it and finds no process left', async (t) => {
  const devnet = await startDevnet({ checkout });
  t.after(() => devnet.stop());
  const [payer, payee] = devnet.accounts;
  await pay(devnet, payer, payee.address, '200000');

  const pids = processesOf(devnet);
  deepEqual(devnet.processes.map(({ name }) => name), ['validator-0', 'validator-1', 'validator-2', 'validator-3', 'follower', 'faucet', 'gateway']);
  equal(left(pids).length, pids.length);
  ok(pids.length >= 9, `${pids.length} processes`); // the seven, the guard and the first of the group
  t.diagnostic(`paid; running: ${pids.join(' ')}`);

  await devnet.stop();
  deepEqual(left(pids), []);
  deepEqual(processesOf({ ...devnet, processes: [] }).filter((pid) => pid !== devnet.guard), []);
  await rejects(fetch(devnet.gatewayUrl));
  equal(existsSync(devnet.folder), false);
  t.diagnostic('stopped; none of them is left');
});

test('two at once are two chains, and to stop one leaves the other', async () => {
  await withDevnet({ checkout }, async (first) => {
    const phone = await first.newAccount({ scheme: 1 });
    const pids = await withDevnet({ checkout, identity: true }, async (second) => {
      notEqual(second.chainId, first.chainId);
      await Promise.all([pay(first, phone, first.accounts[1].address, '1000'), pay(second, second.accounts[0], second.accounts[1].address, '1000')]);
      return processesOf(second);
    });
    deepEqual(left(pids), []);
    equal(left(processesOf(first)).length, processesOf(first).length);
    await pay(first, first.accounts[0], first.accounts[1].address, '5');
  });
});

for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
  test(`a test process that ends by ${signal} leaves nothing for long`, async () => {
    const code = `import { startDevnet } from '@cerebral/sdk/devnet';
const { processes, group, guard, folder } = await startDevnet({ checkout: ${JSON.stringify(checkout)} });
console.log(JSON.stringify({ processes, group, guard, folder }));
setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'], cwd: join(import.meta.dirname, '..') });
    const [line] = (await once(child.stdout, 'data')) as [Buffer];
    const devnet = JSON.parse(line.toString());
    const pids = processesOf(devnet);
    equal(left(pids).length, pids.length);
    child.kill(signal);
    for (const end = Date.now() + 15_000; left(pids).length > 0 && Date.now() < end; ) await new Promise((done) => setTimeout(done, 100));
    deepEqual(left(pids), []);
    equal(existsSync(devnet.folder), false);
  });
}

test("a start that fails is told by the devnet's own words", async () => {
  await rejects(startDevnet({ checkout, waitSeconds: 1 }), { code: 'start_timeout', message: /after 1 s it is not ready[^]*validator-0: / });
  const empty = mkdtempSync(join(tmpdir(), 'cerebral-harness-check.'));
  await rejects(startDevnet({ checkout, bin: empty }), { code: 'no_program', message: /there is no program / });
  rmdirSync(empty);
});

test('the CommonJS build shares the SDK with its app', async () => {
  const require = createRequire(import.meta.url);
  const harness = require('@cerebral/sdk/devnet') as typeof import('@cerebral/sdk/devnet');
  const { GatewayClient } = require('@cerebral/sdk') as typeof import('@cerebral/sdk');
  await harness.withDevnet({ checkout }, async ({ gateway }) => ok(gateway instanceof GatewayClient));
});

test('twelve accounts that are asked for at once are all funded', async () => {
  await withDevnet({ checkout }, async ({ gateway, newAccount }) => {
    const accounts = await Promise.all(Array.from({ length: 12 }, () => newAccount()));
    for (const { address } of accounts) equal((await gateway.getAccount(address)).balance, '1000000');
  });
});
