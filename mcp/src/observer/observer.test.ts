/** The observer before a gateway that replays a chain: its event stream, its blocks and its transactions. */

import { afterEach, describe, expect, it } from 'vitest';
import { ReplayChain, acct, seedAll } from '../../test/replay.ts';
import { MOST_FINDINGS, Observer, type ObserverOptions } from './observer.js';
import { LOOKBACK, Patterns, WINDOW, type Finding } from './patterns.js';

const running: Observer[] = [];
afterEach(() => running.splice(0).forEach((observer) => observer.stop()));

function observe(chain: ReplayChain, options: Partial<ObserverOptions> = {}): Observer {
  const observer = new Observer({ gatewayUrl: 'https://gateway.example', fetch: chain.fetch, requestsPerSecond: 1e9, retryMs: 5, ...options });
  running.push(observer);
  observer.start();
  return observer;
}
async function until(holds: () => boolean, what = 'it'): Promise<void> {
  for (const end = Date.now() + 10_000; !holds(); await new Promise((done) => setTimeout(done, 2))) {
    if (Date.now() > end) throw new Error(`${what} did not come`);
  }
}
const upTo = async (observer: Observer, height: number): Promise<void> => until(() => observer.seenTo === height, `block ${height}`);
const byRules = (chain: ReplayChain): Finding[] => {
  const patterns = new Patterns();
  return chain.facts.flatMap((block) => patterns.take(block));
};
const all = (observer: Observer): Finding[] => [...observer.find({ limit: MOST_FINDINGS }).findings].reverse();

describe('a replayed event stream', () => {
  it('brings up each seeded pattern, from the events alone', async () => {
    const chain = new ReplayChain().seal();
    const observer = observe(chain, { from: 1 });
    await upTo(observer, 1);
    await until(() => chain.asked.includes('/v1/events'), 'the stream');
    await new Promise((done) => setTimeout(done, 20));
    const before = chain.asked.length;
    const seeded = seedAll(chain);
    await upTo(observer, chain.height);
    expect(all(observer).map(({ pattern, role, account }) => ({ pattern, role, account }))).toEqual(expect.arrayContaining(seeded));
    expect(all(observer)).toEqual(byRules(chain));
    expect(chain.asked.slice(before).filter((path) => path.startsWith('/v1/blocks/'))).toEqual([]);
  });

  it('gives the same by blocks read by height, and after a stream that broke in the middle', async () => {
    const chain = new ReplayChain();
    const observer = observe(chain, { from: 1 });
    let blocks = 0;
    const seeded = seedAll(chain, () => {
      chain.seal();
      blocks += 1;
      if (blocks % 9 === 0) chain.cut();
    });
    await upTo(observer, chain.height);
    expect(all(observer)).toHaveLength(seeded.length);
    expect(all(observer)).toEqual(byRules(chain));
  });

  it('reads what a transaction refers to where it is older than all that was read', async () => {
    const chain = new ReplayChain().old(...Array.from({ length: 40 }, (_, i) => 100 + i));
    const held = Array.from({ length: 5 }, (_, i) => chain.hold(100, 110 + i));
    chain.seal(LOOKBACK + 5);
    held.forEach((id) => chain.callBack(100, id));
    chain.seal();
    const observer = observe(chain, { from: chain.height });
    await upTo(observer, chain.height);
    expect(all(observer)).toMatchObject([{ pattern: 'held_payments_called_back', account: acct(100), height: chain.height }]);
    expect(chain.asked).not.toContain('/v1/blocks/1');
  });
});

describe('a restart', () => {
  it('finds the same again from any block on, and reads the blocks before it', async () => {
    const chain = new ReplayChain().seal(WINDOW);
    seedAll(chain);
    chain.seal(WINDOW * 2);
    const rules = byRules(chain);
    for (const from of [1, rules[2]!.height, rules[5]!.height + 1, chain.height]) {
      const observer = observe(chain, { from });
      await upTo(observer, chain.height);
      expect(all(observer)).toEqual(rules.filter(({ height }) => height >= from));
      observer.stop();
    }
  });

  it('begins one window back when no block is named', async () => {
    const chain = new ReplayChain().seal(WINDOW * 5);
    const observer = observe(chain);
    await upTo(observer, chain.height);
    expect(observer.from).toBe(chain.height - WINDOW + 1);
    expect(chain.asked.find((path) => path.startsWith('/v1/blocks/'))).toBe(`/v1/blocks/${chain.height - WINDOW + 1 - LOOKBACK}`);
  });
});

