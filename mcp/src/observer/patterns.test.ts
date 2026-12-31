/** The rules by themselves: each threshold from both sides, what is harmless, and the same findings from wherever one begins. */

import { describe, expect, it } from 'vitest';
import { ReplayChain, acct, seedAll } from '../../test/replay.ts';
import { LOOKBACK, PATTERNS, WINDOW, Patterns, says, type Finding } from './patterns.js';

/** Every finding of a chain, read from the block after `after`. */
function run(chain: ReplayChain, after = 0): Finding[] {
  const patterns = new Patterns();
  return chain.facts.slice(after).flatMap((block) => patterns.take(block));
}
const seen = (chain: ReplayChain): string[] => run(chain).map(({ pattern, role }) => `${pattern}/${role}`);
const chainOf = (...old: number[]): ReplayChain => new ReplayChain().old(...old);
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const BUSY = upTo(100).map((i) => 100 + i);

describe('each pattern, seeded at its threshold', () => {
  it('is found once, at the account that it is about, and no other is', () => {
    const chain = new ReplayChain();
    const seeded = seedAll(chain);
    const found = run(chain).map(({ pattern, role, account }) => ({ pattern, role, account }));
    expect(new Set(seeded.map(({ pattern }) => pattern))).toEqual(new Set(Object.keys(PATTERNS)));
    expect(found).toHaveLength(seeded.length);
    expect(found).toEqual(expect.arrayContaining(seeded));
  });

  it('names transactions, blocks and accounts that are in the chain', () => {
    const chain = new ReplayChain();
    seedAll(chain);
    for (const { transactions, blocks, accounts, height, count, id } of run(chain)) {
      expect(transactions.length).toBeGreaterThanOrEqual(3);
      const at = transactions.map((tx) => chain.facts.find(({ txs }) => txs.some((one) => one.id === tx))!.height);
      expect(at.every((one) => one <= height && one > height - 2 * WINDOW)).toBe(true);
      expect(blocks.at(-1)).toBe(height);
      expect(accounts.length).toBeGreaterThan(1);
      expect(count).toBeGreaterThanOrEqual(3);
      expect(id).toMatch(new RegExp(`^finding:${height}-[1-9][0-9]*$`));
    }
  });
});

