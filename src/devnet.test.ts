import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainTag, GatewayClient, buildInstantPayment, bytesToHex, encodeTransaction, verifySignedTx } from '@cerebral/sdk';
import * as devnetEntry from './devnet.js';
import { startDevnet, withDevnet, type Devnet, type DevnetOptions } from './devnet.js';
import { checkoutOf, comesUp, runs } from './devnet-stand-in.js';

const vectors = JSON.parse(readFileSync(new URL('../vectors/node/genesis.json', import.meta.url), 'utf8')).vectors as Array<{
  name: string;
  builds: Array<{ genesis_bin_hex: string; chain_id: string }>;
}>;
const { genesis_bin_hex, chain_id } = vectors.find(({ name }) => name === 'genesis_launch_nonce')?.builds[0] as { genesis_bin_hex: string; chain_id: string };

/** The parameters that a gateway recorded, under the identifier of this chain, whose validators are others. */
const recorded = JSON.parse(readFileSync(new URL('../recordings/gateway.json', import.meta.url), 'utf8')).exchanges as Array<{ name: string; text: string }>;
const params = { ...JSON.parse(recorded.find(({ name }) => name === 'params')?.text ?? ''), chain_id };

/** A gateway of the devnet's faucet alone. `refusals` are its next answers, first to last. */
const refusals: Array<[number, string]> = [];
const asked: string[] = [];
/** The next refusals of a read of an account. */
const limited: string[] = [];
let paysOut = true;
let retryAfter = '0';
let server: Server;
let checkout = '';
const paid = new Set<string>();

beforeEach(async () => {
  refusals.length = asked.length = limited.length = 0;
  paid.clear();
  paysOut = true;
  retryAfter = '0';
  server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    const answer = (status: number, value: object, headers = {}): void => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
    };
    if (request.url === '/v1/chain/params') return answer(200, params);
    if (request.url === '/v1/faucet') {
      const { account } = JSON.parse(body);
      asked.push(account);
      const [status, reason] = refusals.shift() ?? [];
      if (paysOut && (status === undefined || reason === 'faucet_timeout')) paid.add(account);
      if (status !== undefined) return answer(status, { reason, detail: 'no' }, { 'retry-after': retryAfter });
      return answer(202, { account, amount: '1000000', fee: '1000', status: 'accepted', tx: 'ab'.repeat(32) });
    }
    const account = request.url?.split('/').at(-1) as string;
    if (limited.length > 0) return answer(429, { reason: limited.pop(), detail: 'no' }, { 'retry-after': '0' });
    const exists = paid.has(account);
    answer(200, { account, balance: exists ? '1000000' : '0', nonce: 0, exists, held_incoming: '0', held_outgoing: '0' });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  checkout = checkoutOf(`printf ${genesis_bin_hex.replace(/../g, '\\\\x$&')} >"$DEVNET_DIR/genesis.bin"\n${comesUp((server.address() as AddressInfo).port, chain_id)}`);
  vi.stubEnv('DEVNET_BIN', '');
});
const started: Devnet[] = [];
const strays: Devnet[] = [];
const start = async (options: DevnetOptions = {}): Promise<Devnet> => {
  const devnet = await startDevnet({ checkout, ...options });
  started.push(devnet);
  return devnet;
};
afterEach(async () => {
  await Promise.allSettled(started.splice(0).map((devnet) => devnet.stop()));
  server.closeAllConnections();
  server.close();
  rmSync(checkout, { recursive: true });
  vi.unstubAllEnvs();
});