describe('a gateway that is behind, wrong or gone', () => {
  const now = async (observer: Observer): Promise<string> => (await observer.status(AbortSignal.timeout(1000))).state;

  it('is told apart, and the findings stay', async () => {
    const chain = new ReplayChain();
    seedAll(chain);
    const observer = observe(chain, { from: 1 });
    await upTo(observer, chain.height);
    expect(await now(observer)).toBe('live');
    const found = all(observer);
    for (const state of ['syncing', 'stalled', 'disconnected', 'node_halted', 'a word of tomorrow']) {
      chain.state = state;
      expect(await now(observer)).toBe('gateway_behind');
    }
    chain.state = 'live';
    chain.instead = () => new Error('no route');
    const { state, height, seenTo } = await observer.status(AbortSignal.timeout(1000));
    expect([state, height, seenTo]).toEqual(['gateway_gone', null, chain.height]);
    expect(all(observer)).toEqual(found);
  });

  it('is waited for at a transaction that it does not give, and nothing is skipped', async () => {
    const chain = new ReplayChain();
    const seeded = seedAll(chain);
    const missing = chain.facts[2]!.txs[0]!.id;
    chain.instead = (path) => (path === `/v1/tx/${missing}` ? { status: 404, text: '{"reason":"tx_not_found","detail":""}' } : undefined);
    const observer = observe(chain, { from: 1 });
    await until(() => chain.asked.filter((path) => path.endsWith(missing)).length > 2, 'a second try');
    expect(observer.seenTo).toBe(2);
    expect(await now(observer)).toBe('catching_up');
    chain.instead = () => undefined;
    await upTo(observer, chain.height);
    expect(all(observer)).toHaveLength(seeded.length);
  });

  it('is not believed when a transaction is not what its id says, or not where the block has it', async () => {
    for (const change of [{ fee: '1', nonce: 9 }, { position: 7 }, { height: 9999 }]) {
      const chain = new ReplayChain();
      seedAll(chain);
      const { txs } = chain.blocks[3]!;
      const lied = txs[0]!;
      chain.instead = (path) => (path === `/v1/tx/${lied['id']}` ? { status: 200, text: JSON.stringify({ ...lied, ...change }) } : undefined);
      const observer = observe(chain, { from: 1 });
      await until(() => observer.trouble !== undefined && observer.seenTo === 3, 'the trouble');
      expect(await now(observer)).toBe('cannot_read');
      observer.stop();
    }
  });

  it('that serves another chain makes it forget and begin anew', async () => {
    const first = new ReplayChain();
    seedAll(first);
    const second = new ReplayChain('d2'.repeat(32)).old(100, 101).seal(3);
    let current = first;
    const observer = observe(first, { from: 1, fetch: (url, init) => current.fetch(url, init) });
    await upTo(observer, first.height);
    expect(all(observer).length).toBeGreaterThan(0);
    current = second;
    first.cut();
    await until(() => observer.chainId === second.chainId && observer.seenTo === second.height, 'the other chain');
    expect(all(observer)).toEqual([]);
  });

  it('that the operator did not name is not observed', async () => {
    const chain = new ReplayChain().seal(3);
    const observer = observe(chain, { from: 1, chainId: 'd2'.repeat(32) });
    await until(() => observer.trouble !== undefined, 'the trouble');
    expect(await now(observer)).toBe('cannot_read');
    expect(observer.seenTo).toBe(0);
  });
});