describe('the threshold from both sides', () => {
  const tiny = (n: number, amount: number, gap = 0): ReplayChain => {
    const chain = chainOf(...BUSY);
    for (const i of upTo(n)) chain.pay(100, 101 + i, amount).length && chain.seal(gap);
    return chain;
  };
  it('tiny_payments: 20 of the fee or less', () => {
    expect(seen(tiny(20, 1000))).toEqual(['tiny_payments/sender']);
    expect(seen(tiny(19, 1000))).toEqual([]);
    expect(seen(tiny(20, 1001))).toEqual([]);
    const into = chainOf(...BUSY);
    for (const i of upTo(20)) into.pay(101 + i, 100, 1), into.seal();
    expect(seen(into)).toEqual(['tiny_payments/receiver']);
  });

  it('the window: the last 600 blocks and not one more', () => {
    const spread = (gap: number): ReplayChain => {
      const chain = chainOf(...BUSY);
      chain.pay(100, 101, 1);
      chain.seal(gap);
      for (const i of upTo(19)) chain.pay(100, 102 + i, 1);
      return chain.seal();
    };
    expect(seen(spread(WINDOW - 2))).toEqual(['tiny_payments/sender']); // blocks 1 and 600
    expect(seen(spread(WINDOW - 1))).toEqual([]); // blocks 1 and 601
  });

  it('tiny_payments: held payments do not count', () => {
    const chain = chainOf(...BUSY);
    for (const i of upTo(20)) chain.hold(100, 101 + i, 1), chain.seal();
    expect(seen(chain)).toEqual([]);
  });

  const fan = (n: number, { old = false, twice = 0, wait = 0 } = {}): ReplayChain => {
    const chain = chainOf(...BUSY, ...(old ? [1] : []));
    if (wait > 0) chain.pay(1, 199, 5000), chain.seal(wait);
    for (const i of upTo(n)) chain.pay(1, 100 + i, 5000);
    for (const _ of upTo(twice)) chain.pay(1, 100, 5000);
    return chain.seal();
  };
  it('fan_out_from_new_account: 10 accounts, and the first transaction in the window', () => {
    expect(seen(fan(10))).toEqual(['fan_out_from_new_account/sender']);
    expect(seen(fan(9))).toEqual([]);
    expect(seen(fan(9, { twice: 5 }))).toEqual([]);
    expect(seen(fan(10, { old: true }))).toEqual([]); // wages from an account that has been there
    expect(seen(fan(10, { wait: WINDOW - 1 }))).toEqual([]);
  });

  const ring = (amounts: number[], members = amounts.length, order = upTo(amounts.length)): ReplayChain => {
    const chain = chainOf(...BUSY);
    for (const i of order) chain.pay(100 + i, 100 + ((i + 1) % members), amounts[i]!), chain.seal();
    return chain;
  };
  it('circle: 3 to 5 accounts, in order, and 90 to 100 percent of each step', () => {
    expect(seen(ring([1_000_000, 1_000_000, 1_000_000]))).toEqual(['circle/member']);
    expect(seen(ring([1_000_000, 900_000, 810_000]))).toEqual(['circle/member']);
    expect(seen(ring([1_000_000, 899_999, 809_999]))).toEqual([]);
    expect(seen(ring([1_000_000, 1_000_001, 1_000_001]))).toEqual([]);
    expect(seen(ring(Array(5).fill(1_000_000)))).toEqual(['circle/member']);
    expect(seen(ring(Array(6).fill(1_000_000)))).toEqual([]);
    expect(seen(ring([1_000_000, 1_000_000]))).toEqual([]); // there and back
    expect(seen(ring([1_000_000, 1_000_000, 1_000_000], 3, [2, 1, 0]))).toEqual([]); // the wrong way round in time
  });
  it('circle: found behind 9 other payments that fit, and names its steps in order', () => {
    const chain = chainOf(...BUSY);
    const steps = [chain.pay(100, 101, 1_000_000), chain.pay(101, 102, 1_000_000)];
    for (const i of upTo(9)) chain.pay(110 + i, 102, 1_000_000);
    steps.push(chain.pay(102, 100, 1_000_000));
    const [finding] = run(chain.seal());
    expect(finding).toMatchObject({ pattern: 'circle', account: null, count: 3, transactions: steps, accounts: [acct(100), acct(101), acct(102)] });
  });

  it('circle: no account twice', () => {
    const chain = chainOf(...BUSY);
    for (const [from, to] of [[100, 101], [101, 102], [102, 101], [101, 100]] as const) chain.pay(from, to, 1_000_000), chain.seal();
    expect(seen(chain)).toEqual([]);
  });
  it('circle: held payments do not count', () => {
    const chain = chainOf(...BUSY);
    for (const i of upTo(3)) chain.hold(100 + i, 100 + ((i + 1) % 3), 1_000_000), chain.seal();
    expect(seen(chain)).toEqual([]);
  });
  it('circle: looks at the 100 newest payments into an account, and takes no long time over more', () => {
    const behind = (n: number): ReplayChain => {
      const chain = chainOf(...BUSY);
      chain.pay(100, 101, 1_000_000);
      chain.pay(101, 102, 1_000_000);
      for (const i of upTo(n)) chain.pay(110 + (i % 80), 102, 5000);
      chain.pay(102, 100, 1_000_000);
      return chain.seal();
    };
    expect(seen(behind(99))).toEqual(['circle/member']);
    expect(seen(behind(100))).toEqual([]);

    // Ten fitting payments into each of ten accounts, over three steps, and thousands that do not fit.
    const chain = chainOf(...upTo(6000));
    for (const c of upTo(10)) for (const d of upTo(10)) chain.pay(300 + d, 200 + c, 1_000_000);
    for (const b of upTo(10)) for (const c of upTo(10)) chain.pay(200 + c, 100 + b, 1_000_000);
    for (const b of upTo(10)) chain.pay(100 + b, 1, 1_000_000);
    for (const i of upTo(5000)) chain.pay(1000 + i, 300 + (i % 10), 5000);
    chain.seal();
    for (const i of upTo(200)) chain.pay(1, 400 + i, 1_000_000);
    chain.seal();
    const patterns = new Patterns();
    patterns.take(chain.facts[0]!);
    const start = performance.now();
    patterns.take(chain.facts[1]!);
    expect(performance.now() - start).toBeLessThan(1500);
  });

  const refunds = (n: number): ReplayChain => {
    const chain = chainOf(...BUSY);
    const bought = upTo(n).map((i) => chain.pay(110 + i, 100, 9000));
    chain.seal();
    bought.forEach((id, i) => chain.refund(100, 110 + i, id));
    return chain.seal();
  };
  it('refund_series: 10', () => {
    expect(seen(refunds(10))).toEqual(['refund_series/sender']);
    expect(seen(refunds(9))).toEqual([]);
  });

  const disputes = (refused: number, unanswered: number, one: 'sender' | 'receiver'): ReplayChain => {
    const chain = chainOf(...BUSY);
    const pair = (i: number): [number, number] => (one === 'receiver' ? [110 + i, 100] : [100, 110 + i]);
    const held = upTo(refused + unanswered).map((i) => chain.hold(...pair(i)));
    chain.seal();
    held.forEach((id, i) => (i < refused ? chain.refuse(pair(i)[1], id) : chain.unanswered(id, ...pair(i))));
    return chain.seal();
  };
  it('dispute_series: 3 of either side, refused or unanswered', () => {
    for (const one of ['sender', 'receiver'] as const) {
      expect(seen(disputes(3, 0, one))).toEqual([`dispute_series/${one}`]);
      expect(seen(disputes(1, 2, one))).toEqual([`dispute_series/${one}`]);
      expect(seen(disputes(1, 1, one))).toEqual([]);
    }
  });

  const calls = (n: number, one: 'sender' | 'receiver'): ReplayChain => {
    const chain = chainOf(...BUSY);
    const held = upTo(n).map((i) => (one === 'sender' ? chain.hold(100, 110 + i) : chain.hold(110 + i, 100)));
    chain.seal();
    held.forEach((id, i) => chain.callBack(one === 'sender' ? 100 : 110 + i, id));
    return chain.seal();
  };
  it('held_payments_called_back: 5 of either side', () => {
    for (const one of ['sender', 'receiver'] as const) {
      expect(seen(calls(5, one))).toEqual([`held_payments_called_back/${one}`]);
      expect(seen(calls(4, one))).toEqual([]);
    }
  });

  const debits = ({ payers = 3, takes = [900], wait = 9, orders = 0, times = 1, period = 100 } = {}): ReplayChain => {
    const chain = chainOf(...BUSY);
    const made = upTo(orders || payers).map((i) => chain.mandate(110 + (i % payers), 100, 1000, period));
    chain.seal(wait);
    for (const _ of upTo(times)) {
      for (const id of made) for (const amount of takes) chain.collect(100, id, amount);
      chain.seal();
    }
    return chain;
  };
  it('debit_at_limit_at_once: 90 percent, 10 blocks, 3 payers', () => {
    expect(seen(debits())).toEqual(['debit_at_limit_at_once/payee']);
    expect(seen(debits({ takes: [899] }))).toEqual([]);
    expect(seen(debits({ takes: [500, 399, 1] }))).toEqual(['debit_at_limit_at_once/payee']);
    expect(seen(debits({ wait: 10 }))).toEqual([]);
    expect(seen(debits({ payers: 2 }))).toEqual([]);
    expect(seen(debits({ payers: 2, orders: 3 }))).toEqual([]);
    // A tenth of the limit in each of nine periods is no limit taken at once.
    expect(seen(debits({ takes: [100], times: 9, period: 1, wait: 0 }))).toEqual([]);
    expect(seen(debits({ takes: [450], times: 2, period: 5, wait: 0 }))).toEqual(['debit_at_limit_at_once/payee']); // blocks 1 and 2 after it: one period
    expect(seen(debits({ takes: [450], times: 2, period: 2, wait: 0 }))).toEqual([]); // and here two
  });

  const funded = (n: number, { wait = 0, old = false, first = true, held = false } = {}): ReplayChain => {
    const chain = chainOf(...BUSY);
    if (old) chain.old(...upTo(n));
    for (const i of upTo(n)) if (held) chain.hold(100, i, 50_000); else chain.pay(100, i, 50_000);
    chain.seal(wait);
    if (first) for (const i of upTo(n)) chain.pay(i, 101, 5000 + i);
    return chain.seal();
  };
  it('new_accounts_from_one_funder: 10 that sign for the first time within the window after it', () => {
    expect(seen(funded(10))).toEqual(['new_accounts_from_one_funder/funder']);
    expect(seen(funded(9))).toEqual([]);
    expect(seen(funded(10, { wait: WINDOW - 2 }))).toEqual(['new_accounts_from_one_funder/funder']);
    expect(seen(funded(10, { wait: WINDOW - 1 }))).toEqual([]);
    expect(seen(funded(10, { old: true }))).toEqual([]); // wages to people who have been there
    expect(seen(funded(10, { held: true }))).toEqual([]);
    expect(seen(funded(10, { first: false }))).toEqual([]); // nobody has used the money yet
  });
});