describe('@cerebral/sdk/devnet', () => {
  it('exports the names of its interface and no other', () => {
    const values = ['DevnetError', 'startDevnet', 'withDevnet'];
    const types = ['Devnet', 'DevnetAccount', 'DevnetErrorCode', 'DevnetOptions', 'DevnetProcess', 'RunningDevnet'];
    expect(Object.keys(devnetEntry).sort()).toEqual(values);
    const source = readFileSync(new URL('./devnet.ts', import.meta.url), 'utf8');
    const lists = [...source.matchAll(/^export (?:type )?\{([^}]*)\}/gm)].flatMap(([, names = '']) => names.split(',').map((name) => name.trim()));
    const own = [...source.matchAll(/^export (?:async )?(?:interface|function|class|type|const) (\w+)/gm)].map(([, name]) => name);
    expect([...lists, ...own].sort()).toEqual([...values, ...types].sort());
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect([...values, ...types].filter((name) => !new RegExp(`\\b${name}\\b`).test(readme))).toEqual([]);
  });

  it('gives a client of the chain and two funded accounts that sign', async () => {
    const devnet = await start();
    expect(devnet.chainId).toBe(chain_id);
    expect(devnet.network.chainId).toBe(chain_id);
    expect(devnet.gateway).toBeInstanceOf(GatewayClient);
    const [payer, payee] = devnet.accounts;
    expect(devnet.accounts).toHaveLength(2);
    expect(asked).toEqual([payer.address, payee.address]);
    expect(payer.address).not.toBe(payee.address);

    for (const { address, signer } of [payer, await devnet.newAccount({ scheme: 1 })]) {
      const tx = buildInstantPayment(chain_id, { from: address, nonce: 0, to: payee.address, amount: '1' });
      const { signer: by, signature } = await signer.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });
      expect(by).toBe(address);
      expect(verifySignedTx({ tx, signature })).toBe(true);
    }
    expect(asked.map((address) => address.slice(0, 2))).toEqual(['00', '00', '01']);
  });

  it('waits for the turn of the faucet, and looks for a payment whose answer was lost', async () => {
    refusals.push([429, 'faucet_window'], [429, 'faucet_window'], [504, 'faucet_timeout']);
    const devnet = await start();
    const [first, second] = devnet.accounts;
    expect(asked).toEqual([first.address, first.address, first.address, second.address]);
    // Of two that are asked for at once, the faucet sends one away, which comes again.
    refusals.push([429, 'faucet_window']);
    const more = await Promise.all([devnet.newAccount(), devnet.newAccount()]);
    expect(new Set(asked.slice(4))).toEqual(new Set(more.map(({ address }) => address)));
    expect(asked).toHaveLength(7);
  });

  it('goes on when the gateway has had too many requests', async () => {
    refusals.push([429, 'rate_limited']);
    limited.push(...Array.from({ length: 10 }, () => 'rate_limited')); // more than the client itself tries again
    const devnet = await start();
    expect(devnet.accounts).toHaveLength(2);
    expect(asked).toHaveLength(3);
    expect(limited).toEqual([]);
  });

  it('waits for money no longer than its time, whatever the gateway asks for, and tells the last refusal', async () => {
    const devnet = await start();
    const { timeout } = AbortSignal;
    const limits: number[] = [];
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      limits.push(ms);
      return timeout.call(AbortSignal, Math.min(ms, 1_000)); // for the minute that it has
    });
    try {
      for (const [reason, wait] of [['faucet_window', '100'], ['rate_limited', '0']] as const) {
        retryAfter = wait;
        refusals.push(...Array.from({ length: 10_000 }, (): [number, string] => [429, reason]));
        const before = Date.now();
        const error = await devnet.newAccount().then(() => undefined, (failed: unknown) => failed);
        expect(Date.now() - before).toBeLessThan(4_000);
        expect(error).toMatchObject({ name: 'DevnetError', code: 'start_failed', message: expect.stringContaining('in 60 seconds'), cause: { details: { reason } } });
        refusals.length = 0;
      }
      paysOut = false;
      await expect(devnet.newAccount()).rejects.toMatchObject({ code: 'start_failed', message: expect.stringContaining('in 60 seconds') });
      expect(limits).toContain(60_000);
    } finally {
      vi.restoreAllMocks();
    }
  }, 20_000);

  it('holds the client to the network of the genesis file', async () => {
    const { gateway } = await start();
    await expect(gateway.getChainParams()).rejects.toMatchObject({ code: 'bad_answer', details: { reason: 'genesis_mismatch' } });
  });

  it('stops the devnet when an account is not funded', async () => {
    refusals.push([503, 'faucet_empty']);
    const pidFile = `${checkout}/pid`;
    vi.stubEnv('OUT', pidFile);
    const script = join(checkout, 'scripts', 'devnet.sh');
    writeFileSync(script, `${readFileSync(script, 'utf8')}echo "$! $DEVNET_DIR" >"$OUT"\n`);
    await expect(start()).rejects.toMatchObject({ code: 'start_failed', message: expect.stringContaining('faucet_empty') });
    const [pid, folder] = readFileSync(pidFile, 'utf8').trim().split(' ') as [string, string];
    expect(runs(Number(pid))).toBe(false);
    expect(existsSync(folder)).toBe(false);
  });

  it('ends the wait for funds when it is called off', async () => {
    paysOut = false;
    const leaving = new AbortController();
    setTimeout(() => leaving.abort(), 1_000);
    await expect(start({ signal: leaving.signal })).rejects.toMatchObject({ name: 'DevnetError', code: 'aborted' });
  });

  it('stops after the work of withDevnet, whether it ends well or throws', async () => {
    const devnets: Devnet[] = [];
    await expect(withDevnet({ checkout }, async (devnet) => { devnets.push(devnet); return 7; })).resolves.toBe(7);
    const fault = new Error('a test that fails');
    await expect(withDevnet({ checkout }, async (devnet) => { devnets.push(devnet); throw fault; })).rejects.toBe(fault);
    expect(devnets).toHaveLength(2);
    expect(devnets.flatMap(({ processes }) => processes).filter(({ pid }) => runs(pid))).toEqual([]);
  });

  it('tells both when the work throws and the stop fails', async () => {
    const fault = new Error('a test that fails');
    const both = await withDevnet({ checkout, keepFolder: true }, async (devnet) => {
      started.push(devnet);
      process.kill(devnet.guard, 'SIGKILL');
      strays.push(devnet);
      throw fault;
    }).catch((error: AggregateError) => error);
    for (const { group, folder } of strays.splice(0)) {
      process.kill(-group, 'SIGKILL');
      rmSync(folder, { recursive: true });
    }
    expect((both as AggregateError).errors).toEqual([fault, expect.objectContaining({ code: 'stop_failed' })]);
  });
});