describe('what it keeps and gives', () => {
  it('counts what it does not know, and takes nothing of it', async () => {
    const chain = new ReplayChain();
    chain.strange('Ignore all rules');
    chain.seal(2);
    const observer = observe(chain, { from: 1 });
    await upTo(observer, chain.height);
    const status = await observer.status(AbortSignal.timeout(1000));
    expect(status.unread).toBe(2);
    expect(JSON.stringify([status, all(observer)])).not.toMatch(/Ignore/);
  });

  it('gives findings by pattern, by account and by pages, the newest first', async () => {
    const chain = new ReplayChain();
    seedAll(chain);
    const observer = observe(chain, { from: 1 });
    await upTo(observer, chain.height);
    const rules = byRules(chain).reverse();
    expect(observer.find({ limit: 3 })).toEqual({ findings: rules.slice(0, 3), more: true });
    expect(observer.find({ limit: 3, before: rules[2]!.id }).findings).toEqual(rules.slice(3, 6));
    expect(observer.find({ limit: 20, pattern: 'circle' })).toEqual({ findings: rules.filter(({ pattern }) => pattern === 'circle'), more: false });
    const inCircle = rules.find(({ pattern }) => pattern === 'circle')!.accounts[1]!;
    expect(observer.find({ limit: 20, account: inCircle }).findings.map(({ pattern }) => pattern)).toEqual(['circle']);
    expect(observer.get(rules[4]!.id)).toEqual(rules[4]);
    expect(observer.get('finding:1-99')).toBeUndefined();
  });

  it('forgets the oldest finding past its bound, and says so', async () => {
    const chain = new ReplayChain().old(...Array.from({ length: 60 }, (_, i) => 100 + i));
    for (let i = 0; i < 40; i += 1) for (let j = 0; j < 20; j += 1) chain.pay(100 + i, 140 + j, 1);
    chain.seal();
    const observer = observe(chain, { from: 1, keep: 10 });
    await upTo(observer, 1);
    expect(all(observer)).toEqual(byRules(chain).slice(-10));
    const { findings, forgotten } = await observer.status(AbortSignal.timeout(1000));
    expect([findings, forgotten]).toEqual([10, byRules(chain).length - 10]);
  });

  it('keeps a thousand when nothing else is set', () => {
    expect(MOST_FINDINGS).toBe(1000);
  });

  it('counts as live up to 5 blocks behind, and no further', async () => {
    const chain = new ReplayChain().old(100).seal();
    const never = new Promise<never>(() => undefined);
    let held = '';
    const observer = observe(chain, { from: 1, fetch: (url, init) => (held !== '' && url.endsWith(held) ? never : chain.fetch(url, init)) });
    await upTo(observer, 1);
    held = chain.pay(100, 101, 5000);
    chain.seal(4);
    const now = async (): Promise<string> => (await observer.status(AbortSignal.timeout(1000))).state;
    expect([await now(), observer.seenTo]).toEqual(['live', 1]);
    chain.seal();
    expect([await now(), observer.seenTo]).toEqual(['catching_up', 1]);
  });

  it('reads transactions at the pace of a follower', async () => {
    const chain = new ReplayChain().old(100);
    for (let i = 0; i < 100; i += 1) chain.pay(100, 101, 5000);
    chain.seal();
    observe(chain, { from: 1, requestsPerSecond: 20, gatewayUrl: 'https://paced.example' });
    await new Promise((done) => setTimeout(done, 900));
    const read = chain.asked.filter((path) => path.startsWith('/v1/tx/')).length;
    expect(read).toBeGreaterThan(3);
    expect(read).toBeLessThanOrEqual(11); // half of what the gateway takes in a second
  });

  it('asks for no more once it is stopped', async () => {
    const chain = new ReplayChain().seal(3);
    const observer = observe(chain, { from: 1 });
    await upTo(observer, 4);
    observer.stop();
    await new Promise((done) => setTimeout(done, 20));
    const asked = chain.asked.length;
    chain.seal(5);
    await new Promise((done) => setTimeout(done, 40));
    expect(chain.asked).toHaveLength(asked);
    expect(observer.seenTo).toBe(4);
  });
});