describe('what is harmless and stays unseen', () => {
  it('a shop on a busy day', () => {
    const chain = chainOf(...BUSY);
    for (const i of upTo(80)) chain.pay(101 + (i % 60), 100, 20_000 + i), i % 7 === 0 && chain.seal();
    for (const i of upTo(12)) chain.pay(100, 170 + i, 400_000); // wages
    expect(seen(chain.seal())).toEqual([]);
  });
  it('two friends who pay each other, and one who is paid the same by many', () => {
    const chain = chainOf(...BUSY);
    for (const i of upTo(30)) chain.pay(100 + (i % 2), 101 - (i % 2), 50_000), chain.seal();
    for (const i of upTo(30)) chain.pay(110 + i, 105, 50_000);
    expect(seen(chain.seal())).toEqual([]);
  });
});

describe('one period and the next', () => {
  it('a pattern that goes on is reported once in each', () => {
    const chain = chainOf(...BUSY);
    for (const _ of upTo(3 * WINDOW)) chain.pay(100, 101, 1), chain.seal();
    const found = run(chain).filter(({ role }) => role === 'sender');
    expect(found.map(({ height }) => height)).toEqual([20, WINDOW + 1, 2 * WINDOW + 1]);
    expect(found[1]!.count).toBe(WINDOW);
    expect(found[1]!.transactions).toHaveLength(40);
  });
});

describe('the same input', () => {
  /** A chain in which every pattern comes up by chance, over many windows. */
  function random(seed: number): ReplayChain {
    let state = seed;
    const next = (below: number): number => (state = (state * 48271) % 2147483647) % below;
    const chain = chainOf(...BUSY.slice(0, 30));
    const held: Array<[string, number, number]> = [];
    const orders: Array<[string, number]> = [];
    let fresh = 1000;
    /** Busy and quiet times take turns, so that patterns come and go. */
    const burst = (height: number): boolean => Math.floor(height / 250) % 3 !== 2;
    while (chain.height < 6 * WINDOW) {
      for (const _ of upTo(next(3))) {
        const [from, to] = [100 + next(6), 106 + next(6)];
        const what = next(10);
        if (what < 2) chain.pay(from, to, 1 + next(1500));
        else if (what === 2) for (const i of upTo(3)) chain.pay(100 + ((from + i) % 5), 100 + ((from + i + 1) % 5), 1_000_000 - next(20_000) * i);
        else if (what === 3) held.push([chain.hold(from, to), from, to]);
        else if (what === 4 && held.length > 0) { const [id, sender, receiver] = held.splice(next(held.length), 1)[0]!; chain.callBack(sender, id); if (next(2) === 0) chain.refuse(receiver, id); else chain.unanswered(id, sender, receiver); }
        else if (what === 5) for (const _ of upTo(3)) chain.refund(from, to, 'ab'.repeat(32));
        else if (what === 6) orders.push([chain.mandate(from, to), to]);
        else if (what === 7 && orders.length > 0) { const [id, payee] = orders.pop()!; chain.collect(payee, id, 850 + next(150)); }
        else if (what === 8) { fresh += 1; chain.pay(from, fresh, 90_000); if (next(3) > 0) for (const i of upTo(1 + next(11))) chain.pay(fresh, 100 + i, 6000); }
      }
      chain.seal(next(burst(chain.height) ? 3 : 30));
    }
    return chain;
  }

  it.each([1, 2, 3, 4])('gives the same findings from any block on, in the random chain %i', (seed) => {
    const chain = random(seed);
    const all = run(chain);
    expect(new Set(all.map(({ pattern }) => pattern)).size).toBeGreaterThanOrEqual(6);
    for (let from = LOOKBACK + 1; from < chain.height; from += 97) {
      expect(run(chain, from - 1 - LOOKBACK).filter(({ height }) => height >= from)).toEqual(all.filter(({ height }) => height >= from));
    }
  });

  it('needs all of the blocks before it that it reads', () => {
    const chain = chainOf(...BUSY);
    const until = (height: number): void => void (chain.height < height - 1 && chain.seal(height - 2 - chain.height)); // the next block is `height`
    until(603);
    chain.pay(100, 0, 50_000);
    chain.seal();
    until(1202);
    chain.pay(0, 101, 5000); // the first of ten, as late after its money as may be
    chain.seal();
    until(1800);
    for (const i of upTo(9)) chain.pay(100, 1 + i, 50_000);
    chain.seal();
    chain.pay(100, 10, 50_000);
    for (const i of upTo(9)) chain.pay(1 + i, 101, 5000); // ten within the window: reported here, in the first block of a period
    chain.seal();
    until(2400);
    chain.pay(10, 101, 5000); // and still ten in the last block of that period
    chain.seal();
    expect(run(chain).map(({ height }) => height)).toEqual([1801]);
    expect(run(chain, 2400 - 1 - LOOKBACK).map(({ height }) => height)).toEqual([1801]);
    expect(run(chain, 2400 - 1 - 2 * WINDOW).map(({ height }) => height)).toEqual([2400]); // too few, and wrong
  });

  it('refuses a block that does not follow', () => {
    const chain = chainOf().seal(4);
    const patterns = new Patterns();
    patterns.take(chain.facts[0]!);
    expect(() => patterns.take(chain.facts[2]!)).toThrow(/does not follow/);
    expect(() => patterns.take(chain.facts[0]!)).toThrow(/does not follow/);
  });

  it('keeps no more than its window and its bound', () => {
    const chain = chainOf(...BUSY);
    for (const _ of upTo(4000)) chain.pay(100, 101, 1), chain.pay(102, 103, 9000), chain.seal();
    const patterns = new Patterns();
    let most = 0;
    for (const block of chain.facts) patterns.take(block), (most = Math.max(most, patterns.size));
    expect(most).toBeLessThanOrEqual(WINDOW * 2 * 4);
    const small = new Patterns({ entries: 50 });
    for (const block of chain.facts) small.take(block);
    expect(small.size).toBeLessThanOrEqual(50 * 9);
  });
});

describe('the words of a finding', () => {
  it('say that a pattern was seen, and that the count is the least', () => {
    const chain = new ReplayChain();
    seedAll(chain);
    for (const finding of run(chain)) {
      expect(says(finding)).toMatch(/^this pattern was seen: /);
      if (finding.pattern !== 'circle') expect(says(finding)).toMatch(/at least [0-9]+ /);
    }
  });
  it('name instant payments where held ones do not count', () => {
    for (const name of ['tiny_payments', 'circle', 'new_accounts_from_one_funder'] as const) expect(PATTERNS[name].rule).toMatch(/instant payment/i);
    expect(PATTERNS.fan_out_from_new_account.rule).toMatch(/instant or held/i);
    expect(PATTERNS.refund_series.looksTheSame).toMatch(/school or a club/);
  });
});
