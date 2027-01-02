/**
 * The sender against a small network of its own (`FakeNetwork`), since what it
 * must get right is what happens when answers are lost.
 */

import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { buildInstantPayment, buildMandateCreate, buildNameRegister } from './build.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { DomainTag } from './types.js';
import { bytesToHex, hexToBytes } from './codec.js';
import { SUBMIT_REASONS } from './gateway.generated.js';
import { GatewayClient, type GatewayFetch } from './gateway.js';
import { HANDLE_RULE, nameFromHex } from './names.js';
import { revisions, type Last } from './tabs.js';
import { answer, CHAIN, FakeNetwork, refusal, wallet, type Way } from './gateway-helpers.js';
import { SafeSender, type SafeSenderOptions, type SendOutcome, type TransactionBuilder } from './send.js';
import { decodeSignedTx, encodeSignedTx, encodeTransaction, MADE_REFERENCES, randomReference, saltedReference } from './tx.js';
import { VERDICTS, verdictOf } from './verdicts.js';

vi.mock('./tabs.js', () => ({ revisions: vi.fn(() => undefined) }));

/**
 * A limit of these tests, in turns of the event loop and not in milliseconds. A turn is a wait of 1 ms, in which whatever
 * is due gets its chance. On a machine at rest the two are the same. On a busy one a limit of 60 ms was over before the
 * sender had asked twice, and a payment that was about to settle read as unknown.
 */
const clock = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
class Turns {
  private next: ReturnType<typeof setTimeout> | undefined;

  constructor(private left: number, private readonly done: () => void) {
    this.turn();
  }

  private turn(): void {
    this.next = clock.set(() => ((this.left -= 1) > 0 ? this.turn() : this.done()), 1);
  }

  stop(): void {
    clock.clear(this.next);
  }
}
vi.stubGlobal('setTimeout', (done: (...with_: unknown[]) => void, ms = 0, ...with_: unknown[]) =>
  ms > 1 ? new Turns(ms, () => done(...with_)) : clock.set(done, ms, ...with_),
);
vi.stubGlobal('clearTimeout', (timer: Turns | ReturnType<typeof setTimeout> | undefined) =>
  timer instanceof Turns ? timer.stop() : clock.clear(timer),
);

// How long a busy machine may take for one test. No test waits for it.
vi.setConfig({ testTimeout: 120_000 });

const payer = wallet(0xa1);
const shop = wallet(0xb2).address;

/** What an app keeps on its device: it outlives every sender. */
function disk() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (name: string) => kept.get(name) ?? null,
    setItem: (name: string, value: string): void => void kept.set(name, value),
  };
}

function setup(options: Partial<SafeSenderOptions> = {}) {
  const network = new FakeNetwork();
  const store = disk();
  const signer = wallet(0xa1);
  const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', fetch: network.fetch, readRetries: 0, timeoutMs: 1000 });
  /** A sender as the app makes it at each start. */
  const start = (more: Partial<SafeSenderOptions> = {}): SafeSender =>
    new SafeSender({ gateway, chainId: CHAIN, from: payer.address, signer, store, waitMs: 60, pollMs: 1, settleMs: 1, staleMs: 20, ...options, ...more });
  return { network, store, signer, gateway, start, sender: start() };
}

const pay =
  (amount: string | number, to = shop): TransactionBuilder =>
  ({ from, nonce }) =>
    buildInstantPayment(CHAIN, { from, nonce, to, amount: String(amount) });

/** The case of an outcome and what it holds. */
const read = (outcome: SendOutcome): any =>
  outcome.match({
    committed: (is) => ({ is: 'committed', ...is }),
    unknown: (is) => ({ is: 'unknown', ...is }),
    refused: (is) => ({ is: 'refused', ...is }),
    cannotCommit: (is) => ({ is: 'cannotCommit', ...is }),
    replaced: (is) => ({ is: 'replaced', ...is }),
  });

/** What each committed payment paid. */
const paid = (network: FakeNetwork): string[] => [...network.chain.values()].map(({ signed }) => String((signed.tx.body as { amount: bigint }).amount));

async function failure(work: Promise<unknown>): Promise<CerebralError> {
  const error = await work.then(
    () => 'nothing failed',
    (caught) => caught,
  );
  if (!CerebralError.is(error)) throw new Error(`no CerebralError: ${String(error)}`);
  return error;
}

/** Make a block after each submit that a node has taken. */
const commitAtOnce = (network: FakeNetwork): void => {
  network.after = ({ url }) => {
    if (url.endsWith('/submit_tx')) network.commit();
  };
};

describe('the outcome', () => {
  it('opens only with a function for each case, whatever the case is', async () => {
    const { network, sender } = setup();
    commitAtOnce(network);
    const outcome = await sender.send('order 1', pay(5));
    const arms = { committed: () => 1, refused: () => 1, cannotCommit: () => 1, replaced: () => 1 };
    expect(() => outcome.match(arms as never)).toThrow('unknown');
    expect(Object.keys(outcome)).toEqual([]);
    expect(JSON.parse(JSON.stringify(outcome))).toMatchObject({ outcome: 'committed', name: 'order 1' });
  });

  it('does not compile without a function for each case', () => {
    const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
    const check = (arms: string): number => {
      const file = fileURLToPath(new URL('./outcome-example.ts', import.meta.url));
      const text = `import type { SendOutcome } from './index.js';\nexport const f = (o: SendOutcome): string => o.match({ ${arms} });\n`;
      const options: ts.CompilerOptions = {
        strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      };
      const host = ts.createCompilerHost(options);
      const { fileExists, readFile } = host;
      host.fileExists = (name) => name === file || fileExists(name);
      host.readFile = (name) => (name === file ? text : readFile(name));
      const program = ts.createProgram([entry, file], options, host);
      return ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).length;
    };
    const cases = ['committed', 'unknown', 'refused', 'cannotCommit', 'replaced'].map((name) => `${name}: () => 'a'`);
    expect(check(cases.join())).toBe(0);
    for (const left of cases) expect(check(cases.filter((one) => one !== left).join())).toBe(1);
  }, 60_000);
});

describe('a payment that nothing disturbs', () => {
  it('is stored, sent once and seen in a block', async () => {
    const { network, store, sender } = setup();
    network.instead = ({ url, body }) => {
      // The record holds the bytes and the id before they leave.
      if (url.endsWith('/submit_tx')) expect([...store.kept.values()].join()).toContain(body.tx);
      return undefined;
    };
    commitAtOnce(network);
    const { is, txId, nonce, height, txIds } = read(await sender.send('order 1', pay(5)));
    expect({ is, nonce, height }).toEqual({ is: 'committed', nonce: 0, height: 2 });
    expect(network.chain.has(txId)).toBe(true);
    expect(txIds).toEqual([txId]);
    expect([paid(network), network.submits().length]).toEqual([['5'], 1]);
  });

  it('is paid once, however often it is asked for', async () => {
    const { network, signer, sender, start } = setup();
    commitAtOnce(network);
    const [first, ...rest] = await Promise.all([1, 2, 3].map(() => sender.send('order 1', pay(5))));
    for (const again of [...rest, await start().send('order 1', pay(5)), await start().resume('order 1')]) {
      expect(read(again)).toEqual(read(first as SendOutcome));
    }
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('takes the next nonce for each payment, made at once or one by one', async () => {
    const { network, sender, start } = setup({ waitMs: 1000 });
    network.after = () => network.commit();
    const outcomes = await Promise.all([1, 2, 3].map((n) => sender.send(`order ${n}`, pay(n))));
    expect(outcomes.map((one) => read(one).nonce)).toEqual([0, 1, 2]);
    expect(read(await start().send('order 4', pay(4)))).toMatchObject({ is: 'committed', nonce: 3 });
    expect(paid(network).sort()).toEqual(['1', '2', '3', '4']);
  });

  it('is unknown while it waits for a block, and says that it waits', async () => {
    const { network, sender, start } = setup();
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', waits: true });
    expect(await start().unfinished()).toEqual(['order 1']);
    network.commit();
    expect(read(await start().resume('order 1')).is).toBe('committed');
    expect(await start().unfinished()).toEqual([]);
  });
});

describe('the five cases of row B09', () => {
  it('the answer is lost, and the payment committed', async () => {
    const { network, signer, sender } = setup();
    network.submitWay = () => 'lost_after';
    commitAtOnce(network);
    expect(read(await sender.send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('the answer is lost, and the payment never arrived', async () => {
    const { network, signer, sender } = setup();
    let lost = 3;
    network.submitWay = () => (lost-- > 0 ? 'lost_before' : 'pass');
    commitAtOnce(network);
    expect(read(await sender.send('order 1', pay(5))).is).toBe('committed');
    expect(network.submits()).toHaveLength(4);
    expect(new Set(network.submits()).size).toBe(1); // the same bytes
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('the bytes sent again are refused, for a balance that has since fallen', async () => {
    const { network, signer, sender, start } = setup();
    // The first copy reaches one node, whose answer is lost. The other node refuses the second.
    network.submitWay = () => (network.submits().length === 1 ? 'lost_after' : 'pass');
    network.after = () => {
      if (network.submits().length === 1) {
        network.at = 1;
        network.balances.set(payer.address, 1n);
      }
    };
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'insufficient_balance', waits: false });
    // The money comes back, and the first copy goes through after all.
    network.balances.set(payer.address, 10n);
    network.commit(0);
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('a replacement was signed, and the first payment committed after all', async () => {
    const { network, signer, sender, start } = setup();
    network.submitWay = () => 'lost_after';
    const first = read(await sender.send('order 1', pay(5)));
    expect(first.is).toBe('unknown');
    // The node holds the first and refuses the replacement, until the first is in a block.
    const second = read(await start().replace('order 1', pay(6)));
    expect(second).toMatchObject({ is: 'unknown', nonce: 0 });
    expect(second.txIds).toEqual([first.txIds[0], expect.any(String)]);
    network.commit();
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'committed', txId: first.txIds[0] });
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 2]);
  });

  it('another holder of the key used the nonce', async () => {
    const { network, signer, sender, start } = setup();
    // The other device's payment is in a block before this one arrives.
    network.after = ({ url }) => {
      if (url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    const first = read(await sender.send('order 1', pay(5)));
    expect(first).toMatchObject({ is: 'cannotCommit', nonce: 0 });
    expect(signer.signed).toHaveLength(1); // it never signs again by itself
    network.after = () => network.commit();
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'committed', nonce: 1 });
    expect([paid(network), signer.signed.length]).toEqual([['5'], 2]);
  });
});

/** A store that takes `writes` writes and then fails, as when the app ends there. */
const failsAfter = (store: ReturnType<typeof disk>, writes: number) => ({
  getItem: store.getItem,
  setItem: (name: string, value: string) => {
    if (writes-- <= 0) throw new Error('disk');
    store.setItem(name, value);
  },
});
const mandate: TransactionBuilder = ({ from, nonce }) =>
  buildMandateCreate(CHAIN, { from, nonce, payee: shop, capPerPeriod: '5', periodBlocks: 10, termBlocks: 100 });

/** What a payment paid to `to`, over all blocks. */
const paidTo = (network: FakeNetwork, to: string): string[] =>
  [...network.chain.values()].map(({ signed }) => signed.tx.body as { to: string; amount: bigint }).filter((body) => body.to === to).map(({ amount }) => String(amount));

/** What every tab sees at once, as the database of a browser. */
const shared = () => {
  const kept = new Map<string, Last>();
  return { kept, get: async (name: string): Promise<Last> => kept.get(name) ?? { rev: 0 }, set: async (name: string, last: Last) => void (last.rev >= (kept.get(name)?.rev ?? 0) && kept.set(name, last)) };
};
const use = (kept: ReturnType<typeof shared> | { get: () => Promise<never>; set: () => Promise<never> } | undefined): void =>
  void vi.mocked(revisions).mockImplementation(() => kept as never);


describe('what the fourth review found', () => {
  const own = wallet(0xc3).address;
  /** A payment of the app to itself, which uses a nonce up. */
  const settle: TransactionBuilder = ({ from, nonce }) => buildInstantPayment(CHAIN, { from, nonce, to: own, amount: '1' });
  const withTabs = async (work: (tabs: ReturnType<typeof shared>) => Promise<void>): Promise<void> => {
    const tabs = shared();
    use(tabs);
    try {
      await work(tabs);
    } finally {
      use(undefined);
    }
  };
  /** Recover, and declare the history read. */
  const recovered = async (sender: SafeSender, options: Parameters<SafeSender['recover']>[0] = { settle }): Promise<{ settledBelow: number; lost: string[] }> => {
    const found = await sender.recover(options);
    await sender.confirmHistoryRead(found.settledBelow);
    return found;
  };
  /** Send as an app does that waits for another tab to end the recovery. */
  const sendOnce = async (send: () => Promise<SendOutcome>): Promise<SendOutcome> => {
    for (;;) {
      try {
        return await send();
      } catch (error) {
        if ((error as CerebralError).details?.reason !== 'history_not_read') throw error;
        await new Promise((done) => setTimeout(done, 1));
      }
    }
  };
  const reasonOf = async (work: Promise<unknown>): Promise<string | undefined> => (await failure(work)).details?.reason;

  it('a cleared store is refused by every call, with its cause, until the app recovers it', () =>
    withTabs(async () => {
      const { network, store, sender, start } = setup();
      commitAtOnce(network);
      await sender.send('order A', pay(5));
      store.kept.clear();
      const calls = [
        () => start().send('order C', pay(7)), () => start().resume('order A'), () => start().unfinished(), () => start().forget('order A'),
        () => start().replace('order A', pay(1)),
      ];
      for (const call of calls) {
        const error = await failure(call());
        expect(error.details?.reason).toBe('store_lost');
        expect(error.message).toMatch(/cleared.*sessionStorage.*recover/s);
      }
      expect(await recovered(start(), {})).toEqual({ settledBelow: 1, lost: [] }); // its nonce is used: nothing is open
      expect(read(await start().send('order C', pay(7)))).toMatchObject({ is: 'committed', nonce: 1 });
    }), 60_000);

  it('a lost payment that may still commit is settled before anything is paid again', () =>
    withTabs(async () => {
      const { network, store, signer, sender, start } = setup();
      await sender.send('order A', pay(5)); // it waits in the pool of a node, at nonce 0
      network.submitWay = () => 'lost_before';
      await start().send('order B', pay(6)); // and this one never arrived, at nonce 1
      const lost = network.submits().at(-1) as string;
      network.submitWay = () => 'pass';
      store.kept.clear();
      const signed = signer.signed.length;
      const error = await failure(start().recover());
      // Asked without settle it says what it takes, and spends and writes nothing.
      expect(error.details).toMatchObject({ reason: 'not_settled', unsettled: 2 });
      expect(error.message).toContain('0 to 1');
      expect([signer.signed.length, store.kept.size]).toEqual([signed, 0]);
      network.after = () => network.commit();
      expect(await recovered(start())).toEqual({ settledBelow: 2, lost: [] });
      // Nonce 0 went to the lost payment, which the history shows, and nonce 1 to the app's own.
      expect([paidTo(network, shop), paidTo(network, own)]).toEqual([['5'], ['1']]);
      // Now the app pays order B again. Its lost copy can do nothing any more.
      expect(read(await start().send('order B', pay(6)))).toMatchObject({ is: 'committed', nonce: 2 });
      network.submit(lost);
      network.commit();
      expect(paidTo(network, shop)).toEqual(['5', '6']);
    }), 30_000);

  it('where nobody knows how far the lost ones went, it goes as far as a node can hold any', async () => {
    const { network, store, sender, start } = setup();
    await sender.send('order A', pay(5));
    const [[name]] = [...store.kept] as [[string, string]];
    store.kept.set(name, '{"broken');
    network.after = () => network.commit();
    expect(await reasonOf(start().send('order B', pay(5)))).toBe('store_unreadable');
    expect(await reasonOf(start().recover())).toBe('not_settled');
    expect(await recovered(start(), { settle, waitMs: 5_000 })).toEqual({ settledBelow: 17, lost: [] });
    // The lost one has committed by now, so 15 above the next nonce is 16.
    expect([paidTo(network, shop), paidTo(network, own).length]).toEqual([['5'], 16]);
    // What was there is kept aside, and not thrown away.
    expect([...store.kept].filter(([other]) => other !== name)).toEqual([[expect.stringContaining(`${name}:lost:`), '{"broken']]);
    expect(read(await start().send('order B', pay(5)))).toMatchObject({ is: 'committed', nonce: 17 });
  });

  it('believes nothing of an old or a damaged record, and tells the names that it still has', () =>
    withTabs(async (tabs) => {
      for (const how of ['old', 'damaged', 'cut off']) {
        const { network, store, sender, start } = setup();
        commitAtOnce(network);
        await sender.send('order A', pay(5));
        const [[key, old]] = [...store.kept] as [[string, string]];
        await start().send('order "B"', pay(6));
        const now = store.kept.get(key) as string;
        store.kept.set(key, how === 'old' ? old : how === 'damaged' ? now.replace(/"id":"./, '"id":"x') : now.slice(0, -40));
        const lost = how === 'old' ? ['order A'] : ['order A', 'order "B"'];
        expect([how, await start().recover({ settle })]).toEqual([how, { settledBelow: 2, lost }]);
        await start().confirmHistoryRead(2);
        // The app has declared what it knows. A name is free again, and stands for nothing that the old record said.
        expect(read(await start().send('order A', pay(7)))).toMatchObject({ is: 'committed', nonce: 2 });
        // Only one that does not read is worth the room of a second copy.
        expect([...store.kept.keys()].filter((other) => other.includes(':lost:'))).toHaveLength(how === 'old' ? 0 : 1);
        tabs.kept.clear();
      }
    }), 30_000);

  it('refuses everything until the app says that it has read the history, after a restart and in every tab', () =>
    withTabs(async () => {
      const { network, store, signer, sender, start } = setup();
      commitAtOnce(network);
      await sender.send('order A', pay(5));
      const [key] = [...store.kept.keys()] as [string];
      store.kept.clear();
      expect(await start().recover()).toEqual({ settledBelow: 1, lost: [] });
      // The app is ended before it has read the history. Its start-up sends each order that has no outcome.
      const before = store.kept.get(key);
      const calls = [
        () => start().send('order A', pay(5)), () => start().send('order B', pay(6)), () => start().resume('order A'), () => start().replace('order A', pay(1)),
        () => start().forget('order A'), () => start().unfinished(),
      ];
      for (const call of calls) {
        const error = await failure(call());
        expect(error.details?.reason).toBe('history_not_read');
        expect(error.message).toMatch(/recover again.*history.*confirmHistoryRead/s);
      }
      // It finds its way back: the same answer, without a payment, a write or a node.
      network.instead = () => refusal(502, 'node_unreachable');
      expect(await start().recover({ settle })).toEqual({ settledBelow: 1, lost: [] });
      network.instead = () => undefined;
      expect([store.kept.get(key), signer.signed.length, paid(network)]).toEqual([before, 1, ['5']]);
      // The declaration is of this recovery and no other.
      for (const other of [0, 2, NaN, undefined as never]) expect(await reasonOf(start().confirmHistoryRead(other))).toBe('other_recovery');
      expect(await reasonOf(start().send('order B', pay(6)))).toBe('history_not_read');
      await start().confirmHistoryRead(1);
      // Under a new number, or another tab could take the record from before for the last one.
      const numberOf = (text: string | undefined): number => JSON.parse(text ?? '{}').rev;
      expect(numberOf(store.kept.get(key))).toBeGreaterThan(numberOf(before));
      await start().confirmHistoryRead(1); // the app was ended before it knew
      expect(read(await start().send('order B', pay(6)))).toMatchObject({ is: 'committed', nonce: 1 });
      expect(await reasonOf(start().recover({ settle }))).toBe('nothing_lost');
      store.kept.clear();
      expect(await reasonOf(start().confirmHistoryRead(1))).toBe('store_lost');
    }), 30_000);

  it('takes no declaration before the recovery has ended', async () => {
    const { network, start } = setup();
    network.submitWay = () => 'lost_before';
    expect(await reasonOf(start().recover({ settle, waitMs: 20 }))).toBe('not_settled');
    expect(await reasonOf(start().confirmHistoryRead(16))).toBe('store_lost');
    expect(await reasonOf(setup().sender.confirmHistoryRead(16))).toBe('other_recovery'); // nor for a store that knows of none
  });

  it('takes a count up again as no more certain than it was', async () => {
    const { network, start } = setup();
    network.nonces.set(payer.address, 10);
    network.submitWay = () => 'lost_before';
    network.instead = ({ url }) =>
      url.includes('/accounts/') ? answer(200, { account: payer.address, balance: '9', nonce: 2, exists: true, held_incoming: '0', held_outgoing: '0' }) : undefined;
    expect((await failure(start().recover({ settle, waitMs: 20 }))).details?.unsettled).toBe(16);
    network.instead = () => undefined; // the node has caught up
    network.submitWay = () => 'pass';
    network.after = () => network.commit();
    expect(await start().recover({ settle, waitMs: 5_000 })).toMatchObject({ settledBelow: 26 });
  });

  it('goes by no older recovery than the last', () =>
    withTabs(async (tabs) => {
      const { network, store, sender, start } = setup();
      commitAtOnce(network);
      await sender.send('order A', pay(5));
      const [key] = [...store.kept.keys()] as [string];
      store.kept.clear();
      await start().recover();
      const old = store.kept.get(key) as string;
      await start().confirmHistoryRead(1);
      await start().send('order B', pay(6));
      store.kept.set(key, old); // the store loses what came after
      expect(await reasonOf(start().send('order B', pay(6)))).toBe('store_lost');
      expect(await start().recover()).toEqual({ settledBelow: 2, lost: [] });
      expect(tabs.kept.get(key)?.below).toBe(2);
    }), 30_000);

  it('does not say how many payments it takes before it knows', () =>
    withTabs(async (tabs) => {
      const { network, start } = setup();
      await tabs.set(`cerebral-sends:${CHAIN}:${payer.address}`, { rev: 9, below: 500 });
      network.instead = () => refusal(502, 'node_unreachable');
      const error = await failure(start().recover({ waitMs: 50 }));
      expect(error.details).toEqual({ reason: 'not_settled' });
      expect(error.message).toContain('node_unreachable');
    }), 30_000);

  it('goes on in a store that has no room for a second copy', async () => {
    const { network, store, sender, start } = setup();
    commitAtOnce(network);
    await sender.send('order A', pay(5));
    const [[key, text]] = [...store.kept] as [[string, string]];
    store.kept.set(key, text.slice(0, -40));
    const full = {
      getItem: store.getItem,
      setItem: (name: string, value: string) => {
        if ([...store.kept].reduce((sum, [other, one]) => sum + (other === name ? 0 : one.length), value.length) > text.length) throw new Error('quota');
        store.setItem(name, value);
      },
    };
    expect(await recovered(start({ store: full }), { settle, waitMs: 5_000 })).toEqual({ settledBelow: 17, lost: ['order A'] });
    expect([...store.kept.keys()]).toEqual([key]);
  });

  describe('an old copy that was put back', () => {
    const old = { settle, waitMs: 5_000, restored: 'the backup of Monday' };
    /** An account that paid A, was copied, paid B, and was put back to the copy, in Node or React Native. */
    const putBack = async () => {
      const made = setup();
      commitAtOnce(made.network);
      await made.sender.send('order A', pay(5));
      const [[key, copy]] = [...made.store.kept] as [[string, string]];
      await made.start().send('order B', pay(6));
      made.store.kept.set(key, copy);
      return { ...made, key, copy };
    };

    it('reads well, and only the app can say that it is old', async () => {
      const { network, store, signer, start, key, copy } = await putBack();
      const error = await failure(start().recover({ settle }));
      expect(error.details?.reason).toBe('nothing_lost');
      expect(error.message).toMatch(/no proof.*backup.*restored/s);
      // Without settle it says what it takes, and changes nothing.
      expect((await failure(start().recover({ restored: 'Monday' }))).details).toEqual({ reason: 'not_settled', unsettled: 16 });
      expect([store.kept.get(key), signer.signed.length]).toEqual([copy, 2]);
      expect(await start().recover(old)).toEqual({ settledBelow: 18, lost: ['order A'] });
      expect(paidTo(network, own)).toHaveLength(16);
      expect(await reasonOf(start().send('order B', pay(6)))).toBe('history_not_read');
      // Ended here, it is called as before and goes on. It does not begin again.
      expect(await start().recover(old)).toEqual({ settledBelow: 18, lost: ['order A'] });
      expect(paidTo(network, own)).toHaveLength(16);
      await start().confirmHistoryRead(18);
      expect(read(await start().send('order C', pay(7)))).toMatchObject({ is: 'committed', nonce: 18 });
      expect(paidTo(network, shop)).toEqual(['5', '6', '7']);
    });

    it('goes on to the same nonce when it was broken off, with the word and without', async () => {
      for (const restored of [old.restored, undefined]) {
        const { network, start } = await putBack();
        let asked = 0;
        const person = { sign: async (payload: Parameters<typeof payer.sign>[0]) => {
          if ((asked += 1) === 10) throw new Error('the user said no');
          return wallet(0xa1).sign(payload);
        } };
        await expect(start({ signer: person }).recover(old)).rejects.toThrow('the user said no');
        expect(await reasonOf(start().send('order B', pay(6)))).toBe('store_lost');
        expect(await start().recover({ ...old, restored })).toEqual({ settledBelow: 18, lost: ['order A'] });
        expect(await start().recover(old)).toEqual({ settledBelow: 18, lost: ['order A'] }); // it is the same one still
        expect(paidTo(network, own)).toHaveLength(16);
      }
    });

    it('takes a word that is none for a mistake', async () => {
      const { network, start } = await putBack();
      for (const word of ['', true, false, 1, null, {}]) {
        const error = await failure(start().recover({ settle, restored: word as never }));
        expect([error.code, error.message]).toEqual([CerebralErrorCode.InvalidArgument, expect.stringContaining('restored must be')]);
      }
      expect(await reasonOf(start().recover({ settle, restored: undefined }))).toBe('nothing_lost');
      expect(paidTo(network, own)).toEqual([]);
    });

    it('does not begin on a recovery that the copy holds, and says so', async () => {
      for (const ends of [true, false]) {
        const { network, store, start } = setup();
        commitAtOnce(network);
        await start().send('order A', pay(5));
        store.kept.clear();
        const refuses = { sign: async () => Promise.reject(new Error('the user said no')) };
        await start(ends ? {} : { signer: refuses }).recover({ settle, waitMs: 5_000 }).catch(() => undefined);
        const [[key, copy]] = [...store.kept] as [[string, string]];
        const before = network.submits().length;
        const error = await failure(start().recover(old));
        expect(error.details?.reason).toBe('recovery_begun');
        expect(error.message).toMatch(/without restored.*confirmHistoryRead.*again/s);
        expect([store.kept.get(key), network.submits().length]).toEqual([copy, before]);
        // The way that the message names: end that one, and then say it.
        await recovered(start(), { settle, waitMs: 5_000 });
        const { settledBelow } = await start().recover(old);
        expect(settledBelow).toBe(network.nonce(payer.address));
        expect(paidTo(network, own)).toHaveLength(32);
      }
    });

    it('takes a recovery of another time for the old thing that it is', async () => {
      const { network, store, start, key } = await putBack();
      await start().recover(old);
      const copy = store.kept.get(key) as string; // the backup of Tuesday, made before the history was read
      await start().confirmHistoryRead(18);
      network.submitWay = () => 'lost_before';
      await start().send('order C', pay(7));
      const late = network.submits().at(-1) as string;
      network.submitWay = () => 'pass';
      store.kept.set(key, copy);
      const tuesday = { ...old, restored: 'the backup of Tuesday' };
      expect(await reasonOf(start().recover(tuesday))).toBe('recovery_begun');
      expect(await recovered(start())).toMatchObject({ settledBelow: 18 }); // which knows nothing of order C
      expect(await recovered(start(), tuesday)).toMatchObject({ settledBelow: 34 });
      expect(read(await start().send('order C', pay(7))).is).toBe('committed');
      network.submit(late);
      network.commit();
      expect(paidTo(network, shop)).toEqual(['5', '6', '7']);
    });

    it('costs payments and nothing else when the record was not old', async () => {
      const { network, sender, start } = setup();
      network.submitWay = () => 'pass';
      await sender.send('order A', pay(5)); // it waits in a node
      network.after = () => network.commit();
      const { settledBelow, lost } = await start().recover(old);
      expect(lost).toEqual(['order A']);
      expect(paidTo(network, shop)).toEqual(['5']); // which the history shows
      await start().confirmHistoryRead(settledBelow);
      expect(read(await start().send('order B', pay(6))).is).toBe('committed');
      expect(paidTo(network, shop)).toEqual(['5', '6']);
    });

    it('settles a payment made after the copy that still waits', async () => {
      const { network, store, start } = setup();
      await start().send('order A', pay(5));
      network.commit();
      const [[key, copy]] = [...store.kept] as [[string, string]];
      network.submitWay = () => 'lost_before';
      await start().send('order B', pay(6));
      const late = network.submits().at(-1) as string;
      store.kept.set(key, copy);
      network.submitWay = () => 'pass';
      network.after = () => network.commit();
      const { settledBelow } = await recovered(start(), old);
      expect(settledBelow).toBeGreaterThanOrEqual(17);
      expect(read(await start().send('order B', pay(6))).is).toBe('committed');
      network.submit(late);
      network.commit();
      expect(paidTo(network, shop)).toEqual(['5', '6']);
    });

    it('goes further where the record or the database knows more, and believes neither to be the last word', () =>
      withTabs(async (tabs) => {
        const { network, store, start } = setup();
        network.submitWay = () => 'lost_before';
        for (let i = 0; i < 20; i += 1) await start({ waitMs: 1 }).send(`order ${i}`, pay(1));
        const [key] = [...store.kept.keys()] as [string];
        const cost = async () => (await failure(start().recover({ restored: 'Monday' }))).details?.unsettled;
        expect(await cost()).toBe(20);
        await tabs.set(key, { rev: tabs.kept.get(key)?.rev ?? 0, below: 30 });
        expect(await cost()).toBe(30);
        // The folder of a browser was copied with its database, and both know of nonce 0 alone.
        const other = setup();
        commitAtOnce(other.network);
        tabs.kept.clear();
        await other.sender.send('order A', pay(5));
        const { details } = await failure(other.start().recover({ restored: 'Monday' }));
        expect(details?.unsettled).toBe(16);
        // And a record that is gone is no better known for it.
        other.store.kept.clear();
        expect((await failure(other.start().recover({ restored: 'Monday' }))).details?.unsettled).toBe(16);
      }), 60_000);
  });

  it('refuses a name that another tab was about to pay while the store was recovered', () =>
    withTabs(async () => {
      const { network, store, signer, sender, start } = setup();
      commitAtOnce(network);
      await sender.send('order A', pay(5));
      const [[key, old]] = [...store.kept] as [[string, string]];
      await start().send('order B', pay(6));
      store.kept.set(key, old.replaceAll('order A', 'order C'));
      const recovering = start().recover({ settle });
      const late = failure(start({ staleMs: 1_000 }).send('order C', pay(8)));
      expect(await recovering).toEqual({ settledBelow: 2, lost: ['order C'] });
      expect((await late).details?.reason).toBe('history_not_read');
      expect(signer.signed).toHaveLength(2); // and nobody was asked to approve it
    }), 30_000);

  it('refuses a name that was lost while its call waited for its turn', () =>
    withTabs(async () => {
      const { network, store, signer, sender, start } = setup({ staleMs: 200 });
      commitAtOnce(network);
      await sender.send('order A', pay(5));
      const [[key, old]] = [...store.kept] as [[string, string]];
      let no: (error: Error) => void = () => undefined;
      const first = expect(start({ signer: { sign: () => new Promise((_, fail) => (no = fail)) } }).send('order B', pay(6))).rejects.toThrow('the user said no');
      await new Promise((done) => setTimeout(done, 10));
      const recovering = start().recover({ settle });
      await new Promise((done) => setTimeout(done, 10));
      const late = failure(start().send('order C', pay(8))); // it finds no such name yet, and waits to sign
      await new Promise((done) => setTimeout(done, 10));
      store.kept.set(key, JSON.stringify({ ...JSON.parse(old), rev: 1 }).replaceAll('order A', 'order C'));
      no(new Error('the user said no'));
      await first;
      expect(await recovering).toEqual({ settledBelow: 1, lost: ['order C'] });
      expect((await late).details?.reason).toBe('history_not_read');
      expect(signer.signed).toHaveLength(1);
    }), 30_000);

  it('begins a record that is newer than the lost one, and never goes back to a nonce of that', () =>
    withTabs(async (tabs) => {
      const { network, store, sender, start } = setup();
      commitAtOnce(network);
      await sender.send('order A', pay(5));
      await start().send('order B', pay(6));
      const [name, { rev }] = [...tabs.kept][0] as [string, Last];
      store.kept.clear();
      expect(await recovered(start(), {})).toEqual({ settledBelow: 2, lost: [] });
      expect(JSON.parse(store.kept.get(name) as string).rev).toBeGreaterThan(rev);
      network.stuck[0] = 1; // a node that has fallen behind says that the nonce is 0
      expect(read(await start().send('order C', pay(7))).nonce).toBe(2);
    }));

  it('settles nothing by a network that takes the place of its own meanwhile', () =>
    withTabs(async () => {
      const { network, store, sender, start } = setup();
      network.submitWay = () => 'lost_before';
      await sender.send('order A', pay(5));
      store.kept.clear();
      network.after = ({ url }) => {
        if (!url.endsWith('/submit_tx')) return;
        network.chainId = 'dd'.repeat(32);
        network.nonces.set(payer.address, 9);
      };
      expect(await reasonOf(start().recover({ settle }))).toBe('wrong_chain');
      expect(await reasonOf(start().send('order B', pay(5)))).toBe('store_lost');
    }));

  it('never touches a record that reads and is the last', () =>
    withTabs(async () => {
      const { network, store, sender, start } = setup();
      await sender.send('order A', pay(5));
      const before = [...store.kept];
      expect(await reasonOf(start().recover({ settle }))).toBe('nothing_lost');
      expect([[...store.kept], network.submits().length > 0]).toEqual([before, true]);
      network.commit();
      expect(read(await start().resume('order A')).is).toBe('committed');
      expect(paidTo(network, own)).toEqual([]);
    }));

  it('waits for a person who is asked, and holds up those that would be', async () => {
    const { network, store, start } = setup({ waitMs: 1_000 });
    let go: () => void = () => undefined;
    const slow = wallet(0xa1);
    const person = { sign: async (payload: Parameters<typeof slow.sign>[0]) => (await new Promise<void>((done) => (go = done)), slow.sign(payload)) };
    const running = start({ signer: person }).send('order A', pay(5));
    await new Promise((done) => setTimeout(done, 10));
    const recovering = reasonOf(start().recover({ settle }));
    network.after = () => network.commit();
    go();
    expect(read(await running).is).toBe('committed');
    expect(await recovering).toBe('nothing_lost');
    store.kept.clear();
    const [, late] = await Promise.all([recovered(start(), { settle, waitMs: 5_000 }), new Promise((done) => setTimeout(done, 5)).then(() => sendOnce(() => start({ staleMs: 5_000 }).send('order B', pay(6))))]);
    expect(read(late)).toMatchObject({ is: 'committed', nonce: 17 });
  });

  it('may be ended and called again, and goes on to the same nonce', async () => {
    const { network, store, start } = setup();
    network.after = () => network.commit();
    let asked = 0;
    const person = { sign: async (payload: Parameters<typeof payer.sign>[0]) => {
      if ((asked += 1) === 10) throw new Error('the user said no');
      return wallet(0xa1).sign(payload);
    } };
    await expect(start({ signer: person }).recover({ settle, waitMs: 5_000 })).rejects.toThrow('the user said no');
    expect(paidTo(network, own)).toHaveLength(9);
    // Until it is done nothing else is paid, though a store in Node does not show that it was lost.
    expect(await reasonOf(start().send('order A', pay(5)))).toBe('store_lost');
    expect((await failure(start().recover())).details?.unsettled).toBe(7);
    store.kept.set('other', 'untouched');
    expect(await recovered(start(), { settle, waitMs: 5_000 })).toEqual({ settledBelow: 16, lost: [] });
    expect(paidTo(network, own)).toHaveLength(16);
    expect(read(await start().send('order A', pay(5)))).toMatchObject({ is: 'committed', nonce: 16 });
  });

  it('says what an ended recovery may have sent, and why it ended', () =>
    withTabs(async () => {
      const { network, store, sender, start } = setup();
      network.submitWay = () => 'lost_before';
      await sender.send('order A', pay(5));
      store.kept.clear();
      const late = await failure(start().recover({ settle, waitMs: 30 }));
      expect(late.details?.reason).toBe('not_settled');
      expect(late.message).toMatch(/time ran out/);
      expect(late.message).not.toMatch(/abort/);
      const stop = new AbortController();
      network.after = ({ url }) => void (url.endsWith('/submit_tx') && stop.abort());
      const ended = await failure(start().recover({ settle, signal: stop.signal }));
      expect(ended.code).toBe(CerebralErrorCode.Aborted);
      expect(ended.message).toMatch(/settle may have left/);
      expect(ended.message).not.toMatch(/sent nothing/);
      network.submitWay = () => 'pass';
      network.chainId = 'dd'.repeat(32);
      network.after = () => network.commit();
      expect(await reasonOf(start().recover({ settle }))).toBe('wrong_chain');
      network.chainId = CHAIN;
      expect(await start().recover({ settle })).toEqual({ settledBelow: 1, lost: [] });
    }), 60_000);

  it('gives a person all the time they need to approve', async () => {
    const { network, start } = setup();
    network.after = () => network.commit();
    let asked = 0;
    const slow = { sign: async (payload: Parameters<typeof payer.sign>[0]) => ((asked += 1) < 3 && (await new Promise((done) => setTimeout(done, 80))), wallet(0xa1).sign(payload)) };
    expect(await start({ signer: slow }).recover({ settle, waitMs: 60 })).toMatchObject({ settledBelow: 16 });
  });

  it('says what it takes before it spends, for a new account too', async () => {
    const { network, store, signer, start } = setup();
    const error = await failure(start().recover());
    expect(error.details).toMatchObject({ reason: 'not_settled', unsettled: 16 });
    expect([signer.signed.length, network.submits().length, store.kept.size]).toEqual([0, 0, 0]);
  });

  it('counts anew when a node was behind as it began', async () => {
    for (const nonce of [10, 30]) {
      const { network, start } = setup();
      network.nonces.set(payer.address, nonce);
      network.after = () => network.commit();
      let reads = 0;
      network.instead = ({ url }) =>
        url.includes('/accounts/') && (reads += 1) === 1
          ? answer(200, { account: payer.address, balance: '9', nonce: 2, exists: true, held_incoming: '0', held_outgoing: '0' })
          : undefined;
      // Only a payment of its own in a block shows how far the chain was, and a node holds none 16 or more above that.
      expect(await start().recover({ settle, waitMs: 5_000 })).toEqual({ settledBelow: nonce + 16, lost: [] });
      expect(paidTo(network, own)).toHaveLength(16);
    }
  });

  it('keeps a count that is not certain out of the database', () =>
    withTabs(async (tabs) => {
      const { network, store, start } = setup();
      network.submitWay = () => 'lost_before';
      await failure(start().recover({ settle, waitMs: 20 }));
      expect([...tabs.kept.values()].map(({ below }) => below)).toEqual([undefined]);
      store.kept.clear(); // and the store is cleared once more
      network.nonces.set(payer.address, 20);
      network.submitWay = () => 'pass';
      network.after = () => network.commit();
      expect(await start().recover({ settle, waitMs: 5_000 })).toMatchObject({ settledBelow: 36 });
    }), 30_000);

  it('settles nothing for a payment that no node ever takes', () =>
    withTabs(async () => {
      const { network, store, sender, start } = setup();
      network.instead = ({ url }) => (url.endsWith('/submit_tx') ? refusal(400, 'zero_amount') : undefined);
      expect(read(await sender.send('order A', pay(5))).is).toBe('refused');
      store.kept.clear();
      expect(await start().recover()).toEqual({ settledBelow: 0, lost: [] });
    }));

  it('goes as far as the old record says that a payment was sent', async () => {
    const { network, store, start } = setup();
    network.submitWay = () => 'lost_before';
    for (let i = 0; i < 20; i += 1) await start({ waitMs: 1 }).send(`order ${i}`, pay(1));
    const [[key, text]] = [...store.kept] as [[string, string]];
    store.kept.set(key, text.replace('"floor":0', '"floor":"0"'));
    const { details } = await failure(start().recover());
    expect(details?.unsettled).toBe(20);
  });

  it('sends nothing any more for a call whose record is gone', async () => {
    const { network, store, start } = setup();
    // The pool takes nothing that is 16 or more ahead, and the call goes on trying.
    network.submitWay = (raw) => (Number(decodeSignedTx(hexToBytes(raw)).tx.nonce) >= network.nonce(payer.address) + 16 ? 'lost_before' : 'pass');
    for (let i = 0; i < 16; i += 1) await start({ waitMs: 3 }).send(`order ${i}`, pay(1));
    const running = start({ waitMs: 400 }).send('far', pay(5));
    await new Promise((done) => setTimeout(done, 20));
    store.kept.clear();
    network.after = () => network.commit();
    await recovered(start(), { settle, waitMs: 5_000 });
    // The history shows no payment of it, so the app pays it again.
    expect(paidTo(network, shop)).not.toContain('5');
    expect(read(await start().send('far', pay(5))).is).toBe('committed');
    expect(read(await running)).toMatchObject({ is: 'unknown', reason: 'store_lost' });
    network.commit();
    expect(paidTo(network, shop).filter((amount) => amount === '5')).toHaveLength(1);
  });

  it('tells the other tabs of a record before it goes by it, also when the tab that wrote it did not live to', () =>
    withTabs(async (tabs) => {
      const { network, store, sender, start } = setup();
      network.submitWay = () => 'lost_before';
      const before = tabs.set;
      let writes = 0;
      tabs.set = async (name, last) => ((writes += 1) === 2 ? Promise.reject(new Error('the tab was closed')) : before(name, last));
      expect(read(await sender.send('order A', pay(5)))).toMatchObject({ is: 'unknown', reason: 'not_stored' });
      const old = JSON.parse([...store.kept.values()][0] as string);
      await start().resume('order A'); // it sends what the record says was to leave
      expect(network.submits().length).toBeGreaterThan(0);
      old.rev -= 1;
      old.payments[0].copies[0].sent = false;
      store.kept.set([...store.kept.keys()][0] as string, JSON.stringify(old)); // the store loses that write
      expect(await reasonOf(start().send('order A', pay(5)))).toBe('store_lost');
    }), 30_000);

  it('refuses a recovery that does not read', async () => {
    const { store, sender, start } = setup();
    await sender.send('order A', pay(5));
    const [[key, text]] = [...store.kept] as [[string, string]];
    const good = { below: 1, sure: true, done: true, lost: [] };
    for (const recovering of [null, { ...good, lost: 'x' }, { ...good, lost: [{ name: 1 }] }, { ...good, below: 'x' }, { ...good, sure: 1 }, { ...good, done: undefined }, { ...good, restored: 1 }]) {
      store.kept.set(key, JSON.stringify({ ...JSON.parse(text), recovering }));
      expect(await reasonOf(start().unfinished())).toBe('store_unreadable');
    }
  });

  it('says that the time ran out, and not that the app ended the call', async () => {
    const { network, start } = setup({ waitMs: 20 });
    network.instead = () => undefined;
    // The first submit takes longer than the call has.
    const gateway = new GatewayClient({
      baseUrl: 'https://gateway.example', readRetries: 0,
      fetch: async (url, init) => (url.endsWith('/submit_tx') && (await new Promise((done) => setTimeout(done, 60))), network.fetch(url, init)),
    });
    expect(read(await start({ gateway }).send('order A', pay(5)))).toMatchObject({ is: 'unknown', reason: 'time_up' });
    expect(read(await start({ gateway }).send('order A', pay(5), { signal: AbortSignal.timeout(5) }))).toMatchObject({ is: 'unknown', reason: 'aborted' });
    // What the last whole round learned is worth more than that.
    const busy = setup({ waitMs: 60 });
    busy.network.submitWay = () => 'lost_before';
    expect(read(await busy.sender.send('order A', pay(5)))).toMatchObject({ is: 'unknown', reason: 'gateway_unreachable' });
    busy.network.submitWay = () => 'pass';
    const waiting = read(await busy.start().send('order A', pay(5)));
    expect([waiting.is, waiting.waits, waiting.reason]).toEqual(['unknown', true, undefined]);
  });

  it('asks nobody to approve once the app has ended the call', async () => {
    const { signer, start } = setup();
    const stop = new AbortController();
    const build: TransactionBuilder = (slot) => (stop.abort(), pay(5)(slot));
    expect((await failure(start().send('order A', build, { signal: stop.signal }))).code).toBe(CerebralErrorCode.Aborted);
    expect(signer.signed).toEqual([]);
  });
});

describe('what the third review found', () => {
  /** A refusal for good of the first submit, for what the builders let through and a network does not. */
  const refuseOnce = (network: FakeNetwork): void => {
    let once = true;
    network.instead = ({ url }) => (once && url.endsWith('/submit_tx') ? ((once = false), refusal(400, 'window_out_of_range')) : undefined);
  };

  it('replace is for a payment that may commit, and names the way for any other', async () => {
    const { network, store, signer, sender, start } = setup();
    refuseOnce(network);
    expect(read(await sender.send('refused', pay(5))).is).toBe('refused');
    commitAtOnce(network);
    network.after = ({ url }) => {
      if (url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    expect(read(await start().send('cannot commit', pay(5))).is).toBe('cannotCommit');
    commitAtOnce(network);
    await start({ store: failsAfter(store, 1) }).send('never sent', pay(5));
    const [asked, sent] = [signer.signed.length, network.submits().length];
    for (const [name, way] of [['refused', 'forget'], ['cannot commit', 'forget'], ['never sent', 'send again']] as const) {
      const error = await failure(start().replace(name, pay(6)));
      expect([name, error.details?.reason]).toEqual([name, 'nothing_to_replace']);
      expect(error.message).toContain(way);
      expect(error.message).toContain('Nothing of it');
    }
    expect([signer.signed.length, network.submits().length]).toEqual([asked, sent]);
  });

  it('replace of one that was said not to commit answers what became of it, when it went through after all', async () => {
    const { network, sender, start } = setup();
    commitAtOnce(network);
    network.submitWay = () => (network.submits().length === 1 ? 'lost_after' : 'pass');
    network.instead = ({ url }) => (url.includes('/v1/tx/') ? refusal(404, 'tx_not_found') : undefined);
    expect(read(await sender.send('order A', pay(5))).is).toBe('cannotCommit');
    network.stuck[0] = 1;
    expect(read(await start().replace('order A', pay(6)))).toMatchObject({ is: 'unknown', reason: 'node_behind' });
    expect((await failure(start().forget('order A'))).details?.reason).toBe('not_over');
    network.stuck[0] = Infinity;
    network.instead = () => undefined;
    expect((await failure(start().forget('order A'))).details?.reason).toBe('not_over');
    expect(read(await start().replace('order A', pay(6))).is).toBe('committed');
    await start().forget('order A');
    expect(paid(network)).toEqual(['5']);
  });

  it('an app that does only what the README says pays each receiver once', async () => {
    const own = wallet(0xc3).address;
    /** The table of outcomes, followed to the letter. */
    const follow = async (sender: SafeSender, name: string, amount: number): Promise<string> => {
      let asked = pay(amount);
      let part = 0;
      let outcome = await sender.send(name, asked);
      for (let round = 0; round < 6; round += 1) {
        const next = outcome.match<(() => Promise<SendOutcome>) | string>({
          committed: () => 'deliver',
          unknown: ({ reason }) => (round === 3 && reason === 'insufficient_balance' ? () => sender.replace(name, pay(1, name === 'in part' ? shop : own)) : () => sender.resume(name)),
          refused: () => async () => {
            await sender.forget(name);
            asked = pay(amount - 1);
            return sender.send(name, asked);
          },
          cannotCommit: () => () => sender.send(name, asked),
          replaced: ({ paid }: any) => {
            // The receiver has what `paid` says and no more. What is still owed is paid under a new name.
            const owed = amount - (paid.to === shop ? Number(paid.amount) : 0);
            if (paid.to !== shop) return 'not paid';
            part += 1;
            return () => sender.send(`${name}, the rest ${part}`, pay(owed));
          },
        });
        if (typeof next === 'string') return next;
        outcome = await next();
      }
      return 'pending';
    };
    const cases: Array<[string, (network: FakeNetwork) => void, number, string, string[]]> = [
      ['refused', refuseOnce, 10, 'deliver', ['9']],
      ['no balance', () => undefined, 2_000_000, 'not paid', []],
      ['in part', (n) => { n.balances.set(payer.address, 500n); n.commit = ((commit) => () => { commit(); if (n.chain.size > 0) n.balances.set(payer.address, 5_000n); })(n.commit.bind(n)); }, 1_000, 'deliver', ['1', '999']],
      ['lost', (n) => (n.submitWay = () => (n.submits().length === 1 ? 'lost_after' : 'pass')), 10, 'deliver', ['10']],
      ['nonce taken', (n) => (n.instead = ({ url }) => (url.includes('/accounts/') && n.submits().length === 0 ? (setTimeout(() => n.nonces.set(payer.address, 1), 0), undefined) : undefined)), 10, 'deliver', ['10']],
    ];
    for (const [name, prepare, amount, end, received] of cases) {
      const { network, start } = setup();
      commitAtOnce(network);
      prepare(network);
      expect([name, await follow(start(), name, amount), paidTo(network, shop)]).toEqual([name, end, received]);
    }
  });

  it('another reference for a name in use is another payment', async () => {
    const { network, sender, start } = setup();
    const [first, second] = [randomReference(), randomReference()];
    const of = (reference: string): TransactionBuilder => (slot) => buildInstantPayment(CHAIN, { ...slot, to: shop, amount: '5', reference });
    await sender.send('rent', of(first));
    expect((await failure(start().send('rent', of(second)))).details?.reason).toBe('name_in_use');
    MADE_REFERENCES.clear(); // as a restart of the app does
    expect((await failure(start().send('rent', of(second)))).details?.reason).toBe('name_in_use');
    network.commit();
    expect(read(await start().send('rent', of(first))).is).toBe('committed');
    expect(read(await start().send('rent', pay(5))).is).toBe('committed'); // one that gives none takes that of the name
    expect((await failure(start().send('rent', of(second)))).details?.reason).toBe('name_in_use');
  });

  it('a reference that the app kept is refused after a restart until its payment is stored, and a new one pays once', async () => {
    const { network, sender, start } = setup();
    const of = (reference: string): TransactionBuilder => (slot) => buildInstantPayment(CHAIN, { ...slot, to: shop, amount: '5', reference });
    const kept = saltedReference('INV-1').reference;
    MADE_REFERENCES.clear(); // the app ended before the first send
    expect((await failure(sender.send('order 1', of(kept)))).details?.reason).toBe('reference_not_made');
    expect(network.submits()).toEqual([]);
    const drawn = saltedReference('INV-1').reference;
    await start().send('order 1', of(drawn));
    MADE_REFERENCES.clear(); // and once more, with the payment in the store
    network.commit();
    expect(read(await start().send('order 1', of(drawn))).is).toBe('committed');
    expect(paid(network)).toEqual(['5']);
    // Once it is forgotten the store holds nothing that vouches for it.
    await start().forget('order 1');
    MADE_REFERENCES.clear();
    expect((await failure(start().send('order 1', of(drawn)))).details?.reason).toBe('reference_not_made');
  });

  it('the name stands for what it was made for, and not for what replaced it', async () => {
    const { network, sender, start } = setup();
    await sender.send('order A', pay(5));
    await start().replace('order A', pay(6));
    expect((await failure(start().send('order A', pay(6)))).details?.reason).toBe('name_in_use');
    network.commit();
    expect(read(await start().send('order A', pay(5))).is).toBe('committed');
  });

  it('a builder that fails is told while nothing may have left', async () => {
    const { store, start } = setup();
    await start({ store: failsAfter(store, 1) }).send('order A', pay(5));
    const fails: TransactionBuilder = () => {
      throw new Error('a fault of the app');
    };
    await expect(start().send('order A', fails)).rejects.toThrow('a fault of the app');
  });

  it('a signer that never answers holds nothing up once the app gives up', async () => {
    const { network, store, signer, start } = setup();
    commitAtOnce(network);
    const never = { sign: () => new Promise<never>(() => undefined) };
    const stop = new AbortController();
    const first = failure(start({ signer: never }).send('order A', pay(5), { signal: stop.signal }));
    await new Promise((done) => setTimeout(done, 5));
    const gone = failure(start().send('order B', pay(6), { signal: AbortSignal.timeout(10) }));
    const second = start().send('order C', pay(7));
    const same = failure(start().send('order A', pay(5), { signal: AbortSignal.timeout(10) }));
    expect((await gone).code).toBe(CerebralErrorCode.Aborted);
    expect((await same).message).toContain('resume');
    stop.abort();
    expect((await first).code).toBe(CerebralErrorCode.Aborted);
    expect(read(await second).is).toBe('committed');
    expect(paid(network)).toEqual(['7']); // one that gave up while it waited does nothing later
    expect(signer.signed).toHaveLength(1); // and asks nobody to approve
    expect(JSON.parse([...store.kept.values()][0] as string).payments).toHaveLength(1);
  });

  it('a forget that gave up while it waited forgets nothing later', async () => {
    const { network, store, start } = setup();
    commitAtOnce(network);
    await start().send('order A', pay(5));
    let answers: () => void = () => undefined;
    const slow = { setItem: store.setItem, getItem: async (name: string) => (await new Promise<void>((done) => (answers = done)), store.getItem(name)) };
    const before = start({ store: slow }).resume('order A');
    await new Promise((done) => setTimeout(done, 5));
    expect((await failure(start().forget('order A', { signal: AbortSignal.timeout(10) }))).code).toBe(CerebralErrorCode.Aborted);
    answers();
    await before;
    await new Promise((done) => setTimeout(done, 20));
    expect(read(await start().resume('order A')).is).toBe('committed');
  });

  it('a store that never answers leaves the app an answer, which is unknown once the payment may be out', async () => {
    for (const [hangsAt, is] of [[1, 'aborted'], [2, 'unknown']] as const) {
      const { network, store, start } = setup();
      let writes = 0;
      let answers: () => void = () => undefined;
      const slow = {
        getItem: store.getItem,
        setItem: async (name: string, value: string) => {
          if (++writes === hangsAt) await new Promise<void>((done) => (answers = done));
          store.setItem(name, value);
        },
      };
      const call = start({ store: slow }).send('order A', pay(5), { signal: AbortSignal.timeout(20) });
      if (is === 'aborted') {
        expect((await failure(call)).code).toBe(CerebralErrorCode.Aborted);
      } else {
        expect(read(await call)).toMatchObject({ is: 'unknown', reason: 'aborted' });
      }
      answers();
      await new Promise((done) => setTimeout(done, 20));
      expect(network.submits()).toEqual([]);
      // What was told as ended is not sent by itself later.
      expect(await start().unfinished()).toEqual(is === 'aborted' ? [] : ['order A']);
      commitAtOnce(network);
      expect(read(await start().send('order A', pay(5))).is).toBe('committed');
      expect(paid(network)).toEqual(['5']);
    }
  });

  it('stops at another chain, and sends nothing there again', async () => {
    const { network, sender, start } = setup({ waitMs: 60_000 });
    network.submitWay = () => 'lost_before';
    expect(read(await sender.send('order A', pay(5), { waitMs: 20 })).is).toBe('unknown');
    network.submitWay = () => 'pass';
    network.chainId = 'dd'.repeat(32);
    const submits = network.submits().length;
    expect(read(await start().resume('order A'))).toMatchObject({ is: 'unknown', reason: 'wrong_chain' });
    expect(network.submits()).toHaveLength(submits);
    // The network changes after the chain was read: one refusal is enough.
    network.instead = ({ url }) =>
      url.endsWith('/chain/status')
        ? answer(200, { protocol_version: 5, chain_id: CHAIN, height: 1, head_hash: 'aa'.repeat(32), root_hash: 'bb'.repeat(32), mempool_size: 0, fee_refusals: 0 })
        : undefined;
    expect(read(await start().resume('order A'))).toMatchObject({ is: 'unknown', reason: 'wrong_chain' });
    expect(network.submits()).toHaveLength(submits + 1);
  });
});

describe('tabs whose store shows what was, a moment later', () => {
  it('waits until the store shows what another tab wrote last', async () => {
    const tabs = shared();
    use(tabs);
    try {
      const { network, store, start } = setup({ waitMs: 500 });
      commitAtOnce(network);
      const old = new Map<string, string>();
      // This tab reads what the store held before the last write, for some time.
      const behind = { getItem: (name: string) => old.get(name) ?? null, setItem: (name: string, value: string) => { old.set(name, value); store.setItem(name, value); } };
      expect(read(await start().send('order A', pay(5))).is).toBe('committed');
      setTimeout(() => store.kept.forEach((value, name) => old.set(name, value)), 30);
      const outcome = read(await start({ store: behind, staleMs: 1_000 }).send('order A', pay(5)));
      expect([outcome.is, outcome.nonce, paid(network)]).toEqual(['committed', 0, ['5']]);
      expect([...tabs.kept.values()][0]).toEqual({ rev: expect.any(Number), below: 1 });
    } finally {
      use(undefined);
    }
  });

  it('takes a store that never shows it for one that lost it, and pays nothing', async () => {
    use(shared());
    try {
      const { network, store, sender, start } = setup();
      await sender.send('order A', pay(5));
      store.kept.clear();
      const submits = network.submits().length;
      expect((await failure(start().send('order A', pay(5)))).details?.reason).toBe('store_lost');
      expect(network.submits()).toHaveLength(submits);
    } finally {
      use(undefined);
    }
  }, 10_000);

  it('sends nothing when the other tabs cannot be told, unless the app sees to them', async () => {
    const fails = async (): Promise<never> => Promise.reject(new Error('no database here'));
    use({ get: fails, set: fails });
    try {
      const { network, start } = setup();
      commitAtOnce(network);
      expect((await failure(start().send('order A', pay(5)))).details?.reason).toBe('lock_refused');
      expect(network.submits()).toEqual([]);
      use({ ...shared(), set: fails });
      expect((await failure(start().send('order A', pay(5)))).details?.reason).toBe('not_stored');
      expect(network.submits()).toEqual([]);
      use({ get: fails, set: fails });
      expect(read(await start({ withoutLocks: true }).send('order A', pay(5))).is).toBe('committed');
    } finally {
      use(undefined);
    }
  });
});

describe('what the second review found', () => {
  it('two names never share a transaction: a payment gets a reference of its own', async () => {
    const { network, store, start } = setup();
    commitAtOnce(network);
    await start({ store: failsAfter(store, 1) }).send('order A', pay(5)); // signed and never sent
    const second = read(await start().send('order B', pay(5)));
    const first = read(await start().send('order A', pay(5)));
    expect([first.is, second.is, first.txId === second.txId]).toEqual(['committed', 'committed', false]);
    expect(paid(network)).toEqual(['5', '5']);
    const references = [...network.chain.values()].map(({ signed }) => (signed.tx.body as { reference: string }).reference);
    expect(new Set([...references, '00'.repeat(32)]).size).toBe(3);
  });

  it('two names never share a transaction: a kind with no reference takes the next nonce', async () => {
    const { network, signer, store, start } = setup();
    await start({ store: failsAfter(store, 1) }).send('mandate A', mandate);
    const second = read(await start().send('mandate B', mandate));
    expect([second.is, second.nonce, signer.signed.length]).toEqual(['unknown', 1, 2]);
    network.after = () => network.commit();
    const first = read(await start().send('mandate A', mandate));
    expect([first.is, first.nonce]).toEqual(['committed', 0]);
    expect(read(await start().resume('mandate B'))).toMatchObject({ is: 'committed', nonce: 1 });
    expect(network.chain.size).toBe(2);
  });

  it('two names never share a transaction, though the other was stored while this one was signed', async () => {
    const { network, store, signer, start } = setup();
    const elsewhere = setup();
    await elsewhere.start({ store: failsAfter(elsewhere.store, 1) }).send('mandate A', mandate);
    let late = true;
    const slow = {
      sign: async (payload: Parameters<typeof signer.sign>[0]) => {
        if (late) elsewhere.store.kept.forEach((text, name) => store.kept.set(name, text));
        late = false;
        return signer.sign(payload);
      },
    };
    expect(read(await start({ signer: slow }).send('mandate B', mandate))).toMatchObject({ is: 'unknown', nonce: 1 });
    const { payments } = JSON.parse([...store.kept.values()][0] as string);
    expect(new Set(payments.flatMap((one: any) => one.copies).map((one: any) => one.id)).size).toBe(2);
    expect(network.chain.size).toBe(0);
  });

  it('two names never share a transaction: a replacement that is the one of another name is not signed for', async () => {
    const { network, store, signer, start } = setup();
    network.submitWay = () => 'lost_before';
    expect(read(await start().send('order B', pay(5)))).toMatchObject({ is: 'unknown', nonce: 0 });
    const [[name, before]] = [...store.kept] as [[string, string]];
    const elsewhere = setup();
    await elsewhere.start({ store: failsAfter(elsewhere.store, 1) }).send('mandate A', mandate);
    const both = JSON.parse(before);
    both.payments.push(...JSON.parse(elsewhere.store.kept.get(name) as string).payments);
    // The other is stored while a person approves, and then before anyone is asked.
    const late = {
      sign: async (payload: Parameters<typeof signer.sign>[0]) => {
        store.kept.set(name, JSON.stringify(both));
        return signer.sign(payload);
      },
    };
    for (const asked of [2, 2]) {
      const outcome = read(await start({ signer: late }).replace('order B', mandate));
      expect([outcome.is, outcome.reason, outcome.txIds.length, signer.signed.length]).toEqual(['unknown', 'id_in_use', 1, asked]);
    }
  });

  it('a name whose replacement was paid is told as replaced, with what was paid', async () => {
    const { network, sender, start } = setup();
    network.balances.set(payer.address, 500n);
    expect(read(await sender.send('order A', pay(1000)))).toMatchObject({ is: 'unknown', reason: 'insufficient_balance' });
    commitAtOnce(network);
    const own = wallet(0xc3).address;
    const outcomes = [
      await start().replace('order A', pay(1, own)), await start().resume('order A'), await start().send('order A', pay(1000)), await start().replace('order A', pay(2)),
    ];
    for (const one of outcomes) {
      expect(read(one)).toMatchObject({ is: 'replaced', nonce: 0, height: 2, paid: { type: 'InstantPayment', to: own, amount: 1n } });
    }
    expect(JSON.parse(JSON.stringify(outcomes[0]))).toMatchObject({ outcome: 'replaced', paid: { amount: '1' } });
    expect(paid(network)).toEqual(['1']);
  });

  it('counts the kind, the receiver, the amount, the reference and the terms as the payment', async () => {
    const reference = randomReference();
    const base = { to: shop, amount: '5', reference };
    const with_ = (more: object): TransactionBuilder => (slot) => buildInstantPayment(CHAIN, { ...slot, ...base, ...more });
    const terms = (more: object): TransactionBuilder => (slot) =>
      buildMandateCreate(CHAIN, { ...slot, payee: shop, capPerPeriod: '5', periodBlocks: 10, termBlocks: 100, ...more });
    for (const [first, second, is] of [
      [with_({}), with_({}), 'committed'], [with_({}), with_({ amount: '6' }), 'replaced'], [with_({}), with_({ to: wallet(7).address }), 'replaced'],
      [with_({}), with_({ reference: randomReference() }), 'replaced'], [with_({}), terms({}), 'replaced'], [pay(5), pay(5), 'committed'],
      [terms({}), terms({}), 'committed'], [terms({}), terms({ capPerPeriod: '6' }), 'replaced'], [terms({}), terms({ termBlocks: 99 }), 'replaced'],
    ] as Array<[TransactionBuilder, TransactionBuilder, string]>) {
      const { network, sender, start } = setup();
      network.submitWay = () => 'lost_before';
      await sender.send('order A', first);
      network.submitWay = () => 'pass';
      commitAtOnce(network);
      expect(read(await start().replace('order A', second)).is).toBe(is);
    }
  });

  it('a payment signed again after its nonce was used is still the one of its name', async () => {
    const { network, sender, start } = setup();
    network.after = ({ url }) => {
      if (url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    const reference = randomReference();
    const build: TransactionBuilder = (slot) => buildInstantPayment(CHAIN, { ...slot, to: shop, amount: '5', reference });
    expect(read(await sender.send('order A', build)).is).toBe('cannotCommit');
    MADE_REFERENCES.clear(); // as a restart of the app does
    commitAtOnce(network);
    expect(read(await start().send('order A', build)).is).toBe('committed');
  });

  it('replace of a payment that may be out never throws', async () => {
    const { network, store, signer, sender, start } = setup();
    const first = read(await sender.send('order A', pay(5)));
    const cancels = { sign: async () => Promise.reject(new Error('the user said no')) };
    const stop = new AbortController();
    stop.abort();
    const lies = { sign: wallet(9).sign };
    for (const [again, build, reason, options] of [
      [start({ signer: cancels }), pay(1), 'not_signed', {}],
      [start({ signer: lies }), pay(1), 'enclave_signature_invalid', {}],
      [start({ store: failsAfter(store, 0) }), pay(1), 'not_stored', {}],
      [start({ store: failsAfter(store, 1) }), pay(2), 'not_stored', {}],
      [start(), () => { throw new Error('a fault of the app'); }, 'error', {}],
      [start(), pay(3), 'aborted', { signal: stop.signal }],
    ] as Array<[SafeSender, TransactionBuilder, string, object]>) {
      const outcome = read(await again.replace('order A', build, options));
      expect([outcome.is, outcome.reason, outcome.txIds[0]]).toEqual(['unknown', reason, first.txIds[0]]);
    }
    network.instead = ({ url }) => (url.endsWith('/chain/status') ? refusal(502, 'node_unreachable') : undefined);
    expect(read(await start().replace('order A', pay(1)))).toMatchObject({ is: 'unknown', reason: 'node_unreachable' });
    expect(signer.signed.length).toBeGreaterThan(0);
    network.instead = () => undefined;
    network.commit();
    expect(read(await start().resume('order A')).is).toBe('committed');
  });

  it('send of a payment that may be out goes on though its builder fails, and says so when the name is taken', async () => {
    const { network, sender, start } = setup();
    await sender.send('order A', pay(5));
    const fails: TransactionBuilder = () => {
      throw new Error('a fault of the app');
    };
    expect(read(await start().send('order A', fails)).is).toBe('unknown');
    expect((await failure(start().send('order A', pay(6)))).message).toContain('resume');
    network.commit();
    expect(read(await start().send('order A', fails)).is).toBe('committed');
  });

  it('looks up a payment whose stored bytes are damaged, and sends nothing of it', async () => {
    const { network, store, sender, start } = setup();
    await sender.send('order A', pay(5));
    const [[name, good]] = [...store.kept] as [[string, string]];
    const { raw } = JSON.parse(good).payments[0].copies[0];
    store.kept.set(name, good.replace(raw, `${raw.slice(0, -8)}ffffffff`));
    const submits = network.submits().length;
    expect(read(await start().resume('order A'))).toMatchObject({ is: 'unknown', reason: 'store_unreadable' });
    network.commit();
    expect(read(await start().resume('order A')).is).toBe('committed');
    expect(network.submits()).toHaveLength(submits);
  });

  it('a payment never sent does not displace another at its nonce', async () => {
    const { network, store, start } = setup();
    await start({ store: failsAfter(store, 1) }).send('order A', pay(5));
    expect(read(await start().send('order B', pay(6)))).toMatchObject({ is: 'unknown', nonce: 0, waits: true });
    expect(read(await start().send('order A', pay(5)))).toMatchObject({ is: 'unknown', nonce: 1, waits: true });
    network.after = () => network.commit();
    for (const order of ['order A', 'order B']) expect(read(await start().resume(order)).is).toBe('committed');
    expect(paid(network)).toEqual(['6', '5']);
  });

  it('replacing back sends the first copy again', async () => {
    const { network, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    await sender.send('order A', pay(5));
    await start().replace('order A', pay(6));
    await start().replace('order A', pay(5));
    expect(network.submits().at(-1)).toBe(network.submits()[0]);
    network.submitWay = () => 'pass';
    commitAtOnce(network);
    expect(read(await start().resume('order A')).is).toBe('committed');
    expect(paid(network)).toEqual(['5']);
  });

  it('two tabs over one store pay a name once where the browser has locks', async () => {
    const held = new Map<string, Promise<unknown>>();
    const locks = {
      request: (name: string, { signal }: { signal?: AbortSignal }, work: () => Promise<unknown>) => {
        const mine = (held.get(name) ?? Promise.resolve()).catch(() => undefined).then(() => {
          if (signal?.aborted) throw new DOMException('gone', 'AbortError');
          return work();
        });
        held.set(name, mine);
        return mine;
      },
    };
    const sends = Symbol.for('@cerebral/sdk sends');
    const global = globalThis as Record<symbol, unknown>;
    const kept = global[sends];
    Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
    try {
      for (const delay of [0, 5, 20]) {
        const { network, store, signer, start } = setup({ waitMs: 500 });
        commitAtOnce(network);
        global[sends] = new Map(); // another tab has a map of its own
        vi.resetModules();
        const tab = await import('./send.js');
        const slow = new GatewayClient({
          baseUrl: 'https://gateway.example', readRetries: 0, fetch: async (url, init) => (await new Promise((done) => setTimeout(done, delay)), network.fetch(url, init)),
        });
        const other = new tab.SafeSender({ gateway: slow, chainId: CHAIN, from: payer.address, signer, store, waitMs: 500, pollMs: 1, settleMs: 1 });
        const both = await Promise.all([start().send('order A', pay(5)), other.send('order A', pay(5))]);
        expect(both.map((one) => (JSON.parse(JSON.stringify(one)) as { outcome: string }).outcome)).toEqual(['committed', 'committed']);
        expect(paid(network)).toEqual(['5']);
      }
      expect([...held.keys()].map((name) => name.split(':').at(-2)).filter((what) => what === 'name')).not.toEqual([]);
      // Work that failed under the lock is not done again.
      const { start } = setup();
      let asked = 0;
      const refuses = { sign: async () => Promise.reject(new Error(`the user said no, time ${(asked += 1)}`)) };
      await expect(start({ signer: refuses }).send('order B', pay(5))).rejects.toThrow('time 1');
      expect(asked).toBe(1);
      // A page that may not use the locks is told, and sends nothing unless it sees to the tabs itself.
      const { network, start: again } = setup();
      commitAtOnce(network);
      locks.request = () => Promise.reject(new Error('SecurityError'));
      expect((await failure(again().send('order A', pay(5)))).details?.reason).toBe('lock_refused');
      expect(network.submits()).toEqual([]);
      expect(read(await again({ withoutLocks: true }).send('order A', pay(5))).is).toBe('committed');
    } finally {
      delete (globalThis.navigator as { locks?: unknown }).locks;
      global[sends] = kept;
    }
  });
});

describe('what the review of the first version found', () => {
  it('two senders, each with a store object of its own over one store, pay a name once', async () => {
    for (const delay of [0, 1, 2, 3, 5, 20]) {
      const { network, store, start } = setup({ waitMs: 500 });
      commitAtOnce(network);
      const adapter = () => ({ getItem: async (n: string) => store.getItem(n), setItem: async (n: string, v: string) => store.setItem(n, v) });
      const slower = new GatewayClient({
        baseUrl: 'https://gateway.example', readRetries: 0,
        fetch: async (url, init) => {
          await new Promise((done) => setTimeout(done, delay));
          return network.fetch(url, init);
        },
      });
      const both = await Promise.all([start({ store: adapter() }).send('order 1', pay(5)), start({ store: adapter(), gateway: slower }).send('order 1', pay(5))]);
      expect(both.map((one) => read(one).is)).toEqual(['committed', 'committed']);
      expect(paid(network)).toEqual(['5']);
    }
  });

  it('a node that is behind gives no proof, whatever another node said of the nonce', async () => {
    const { network, signer, sender, start } = setup();
    commitAtOnce(network);
    network.submitWay = () => (network.submits().length === 1 ? 'lost_after' : 'pass');
    network.readAt = 1;
    network.stuck[1] = 1;
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'node_behind' });
    expect(read(await start().send('order 1', pay(5))).is).toBe('unknown');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
    network.stuck[1] = Infinity;
    expect(read(await start().resume('order 1')).is).toBe('committed');
  });

  it('a proof is taken again from the node of the day before anything is signed', async () => {
    const { network, signer, sender, start } = setup();
    network.after = ({ url }) => {
      if (url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    expect(read(await sender.send('order 1', pay(5))).is).toBe('cannotCommit');
    network.stuck[0] = 1;
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'node_behind' });
    expect(signer.signed).toHaveLength(1);
  });

  it('a refusal by the state of one node leaves a payment unknown, with its reason', async () => {
    const { network, sender, start } = setup();
    // Something on the way repeats the request, and the second node judges by what it knows.
    network.instead = ({ url, body }) => {
      if (!url.endsWith('/submit_tx')) return undefined;
      network.submit(body.tx, 0);
      return refusal(400, 'insufficient_balance');
    };
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'insufficient_balance' });
    expect(await start().unfinished()).toEqual(['order 1']);
    network.commit(0);
    expect(read(await start().resume('order 1')).is).toBe('committed');
    expect(paid(network)).toEqual(['5']);
  });

  it('what was not stored for certain is never sent by itself', async () => {
    const { network, store, signer, start } = setup();
    commitAtOnce(network);
    let fail = true;
    const flaky = {
      getItem: (name: string) => {
        if (fail && store.kept.size > 0) {
          fail = false;
          throw new Error('io');
        }
        return store.getItem(name);
      },
      setItem: store.setItem,
    };
    const sender = start({ store: flaky });
    expect((await failure(sender.send('order 1', pay(5)))).details?.reason).toBe('not_stored');
    expect(await start().unfinished()).toEqual([]);
    expect((await failure(start().resume('order 1'))).details?.reason).toBe('not_sent');
    expect(network.submits()).toEqual([]);
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]); // the bytes that were stored
  });

  it('a payment like one that was forgotten is another payment, though the node is behind', async () => {
    const { network, sender, start } = setup();
    commitAtOnce(network);
    expect(read(await sender.send('rent of January', pay(5))).is).toBe('committed');
    await sender.forget('rent of January');
    network.readAt = 1;
    network.stuck[1] = 1;
    expect(read(await start().send('rent of February', pay(5)))).toMatchObject({ is: 'unknown', nonce: 1 });
    network.stuck[1] = Infinity;
    expect(read(await start().resume('rent of February')).is).toBe('committed');
    expect(paid(network)).toEqual(['5', '5']);
  });
});

describe('a restart or a fault at each step', () => {
  it('before anything is signed: nothing is stored or sent', async () => {
    for (const path of ['/v1/chain/status', '/v1/accounts/']) {
      const { network, store, signer, sender } = setup();
      network.instead = ({ url }) => (url.includes(path) ? refusal(502, 'node_unreachable') : undefined);
      expect((await failure(sender.send('order 1', pay(5)))).details?.reason).toBe('node_unreachable');
      expect([store.kept.size, signer.signed.length, network.submits().length]).toEqual([0, 0, 0]);
    }
  });

  it('while it is signed: nothing is stored or sent', async () => {
    const { network, store, start } = setup();
    const refuses = { sign: async () => Promise.reject(new Error('the user said no')) };
    await expect(start({ signer: refuses }).send('order 1', pay(5))).rejects.toThrow('the user said no');
    for (const sign of [wallet(0xb2).sign, async () => ({ signer: payer.address, signature: '11'.repeat(64) })]) {
      expect((await failure(start({ signer: { sign } }).send('order 1', pay(5)))).code).toBe(CerebralErrorCode.SignatureInvalid);
    }
    expect([store.kept.size, network.submits().length]).toEqual([0, 0]);
  });

  it('gives a person all the time they need to approve, and keeps nothing when the app ends the call meanwhile', async () => {
    const { network, store, signer, start } = setup({ waitMs: 20 });
    commitAtOnce(network);
    const slow = {
      sign: async (payload: Parameters<typeof signer.sign>[0]) => {
        await new Promise((done) => setTimeout(done, 60));
        return signer.sign(payload);
      },
    };
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    expect((await failure(start({ signer: slow }).send('order 1', pay(5), { signal: stop.signal }))).code).toBe(CerebralErrorCode.Aborted);
    expect([store.kept.size, network.submits().length]).toEqual([0, 0]);
    expect(read(await start({ signer: slow }).send('order 1', pay(5))).is).toBe('committed');
  });

  it('sends nothing when the store does not keep it', async () => {
    const full = () => {
      throw new Error('quota');
    };
    for (const setItem of [full, async () => full(), () => undefined]) {
      const { network, start } = setup();
      const error = await failure(start({ store: { getItem: () => null, setItem } }).send('order 1', pay(5)));
      expect(error.details?.reason).toBe('not_stored');
      expect(error.message).toContain('has sent nothing');
      expect(network.submits()).toEqual([]);
    }
  });

  it('after it is stored and before it is sent: the next start sends it', async () => {
    const { network, store, signer, sender, start } = setup();
    // The app ends here: every request from now on fails.
    network.instead = ({ url }) => {
      if (!url.endsWith('/submit_tx')) return undefined;
      throw new Error('the app has ended');
    };
    expect(read(await sender.send('order 1', pay(5))).is).toBe('unknown');
    expect(network.pools[0].size).toBe(0);
    expect(store.kept.size).toBe(1);
    network.instead = () => undefined;
    commitAtOnce(network);
    expect(await start().unfinished()).toEqual(['order 1']);
    expect(read(await start().resume('order 1')).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it.each<[string, (network: FakeNetwork) => void]>([
    ['the submit', (n) => (n.submitWay = () => 'lost_after')],
    ['the lookup', (n) => (n.instead = ({ url }) => { if (url.includes('/v1/tx/')) throw new Error('lost'); return undefined; })],
    ['the lookup, by a 503', (n) => (n.instead = ({ url }) => (url.includes('/v1/tx/') ? refusal(503, 'busy') : undefined))],
    ['the lookup, by a 404 of something else', (n) => (n.instead = ({ url }) => (url.includes('/v1/tx/') ? refusal(404, 'not_found') : undefined))],
    ['both', (n) => (n.instead = ({ url }) => { if (/submit_tx|v1\/tx/.test(url)) { if (n.pools[0].size === 0 && n.chain.size === 0) n.submit(n.submits()[0] as string); throw new Error('lost'); } return undefined; })],
  ])('while the answer to %s is lost it is unknown, and committed once answers come', async (_, lose) => {
    const { network, signer, sender, start } = setup();
    lose(network);
    let submits = 0;
    network.after = ({ url }) => {
      if (url.endsWith('/submit_tx') && ++submits === 2) network.commit();
    };
    const first = read(await sender.send('order 1', pay(5)));
    expect(['unknown', 'committed']).toContain(first.is);
    if (network.instead !== undefined && first.is === 'unknown') expect(first.txIds).toHaveLength(1);
    network.instead = () => undefined;
    network.submitWay = () => 'pass';
    network.after = () => network.commit();
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('never takes nonce_too_low for proof while a lookup gives no answer', async () => {
    const { network, signer, sender } = setup();
    commitAtOnce(network);
    network.submitWay = () => (network.submits().length === 1 ? 'lost_after' : 'pass');
    network.instead = ({ url }) => (url.includes('/v1/tx/') ? refusal(502, 'node_unreachable') : undefined);
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'node_unreachable' });
    expect(signer.signed).toHaveLength(1);
  });

  it('reads the ids again after a wait, before it says that none can commit', async () => {
    const { network, sender } = setup();
    commitAtOnce(network);
    // A cache on the way still answers what was true a moment ago.
    let old = 2;
    network.instead = ({ url }) => (url.includes('/v1/tx/') && old-- > 0 ? refusal(404, 'tx_not_found') : undefined);
    expect(read(await sender.send('order 1', pay(5))).is).toBe('committed');
  });

  it('looks the ids up once more before it signs at a new nonce', async () => {
    const { network, signer, sender, start } = setup();
    commitAtOnce(network);
    network.instead = ({ url }) => (url.includes('/v1/tx/') ? refusal(404, 'tx_not_found') : undefined);
    network.submitWay = () => (network.submits().length === 1 ? 'lost_after' : 'pass');
    expect(read(await sender.send('order 1', pay(5))).is).toBe('cannotCommit'); // by a gateway that is far behind
    network.instead = ({ url }) => (url.includes('/v1/tx/') ? refusal(502, 'node_unreachable') : undefined);
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'node_unreachable' });
    network.instead = () => undefined;
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('takes no proof from another chain, or from an interface that it does not know', async () => {
    for (const change of [(n: FakeNetwork) => (n.chainId = 'dd'.repeat(32)), (n: FakeNetwork) => (n.version = 6)]) {
      const { network, signer, sender, start } = setup();
      network.submitWay = () => 'lost_before';
      expect(read(await sender.send('order 1', pay(5))).is).toBe('unknown');
      change(network);
      network.nonces.set(payer.address, 1); // the account has been used there
      network.instead = ({ url }) => (url.endsWith('/submit_tx') ? refusal(400, 'nonce_too_low') : undefined);
      expect(read(await start().send('order 1', pay(5))).is).toBe('unknown');
      expect((await failure(start().send('order 2', pay(5)))).details?.reason).toMatch(/wrong_chain|unknown_interface/);
      expect(signer.signed).toHaveLength(1);
    }
  });

  it('takes no transaction for its own whose content is another', async () => {
    const { network, sender } = setup();
    commitAtOnce(network);
    network.instead = ({ url }) => {
      if (!url.includes('/v1/tx/')) return undefined;
      const id = url.split('/').at(-1);
      return answer(200, {
        id, kind: 'instant_payment', signer: payer.address, nonce: 0, fields: { to: payer.address, amount: '5' }, reference: '00'.repeat(32),
        fee: '0', height: 2, position: 0, linked: null,
      });
    };
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'id_mismatch' });
  });

  it('takes no proof from a network that took the place of its own a moment ago', async () => {
    const { network, signer, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    await sender.send('order 1', pay(5));
    network.instead = ({ url }) => (url.endsWith('/submit_tx') ? refusal(400, 'nonce_too_low') : undefined);
    network.after = ({ url }) => {
      if (!url.endsWith('/submit_tx')) return;
      network.chainId = 'dd'.repeat(32);
      network.nonces.set(payer.address, 1);
    };
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'wrong_chain' });
    expect(signer.signed).toHaveLength(1);
  });

  it('is unknown at the signal, before and after it is sent', async () => {
    const { network, signer, sender, start } = setup({ waitMs: 60_000 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    expect(read(await sender.send('order 1', pay(5), { signal: stop.signal })).is).toBe('unknown');
    expect(read(await start().send('order 1', pay(5), { signal: stop.signal })).is).toBe('unknown');
    expect((await failure(start().send('order 2', pay(5), { signal: stop.signal }))).code).toBe(CerebralErrorCode.Aborted);
    expect([signer.signed.length, network.submits().length > 0]).toEqual([1, true]);
  });

  it('gives what it knows although the store fails after the payment is sent', async () => {
    const { network, store, start } = setup();
    commitAtOnce(network);
    let writes = 0;
    const failing = { getItem: store.getItem, setItem: (name: string, value: string) => { if (++writes > 2) throw new Error('disk'); store.setItem(name, value); } };
    expect(read(await start({ store: failing }).send('order 1', pay(5))).is).toBe('committed');
  });
});

describe('a registration of a name', () => {
  const take = (name: string): TransactionBuilder => (slot) => buildNameRegister(CHAIN, { ...slot, name, shown: HANDLE_RULE });
  /** Have another account's registration of `name` wait at the node, before anything of ours. */
  async function rival(network: FakeNetwork, name: string): Promise<void> {
    const eve = wallet(0xee);
    const tx = take(name)({ from: eve.address, nonce: 0 });
    const { signature } = await eve.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });
    network.submit(bytesToHex(encodeSignedTx({ tx, signature })));
  }

  it('goes through as a payment does, once', async () => {
    const { network, sender, start } = setup();
    commitAtOnce(network);
    const outcome = read(await sender.send('my handle', take('corner-shop')));
    expect(outcome).toMatchObject({ is: 'committed', nonce: 0 });
    expect(read(await start().send('my handle', take('corner-shop'))).is).toBe('committed');
    expect((await failure(start().send('my handle', take('other-shop')))).details?.reason).toBe('name_in_use');
    expect(network.names.size).toBe(1);
  });

  it('that loses the race is refused, costs nothing, and leaves its nonce to what comes next', async () => {
    const { network, sender, start } = setup({ waitMs: 200 });
    await rival(network, 'corner-shop');
    // Both wait. The block takes the other one, and the node drops ours.
    expect(read(await sender.send('my handle', take('corner-shop')))).toMatchObject({ is: 'unknown', waits: true });
    const before = network.balance(payer.address);
    network.commit();
    expect(read(await start().resume('my handle'))).toMatchObject({ is: 'refused', reason: 'name_taken', nonce: 0 });
    expect(network.balance(payer.address)).toBe(before);
    expect(network.nonce(payer.address)).toBe(0);
    commitAtOnce(network);
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'committed', nonce: 0 });
  });

  it('is tried again with another handle, and an account never gets two', async () => {
    const { network, sender, start } = setup({ waitMs: 200 });
    await rival(network, 'corner-shop');
    network.commit();
    expect(read(await sender.send('my handle', take('corner-shop')))).toMatchObject({ is: 'refused', reason: 'name_taken' });
    expect(read(await start().send('my handle', take('corner-shop'))).is).toBe('refused'); // the same again is no second try
    await start().forget('my handle');
    commitAtOnce(network);
    expect(read(await start().send('my handle', take('corner-shop-2'))).is).toBe('committed');
    expect(read(await start().send('a second one', take('corner-shop-3')))).toMatchObject({ is: 'refused', reason: 'account_has_name' });
    expect([...network.names.values()].filter((account) => account === payer.address)).toHaveLength(1);
  });

  it('whose answer was lost is found, and is no lost race', async () => {
    const { network, sender } = setup();
    network.submitWay = () => 'lost_after';
    network.after = ({ url }) => {
      if (url.endsWith('/submit_tx')) network.commit();
    };
    expect(read(await sender.send('my handle', take('corner-shop'))).is).toBe('committed');
  });

  it('is told by its name when it was made in place of a payment', async () => {
    const { network, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    await sender.send('order 1', pay(5));
    network.submitWay = () => 'pass';
    commitAtOnce(network);
    const outcome = read(await start().replace('order 1', take('corner-shop')));
    expect([outcome.is, outcome.paid.type, nameFromHex(outcome.paid.name)]).toEqual(['replaced', 'NameRegister', 'corner-shop']);
  });
});

/** A payment of nothing, which the builders refuse and every node does. */
const nothing: TransactionBuilder = ({ from, nonce }) => ({
  ...buildInstantPayment(CHAIN, { from, nonce, to: shop, amount: '1' }), body: { type: 'InstantPayment', to: shop, amount: 0n, reference: '00'.repeat(32) },
});

describe('a refusal', () => {
  it('has a verdict for every reason of the contract', () => {
    expect(Object.keys(VERDICTS).sort()).toEqual([...SUBMIT_REASONS].sort());
    expect([verdictOf('later_reason'), verdictOf('toString')]).toEqual(['state', 'state']);
  });

  it('R6: is final for the reasons of the bytes, the genesis file and the names, which never change', async () => {
    for (const reason of [...SUBMIT_REASONS, 'later_reason']) {
      const { network, sender } = setup({ waitMs: 15, settleMs: 1000 });
      network.instead = ({ url }) => (url.endsWith('/submit_tx') ? refusal(400, reason) : undefined);
      const outcome = read(await sender.send('order 1', pay(5)));
      expect([reason, outcome.is]).toEqual([reason, verdictOf(reason) === 'final' ? 'refused' : 'unknown']);
      expect(outcome.reason).toBe(reason === 'nonce_too_low' ? 'node_behind' : reason);
    }
    // Each that is final is one that no later state of a node can change.
    expect(Object.entries(VERDICTS).filter(([, verdict]) => verdict === 'final').map(([reason]) => reason).sort()).toEqual([
      'account_has_name', 'arbiter_is_party', 'bad_commitment', 'bad_name', 'bad_tx_encoding', 'fee_account_is_party', 'fee_account_signer', 'kind_not_enabled',
      'name_like_number', 'name_starts_with_digit', 'name_taken', 'name_without_letter', 'not_arbiter', 'not_attestation_issuer', 'period_out_of_range', 'self_mandate', 'self_payment', 'term_out_of_range',
      'unknown_kind', 'window_out_of_range', 'zero_amount',
    ]);
  });

  it('is unknown by any answer that is no such refusal', async () => {
    for (const said of [
      refusal(400, 'bad_request'), refusal(403, 'forbidden'), refusal(413, 'body_too_large'), refusal(429, 'rate_limited'), refusal(500, 'server_error'),
      refusal(502, 'node_unreachable'), refusal(503, 'busy'), refusal(503, 'zero_amount'), refusal(504, 'timeout'), answer(400, '<html>'),
      answer(200, '{}'), answer(202, { status: 'later', mempool_size: 1 }),
    ]) {
      const { network, sender } = setup({ waitMs: 15 });
      network.instead = ({ url }) => (url.endsWith('/submit_tx') ? said : undefined);
      expect(read(await sender.send('order 1', pay(5))).is).toBe('unknown');
    }
  });

  it('that is final is never sent again, and leaves its nonce to the next payment', async () => {
    const { network, signer, sender, start } = setup();
    expect(read(await sender.send('order 1', nothing))).toMatchObject({ is: 'refused', reason: 'zero_amount', nonce: 0, detail: 'because zero_amount' });
    expect(read(await start().send('order 1', nothing)).is).toBe('refused');
    expect(read(await start().resume('order 1')).is).toBe('refused');
    expect([network.submits().length, signer.signed.length, await start().unfinished()]).toEqual([1, 1, []]);
    commitAtOnce(network);
    expect(read(await start().send('order 2', pay(5)))).toMatchObject({ is: 'committed', nonce: 0 });
    // The way on from a refusal is to forget the name and to send the corrected payment.
    expect(read(await start().send('order 1', pay(7)).catch(async () => (await start().forget('order 1'), start().send('order 1', pay(7)))))).toMatchObject({ is: 'committed', nonce: 1 });
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'committed', nonce: 1 });
    expect(paid(network)).toEqual(['5', '7']);
  });

  it('that comes for the first copy of a replaced payment ends it, though the replacement never left', async () => {
    const { network, store, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    await sender.send('order 1', pay(5));
    expect(read(await start({ store: failsAfter(store, 1) }).replace('order 1', pay(6)))).toMatchObject({ is: 'unknown', reason: 'not_stored' });
    network.instead = ({ url }) => (url.endsWith('/submit_tx') ? refusal(400, 'window_out_of_range') : undefined);
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'refused', reason: 'window_out_of_range' });
    expect(read(await start().send('order 1', pay(5))).is).toBe('refused');
    expect(await start().unfinished()).toEqual([]);
  });

  it('of a replacement leaves the first copy in doubt, and goes on sending it', async () => {
    const { network, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    const first = read(await sender.send('order 1', pay(5)));
    network.submitWay = () => 'pass';
    network.after = ({ body }) => {
      if (body !== undefined && network.pools[0].size > 0) network.commit();
    };
    expect(read(await start().replace('order 1', nothing))).toMatchObject({ is: 'committed', txId: first.txIds[0] });
  });

  it('by the state of a node ends the call early, so that the app can show why', async () => {
    const { network, sender, start } = setup({ waitMs: 60_000 });
    expect(read(await sender.send('order 1', pay(2_000_000)))).toMatchObject({ is: 'unknown', reason: 'insufficient_balance', nonce: 0 });
    expect(network.submits()).toHaveLength(2);
    // It is mended by going on with the same bytes, once the money is there.
    network.balances.set(payer.address, 3_000_000n);
    commitAtOnce(network);
    expect(read(await start().resume('order 1')).is).toBe('committed');
    expect(new Set(network.submits()).size).toBe(1);
  });

  it('by the state of a node has a way out: another payment at the same nonce', async () => {
    const { network, sender, start } = setup();
    await sender.send('order 1', pay(2_000_000));
    const waiting = read(await start().send('order 2', pay(5)));
    expect(waiting).toMatchObject({ is: 'unknown', nonce: 1 }); // behind the first
    network.after = () => network.commit();
    expect(read(await start().replace('order 1', pay(1)))).toMatchObject({ is: 'replaced', nonce: 0 });
    expect(read(await start().resume('order 2')).is).toBe('committed');
    expect(paid(network)).toEqual(['1', '5']);
  });
});

describe('the rules that keep a payment from being made twice', () => {
  /** The record of a store in which another copy of the app has made a payment of that name. */
  async function recordOf(name: string, amount: number): Promise<string> {
    const elsewhere = setup();
    elsewhere.network.submitWay = () => 'lost_before';
    await elsewhere.sender.send(name, pay(amount));
    return [...elsewhere.store.kept.values()][0] as string;
  }

  it('R1: a payment that was added while this one waited for its nonce stands', async () => {
    const { network, store, signer, start } = setup();
    commitAtOnce(network);
    const record = await recordOf('order 1', 5);
    network.instead = ({ url }) => {
      // It arrives after the call has looked, and before it takes a nonce.
      if (url.endsWith('/chain/status')) store.kept.set(`cerebral-sends:${CHAIN}:${payer.address}`, record);
      return undefined;
    };
    // The look at the start of the call finds none; the one where the record is written does.
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect(paid(network)).toEqual(['5']);
    expect(JSON.parse([...store.kept.values()][0] as string).payments).toHaveLength(1);
    expect(signer.signed).toHaveLength(1);
  });

  it('R1: and so does one that was added while this one was signed', async () => {
    const { network, store, signer, start } = setup();
    commitAtOnce(network);
    const record = await recordOf('order 1', 5);
    const late = {
      sign: async (payload: Parameters<typeof signer.sign>[0]) => {
        store.kept.set(`cerebral-sends:${CHAIN}:${payer.address}`, record.replace('"nonce":0', '"nonce":0'));
        return signer.sign(payload);
      },
    };
    network.nonces.set(payer.address, 0);
    expect(read(await start({ signer: late }).send('order 1', pay(5))).is).toBe('committed');
    expect(JSON.parse([...store.kept.values()][0] as string).payments).toHaveLength(1);
    expect(paid(network)).toEqual(['5']);
  });

  it('R2: a crash before, at or after any write sends nothing that the record does not say was sent', async () => {
    for (let write = 1; write <= 4; write += 1) {
      for (const taken of [true, false]) {
        const { network, store, start } = setup();
        commitAtOnce(network);
        let writes = 0;
        let alive = true;
        const dies = (): void => {
          alive = false;
          throw new Error('the app has ended');
        };
        network.instead = ({ url, body }) => {
          if (!alive) throw new Error('the app has ended');
          if (url.endsWith('/submit_tx')) {
            const { payments } = JSON.parse([...store.kept.values()][0] as string);
            expect(payments.flatMap((one: any) => one.copies).find((one: any) => one.raw === body.tx).sent).toBe(true);
          }
          return undefined;
        };
        const mortal = {
          getItem: (name: string) => (alive ? store.getItem(name) : dies()) as string | null,
          setItem: (name: string, value: string) => {
            if (!alive) dies();
            const last = ++writes === write;
            if (!last || taken) store.setItem(name, value);
            if (last) dies();
          },
        };
        await start({ store: mortal }).send('order 1', pay(5)).catch(() => undefined);
        const sent = network.submits().length;
        alive = true;
        const again = start();
        if (write === 1 || (write === 2 && !taken)) {
          expect([sent, await again.unfinished()]).toEqual([0, []]);
        }
        expect(read(await again.send('order 1', pay(5))).is).toBe('committed');
        expect(paid(network), `write ${write}, taken ${taken}`).toEqual(['5']);
      }
    }
  });

  it('R2: sends nothing when the note that it leaves is not taken, and says that it is not certain', async () => {
    for (const taken of [true, false]) {
      const { network, store, start } = setup();
      commitAtOnce(network);
      let writes = 0;
      const full = {
        getItem: store.getItem,
        setItem: (name: string, value: string) => {
          const fails = ++writes === 2;
          if (!fails || taken) store.setItem(name, value);
          if (fails) throw new Error('disk');
        },
      };
      expect(read(await start({ store: full }).send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'not_stored', waits: false });
      expect(network.submits()).toEqual([]);
      expect(await start().unfinished()).toEqual(taken ? ['order 1'] : []);
      expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
      expect(paid(network)).toEqual(['5']);
    }
  });

  it('R2: a replacement that was not stored for certain is not sent in place of the first', async () => {
    const { network, store, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    const first = read(await sender.send('order 1', pay(5)));
    network.submitWay = () => 'pass';
    let fail = false;
    const flaky = {
      getItem: (name: string) => {
        if (!fail) return store.getItem(name);
        fail = false;
        throw new Error('io');
      },
      setItem: (name: string, value: string) => {
        store.setItem(name, value);
        fail = true;
      },
    };
    expect(read(await start({ store: flaky }).replace('order 1', pay(6)))).toMatchObject({ is: 'unknown', reason: 'not_stored' });
    commitAtOnce(network);
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'committed', txId: first.txIds[0] });
  });

  it('R1: one that was added and not sent yet is sent, and nothing is signed', async () => {
    const { network, store, signer, start } = setup();
    commitAtOnce(network);
    const record = (await recordOf('order 1', 5)).replace('"sent":true', '"sent":false');
    let added = false;
    network.instead = ({ url }) => {
      if (url.endsWith('/chain/status') && !added) store.kept.set(`cerebral-sends:${CHAIN}:${payer.address}`, record);
      added = true;
      return undefined;
    };
    expect(read(await start().send('order 1', pay(5))).is).toBe('committed');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
  });

  it('R5: a record that is gone is no proof that nothing was signed', async () => {
    const { network, store, sender } = setup();
    network.submitWay = () => (network.submits().length === 1 ? 'lost_after' : 'pass');
    network.after = ({ url }) => {
      if (!url.endsWith('/submit_tx')) return;
      network.commit();
      store.kept.clear();
    };
    // The first lookup after the commit fails, so that only the proof can find it.
    let looks = 0;
    network.instead = ({ url }) => (url.includes('/v1/tx/') && ++looks === 1 ? refusal(502, 'node_unreachable') : undefined);
    expect(read(await sender.send('order 1', pay(5))).is).toBe('committed');
  });

  it('R4: looks back at every attempt, the first as well', async () => {
    const { network, signer, sender, start } = setup();
    // Two attempts end because the node says, wrongly, that something else used the nonce.
    let says = 0;
    network.instead = ({ url }) => {
      if (says === 0) return undefined;
      if (url.endsWith('/submit_tx')) return refusal(400, 'nonce_too_low');
      if (url.includes('/accounts/')) {
        return answer(200, { account: payer.address, balance: '9', nonce: says, exists: true, held_incoming: '0', held_outgoing: '0' });
      }
      return undefined;
    };
    network.submitWay = () => 'lost_after';
    await sender.send('order 1', pay(5));
    says = 1;
    expect(read(await start().resume('order 1')).is).toBe('cannotCommit');
    network.instead = ((before) => (asked) => (asked.url.endsWith('/submit_tx') && says === 1 ? ((says = 2), refusal(400, 'nonce_too_low')) : before(asked)))(network.instead);
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'cannotCommit', nonce: 1 });
    network.commit(); // the first went through after all
    says = 2;
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'committed', nonce: 0 });
    expect([signer.signed.length, paid(network)]).toEqual([2, ['5']]);
  });

  it('R4: one that was never sent and whose nonce something else used is signed again, and not sent as it is', async () => {
    const { network, store, signer, start } = setup();
    await start({ store: failsAfter(store, 1) }).send('order 1', pay(5));
    network.submitWay = () => 'lost_before';
    expect(read(await start().send('order 2', pay(6)))).toMatchObject({ is: 'unknown', nonce: 0 });
    network.nonces.set(payer.address, 1);
    network.submitWay = () => 'pass';
    expect(read(await start().resume('order 2')).is).toBe('cannotCommit');
    expect((await failure(start().resume('order 1'))).details?.reason).toBe('not_sent');
    network.after = () => network.commit();
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'committed', nonce: 1 });
    expect(read(await start().send('order 2', pay(6)))).toMatchObject({ is: 'committed', nonce: 2 });
    expect(signer.signed).toHaveLength(4);
  });

  it('R4: the name of a payment that cannot commit can be given to another, once that is proven again', async () => {
    const { network, signer, sender, start } = setup();
    let used = false;
    network.after = ({ url }) => {
      if (!used && url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    expect(read(await sender.send('order 1', pay(5))).is).toBe('cannotCommit');
    used = true;
    network.stuck[0] = 1;
    expect((await failure(start().forget('order 1'))).details?.reason).toBe('not_over');
    expect(signer.signed).toHaveLength(1);
    network.stuck[0] = Infinity;
    commitAtOnce(network);
    await start().forget('order 1');
    expect(read(await start().send('order 1', pay(6)))).toMatchObject({ is: 'committed', nonce: 1 });
  });

  it('R7: a nonce whose payment could not commit is not signed at again, though the node has fallen behind', async () => {
    const { network, sender, start } = setup();
    network.after = ({ url }) => {
      if (url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    expect(read(await sender.send('order 1', pay(5))).is).toBe('cannotCommit');
    network.stuck[0] = 1;
    expect(read(await start().send('order 2', pay(5))).nonce).toBe(1);
  });
});

describe('a replacement', () => {
  it('goes through when the first never arrived, at the same nonce', async () => {
    const { network, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    const first = read(await sender.send('order 1', pay(5)));
    network.submitWay = () => 'pass';
    commitAtOnce(network);
    const second = read(await start().replace('order 1', pay(6)));
    expect(second).toMatchObject({ is: 'replaced', nonce: 0 });
    expect(second.txId).not.toBe(first.txIds[0]);
    expect(paid(network)).toEqual(['6']);
  });

  it('is not signed once the first is in a block', async () => {
    const { network, signer, sender, start } = setup();
    network.submitWay = () => 'lost_after';
    await sender.send('order 1', pay(5));
    network.commit();
    expect(read(await start().replace('order 1', pay(6))).is).toBe('committed');
    expect(signer.signed).toHaveLength(1);
    expect((await failure(start().replace('order 9', pay(6)))).details?.reason).toBe('unknown_name');
  });

  it('that is the same transaction adds no copy', async () => {
    const { network, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    await sender.send('order 1', pay(5));
    expect(read(await start().replace('order 1', pay(5))).txIds).toHaveLength(1);
  });
});

describe('what an app may get wrong', () => {
  it('a name used for another payment is refused, and changes nothing', async () => {
    const { network, signer, sender, start } = setup();
    await sender.send('order 1', pay(5));
    expect((await failure(start().send('order 1', pay(6)))).details?.reason).toBe('name_in_use');
    expect((await failure(start().send('order 1', pay(5, wallet(3).address)))).details?.reason).toBe('name_in_use');
    network.commit();
    expect((await failure(start().send('order 1', pay(6)))).details?.reason).toBe('name_in_use');
    expect(signer.signed).toHaveLength(1);
  });

  it('a reference drawn anew at each call makes another payment each time', async () => {
    const { network, signer, sender, start } = setup();
    const build: TransactionBuilder = ({ from, nonce }) =>
      buildInstantPayment(CHAIN, { from, nonce, to: shop, amount: '5', reference: randomReference() });
    await sender.send('order 1', build);
    expect((await failure(start().send('order 1', build))).message).toContain('the same reference each time');
    network.commit();
    expect(read(await start().resume('order 1')).is).toBe('committed');
    expect(signer.signed).toHaveLength(1);
  });

  it('a transaction for another account, nonce or chain is not signed', async () => {
    const { signer, sender } = setup();
    const wrong: TransactionBuilder[] = [
      ({ nonce }) => buildInstantPayment(CHAIN, { from: shop, nonce, to: payer.address, amount: '5' }),
      ({ from, nonce }) => buildInstantPayment(CHAIN, { from, nonce: nonce + 1, to: shop, amount: '5' }),
      ({ from, nonce }) => buildInstantPayment('dd'.repeat(32), { from, nonce, to: shop, amount: '5' }),
      ({ from, nonce }) => ({ ...buildInstantPayment(CHAIN, { from, nonce, to: shop, amount: '5' }), body: { type: 'InstantPayment', to: `00${'00'.repeat(32)}`, amount: 5n, reference: '00'.repeat(32) } }),
    ];
    for (const build of wrong) expect((await failure(sender.send('order 1', build))).code).toBe(CerebralErrorCode.InvalidArgument);
    expect(signer.signed).toEqual([]);
  });

  it('a record that does not read is an error, and never an empty one', async () => {
    const { network, store, signer, sender, start } = setup();
    await sender.send('order 1', pay(5));
    const [[name, good]] = [...store.kept] as [[string, string]];
    const other = JSON.parse(good);
    const raw: string = other.payments[0].copies[0].raw;
    const broken = [
      '', '{', 'null', '[]', good.slice(0, -1), good.replace('"v":1', '"v":2'), good.replace(raw, raw.slice(0, -2)),
      good.replace(other.payments[0].copies[0].id, 'ab'.repeat(32)), good.replace('"nonce":0', '"nonce":1'), good.replace(/"asked":"../, '"asked":"ff'), good.replace(/"asked":"[^"]*",/, ''), good.replace('"sent":true', '"sent":"yes"'), good.replace('"floor":0', '"floor":-1'), good.replace(/"rev":\d+/, '"rev":"x"'), good.replace('"sent":true', '"sent":true,"refused":{}'),
      good.replace(/]}]}$/, '],"over":{"committed":{"id":"x","height":2}}}]}'), good.replace(/]}]}$/, '],"over":"later"}]}'), good.replace(/]}]}$/, '],"over":null}]}'),
      good.replace('"payments":[', '"payments":[5,'), good.replace(payer.address, shop),
    ];
    for (const text of broken) {
      expect(text).not.toBe(good);
      store.kept.set(name, text);
      for (const call of [() => start().send('order 1', pay(5)), () => start().send('order 2', pay(5)), () => start().resume('order 1'), () => start().unfinished()]) {
        expect((await failure(call())).details?.reason).toBe('store_unreadable');
      }
    }
    expect(signer.signed).toHaveLength(1);
    store.kept.set(name, good);
    network.commit();
    expect(read(await start().resume('order 1')).is).toBe('committed');
  });

  it('a program that writes the store without waiting its turn does not break the record', async () => {
    const { network, store, start } = setup();
    commitAtOnce(network);
    // The other one has signed the order too, with a reference of its own, and writes it while this one waits.
    const other = setup();
    other.network.submitWay = () => 'lost_before';
    await other.sender.send('order 1', pay(5));
    const [[name, record]] = [...other.store.kept] as [[string, string]];
    network.instead = ({ url }) => {
      if (url.endsWith('/submit_tx')) store.kept.set(name, record);
      return undefined;
    };
    const { is, txId } = read(await start({ withoutLocks: true }).send('order 1', pay(5)));
    expect(is).toBe('committed');
    network.instead = () => undefined;
    // By the record of the other one, whose reference is another, this was paid in place of its own.
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'replaced', txId });
    expect(paid(network)).toEqual(['5']);
  });

  it('forgets only what is over', async () => {
    const { network, sender, start } = setup();
    await sender.send('order 1', pay(5));
    const asked = network.requests.length;
    expect((await failure(sender.forget('order 1'))).details?.reason).toBe('not_over');
    expect(network.requests).toHaveLength(asked); // the record alone says so
    network.commit();
    await start().resume('order 1');
    await start().forget('order 1');
    expect((await failure(start().resume('order 1'))).details?.reason).toBe('unknown_name');
  });

  it('two senders over one store do not take one nonce', async () => {
    const { network, start } = setup({ waitMs: 1000 });
    network.after = () => network.commit();
    const both = await Promise.all([start().send('order 1', pay(1)), start().send('order 2', pay(2))]);
    expect(both.map((one) => read(one).nonce).sort()).toEqual([0, 1]);
    expect(paid(network).sort()).toEqual(['1', '2']);
  });

  it('loses no payment in a store that takes its time, as those of a phone do', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { network, store, start } = setup({ waitMs: 1000 });
      network.after = () => network.commit();
      const slowly = async <T>(work: () => T): Promise<T> => {
        await new Promise((done) => setTimeout(done, Math.random() * 3));
        return work();
      };
      const slow = {
        getItem: (name: string) => slowly(() => store.getItem(name)),
        setItem: (name: string, value: string) => slowly(() => store.setItem(name, value)),
      };
      const sender = start({ store: slow });
      const names = [1, 2, 3, 4].map((n) => `order ${n}`);
      const outcomes = await Promise.all(names.map((name, i) => sender.send(name, pay(i + 1))));
      expect(outcomes.map((one) => read(one).is)).toEqual(names.map(() => 'committed'));
      for (const name of names) expect(read(await start().resume(name)).is).toBe('committed');
      expect(await start().unfinished()).toEqual([]);
    }
  });

  it('refuses options that make no sender', () => {
    const { gateway, store, signer } = setup();
    const good = { gateway, store, signer, chainId: CHAIN, from: payer.address };
    for (const wrong of [{ chainId: '' }, { from: 'ab' }, { store: {} }, { signer: {} }, { waitMs: -1 }]) {
      expect(() => new SafeSender({ ...good, ...wrong } as SafeSenderOptions)).toThrow(CerebralError);
    }
    const elsewhere = new GatewayClient({ baseUrl: 'https://gateway.example', chainId: 'dd'.repeat(32), fetch: gateway.getAccount as never });
    expect(() => new SafeSender({ ...good, gateway: elsewhere })).toThrow(CerebralError);
  });
});

/** How many random runs. `SEND_RUNS` asks for more. */
const RUNS = Number(process.env['SEND_RUNS'] ?? 100);
/** Whether each of them loses its store now and then. */
const LOSES = process.env['SEND_LOSES'] !== undefined;
/** Whether each of them is put back to an old copy now and then, and whether the app says so. */
const COPIES = process.env['SEND_COPIES'] !== undefined;
const DECLARES = process.env['SEND_COPIES'] !== 'unsaid';

describe('random faults', () => {
  /** A small generator (mulberry32), so that a run that fails can be run again. */
  const generator = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Every payment of a name goes to an account of its own, and one more for each time the name was forgotten. So what the
  // chain holds shows by itself how often a name was paid, also for a call whose answer the app did not live to see.
  const shops = Array.from({ length: 60 }, (_, i) => wallet(100 + i).address);
  const ALONE = ['order 1', 'order 2', 'order 3', 'nothing'];
  // These pay one amount to one receiver, two by a payment and two by a mandate, which takes no reference.
  const TWINS = ['twin 1', 'twin 2', 'debit 1', 'debit 2'];
  const NAMES = [...ALONE, ...TWINS];
  const both = wallet(90).address;

  it('never pay a name twice, never commit what was called over, and settle each name by a payment of its own', async () => {
    let broken = 0;
    let putBack = 0;
    const seen: Record<string, number> = {};
    let lost = 0;
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const random = generator(seed);
      const chance = (p: number): boolean => random() < p;
      const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;
      const node = (): 0 | 1 => (chance(0.5) ? 0 : 1);
      const { network, store, start } = setup({ waitMs: 5 });
      network.balances.set(payer.address, 60n);
      const other = wallet(0xa1); // a second device with the same key
      const times = new Map(NAMES.map((name) => [name, 0]));
      const shopOf = (name: string): string => (TWINS.includes(name) ? both : shops[ALONE.indexOf(name) * 15 + (times.get(name) as number)]) as string;
      const over = new Map<string, string[]>(); // what was said not to commit, by name
      const settled = new Map<string, { is: string; txId: string; asked: string }>(); // by name and time, what settled it
      const said = (id: string): string => {
        const body = network.chain.get(id)?.signed.tx.body as { type: string; to?: string; payee?: string; amount?: bigint; capPerPeriod?: bigint };
        return `${body?.type} ${body?.to ?? body?.payee} ${body?.amount ?? body?.capPerPeriod}`;
      };

      network.submitWay = () => pick(['pass', 'pass', 'lost_before', 'lost_after'] as Way[]);
      network.instead = ({ url, body }) => {
        if (chance(0.08)) return refusal(502, 'node_unreachable');
        if (!url.endsWith('/submit_tx')) return undefined;
        if (chance(0.1)) return network.submitTwice(body.tx); // something on the way repeats the request
        return chance(0.05) ? refusal(400, pick(['insufficient_balance', 'unknown_signer', 'mempool_full', 'nonce_too_high', 'later_reason'])) : undefined;
      };
      network.after = () => {
        if (chance(0.2)) network.commit(node());
        if (chance(0.1)) network.at = node();
        if (chance(0.05)) network.balances.set(payer.address, BigInt(Math.floor(random() * 80)));
        if (chance(0.03)) network.pools[node()].clear(); // copies wait too long and are dropped
      };

      /** One life of the app: two senders, each with a store object of its own over the one store. It may end at any write, which the store has then taken or not. */
      const live = (writes = Infinity) => {
        const life = { alive: true };
        const ends = (): never => {
          life.alive = false;
          throw new Error('the app has ended');
        };
        const adapter = () => ({
          getItem: async (name: string) => (life.alive ? store.getItem(name) : ends()),
          setItem: async (name: string, value: string) => {
            if (!life.alive) ends();
            const last = writes-- <= 0 || chance(0.04);
            if (writes >= 0 && (!last || chance(0.5))) store.setItem(name, value);
            if (last) ends();
          },
        });
        // Of the two, one may be slower: what it read first is then of the past when it acts on it.
        const sender = (delay: number): SafeSender => {
          const fetch: GatewayFetch = async (url, init) => {
            if (delay > 0) await new Promise((done) => setTimeout(done, delay));
            return life.alive ? network.fetch(url, init) : ends();
          };
          const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', readRetries: 0, fetch });
          const person = {
            sign: async (payload: Parameters<typeof other.sign>[0]) => {
              if (chance(0.04)) throw new Error('the user said no');
              return wallet(0xa1).sign(payload);
            },
          };
          return start({ store: adapter(), gateway, signer: person, waitMs: pick([5, 20]) + 8 * delay });
        };
        return { life, senders: [sender(0), sender(pick([0, 0, 2, 6]))] };
      };
      // In some runs the store is lost now and then, and the database of the browser is not.
      const copies = COPIES || (!LOSES && chance(0.15)); // in Node and React Native, where nothing outside the record tells
      const loses = !copies && (LOSES || chance(0.25));
      const tabs = shared();
      use(loses ? tabs : undefined);
      /** Every record that the store has held, of which it may lose the last few. */
      const written: string[] = [];
      let app = live();
      const { setItem } = store;
      store.setItem = (key, value) => (written.push(value), setItem(key, value));
      // A few names in each run, so that they meet each other and what happened to them before.
      const names = (loses || copies) && chance(0.5) ? [...ALONE] : [...ALONE.filter(() => chance(0.4)), ...(chance(0.5) ? TWINS.slice(0, 2) : TWINS.slice(2))];

      const check = (): void => {
        const to = [...network.chain.values()].map(({ signed }) => (signed.tx.body as { to: string }).to);
        for (const account of shops) {
          const count = to.filter((one) => one === account).length;
          expect(count, `seed ${seed}: one payment was made ${count} times`).toBeLessThanOrEqual(1);
        }
        for (const what of ['InstantPayment', 'MandateCreate']) {
          const made = [...network.chain.keys()].filter((id) => said(id) === `${what} ${both} 7`).length;
          const [one, two] = what === 'InstantPayment' ? ['twin 1', 'twin 2'] : ['debit 1', 'debit 2'];
          expect(made, `seed ${seed}: ${what} to both`).toBeLessThanOrEqual((times.get(one as string) as number) + (times.get(two as string) as number) + 2);
        }
        const ids = [...settled.values()].map(({ txId }) => txId);
        expect(new Set(ids).size, `seed ${seed}: one transaction settled two names`).toBe(ids.length);
        for (const [name, { is, txId, asked }] of settled) {
          expect(network.chain.has(txId), `seed ${seed}: ${name} was called ${is} and is in no block`).toBe(true);
          expect(is, `seed ${seed}: ${name} asked for ${asked} and got ${said(txId)}`).toBe(said(txId) === asked ? 'committed' : 'replaced');
        }
        for (const [name, ids] of over) {
          expect(ids.filter((id) => network.chain.has(id)), `seed ${seed}: ${name} was called over and committed`).toEqual([]);
        }
      };
      const note = (name: string, outcome: SendOutcome): void => {
        const { is, txIds, txId } = read(outcome);
        if (is === 'committed' || is === 'replaced') {
          const key = `${name}, time ${times.get(name)}`;
          expect(settled.get(key)?.txId ?? txId, `seed ${seed}: ${key} was settled twice`).toBe(txId);
          settled.set(key, { is, txId, asked: `${name.startsWith('debit') ? 'MandateCreate' : 'InstantPayment'} ${shopOf(name)} ${amountOf(name)}` });
        }
        seen[is] = (seen[is] ?? 0) + 1;
        over.set(name, is === 'cannotCommit' || is === 'refused' ? [...(over.get(name) ?? []), ...txIds] : (over.get(name) ?? []));
      };
      /** The orders whose payment was refused, which the app has corrected since. It keeps that itself. */
      const corrected = new Set<string>();
      const orderOf = (name: string): string => `${name}, time ${times.get(name)}`;
      const amountOf = (name: string): number => (name === 'nothing' ? (corrected.has(orderOf(name)) ? 1 : 0) : TWINS.includes(name) ? 7 : 5 * Number(name.at(-1)));
      const builder = (name: string, more = 0): TransactionBuilder => {
        const to = shopOf(name);
        const amount = BigInt(amountOf(name) + more);
        if (name.startsWith('debit')) {
          return (slot) => buildMandateCreate(CHAIN, { ...slot, payee: to, capPerPeriod: String(amount), periodBlocks: 10, termBlocks: 100 });
        }
        return ({ from, nonce }) => ({ ...buildInstantPayment(CHAIN, { from, nonce, to, amount: '1' }), body: { type: 'InstantPayment', to, amount, reference: '00'.repeat(32) } });
      };
      const act = async (sender: SafeSender, name: string, what: number): Promise<void> => {
        const { life } = app;
        const isOut = (): boolean =>
          (JSON.parse([...store.kept.values()][0] ?? '{"payments":[]}') as { payments: any[] }).payments.some(
            (one) => one.name === name && one.over === undefined && one.copies.some((copy: any) => copy.sent && !copy.refused),
          );
        const wasOut = isOut();
        try {
          const outcome =
            what < 0.65 ? await sender.send(name, builder(name)) : what < 0.8 ? await sender.replace(name, builder(name, 1)) : what < 0.95 ? await sender.resume(name) : undefined;
          if (outcome !== undefined && life.alive && read(outcome).is === 'refused' && chance(0.7)) {
            // The way on from a refusal: forget the name, and send the corrected payment for the same order.
            note(name, outcome);
            corrected.add(orderOf(name));
            await sender.forget(name);
            const again = await sender.send(name, builder(name));
            if (life.alive) note(name, again);
          } else if (outcome === undefined) {
            await sender.forget(name);
            times.set(name, (times.get(name) as number) + 1);
          } else if (life.alive) {
            note(name, outcome);
          }
        } catch (error) {
          if (!life.alive) {
            // An app that ended while it forgot does not know whether it did.
            const kept = JSON.parse([...store.kept.values()][0] ?? '{"payments":[]}').payments.some((one: { name: string }) => one.name === name);
            if (what >= 0.95 && !kept) times.set(name, (times.get(name) as number) + 1);
            return;
          }
          if (error instanceof Error && error.name === 'AssertionError') throw error;
          const reason = CerebralError.is(error) ? (error.details?.reason ?? error.code) : (error as Error).message;
          // An old record can bring back what a name stood for before it was forgotten, and an app may end between the
          // correction of an order and the `forget` that has to come before it is sent.
          // Nothing but a `forget` fails while a payment may be out. Another call may have ended it while this one waited.
          expect(wasOut && isOut() && what < 0.95 && !loses ? ['no error at all'] : ['node_unreachable', 'unknown_name', 'not_sent', 'not_over', 'nothing_to_replace', 'the user said no', ...(loses || corrected.has(orderOf(name)) ? ['name_in_use'] : [])], `seed ${seed}: ${name}`).toContain(reason);
        }
      };

      /** What the app does at each start: it pays every order that has no outcome. False when it is sent to recover first. */
      const startUp = async (): Promise<boolean> => {
        for (const name of names) {
          if (settled.has(orderOf(name))) continue;
          try {
            note(name, await start({ waitMs: 5 }).send(name, builder(name)));
          } catch (error) {
            const { details, message } = error as CerebralError;
            if (['store_lost', 'store_unreadable', 'history_not_read'].includes(details?.reason ?? '')) return false;
            expect(['node_unreachable', 'name_in_use'], `seed ${seed}: ${message}`).toContain(details?.reason);
          }
        }
        return true;
      };
      /** Read the history, and note each order that is there as paid. Its receiver, and of two alike the count, tells which it is. */
      const readHistory = (): void => {
        const mine = new Set([...settled.values()].map(({ txId }) => txId));
        for (const name of names) {
          const kind = name.startsWith('debit') ? 'MandateCreate' : 'InstantPayment';
          const asked = `${kind} ${shopOf(name)} ${amountOf(name)}`;
          if (!settled.has(orderOf(name))) {
            const txId = [...network.chain.keys()].find((id) => !mine.has(id) && said(id).startsWith(`${kind} ${shopOf(name)} `));
            if (txId === undefined) continue;
            mine.add(txId);
            settled.set(orderOf(name), { is: said(txId) === asked ? 'committed' : 'replaced', txId, asked });
          }
          times.set(name, (times.get(name) as number) + 1); // the next is another order
        }
      };
      /** The steps of the README when the store is lost. The app may be ended after each, and in the middle of one, and then starts as it always does. */
      const recoverAll = async (restored?: string): Promise<void> => {
        const settle: TransactionBuilder = ({ from, nonce }) => buildInstantPayment(CHAIN, { from, nonce, to: wallet(91).address, amount: '1' });
        let before: { settledBelow: number; lost: string[] } | undefined;
        let says = restored !== undefined; // the app has noted it, and sends nothing until that is done
        for (let turn = 0; ; turn += 1) {
          expect(turn, `seed ${seed}: the recovery does not end`).toBeLessThan(300);
          network.balances.set(payer.address, 1_000n);
          // The node may be behind when a turn begins, and catches up in the middle of it.
          const late = chance(0.3) ? Math.floor(random() * 12) : 0;
          network.stuck.fill(late > 0 ? Math.max(1, network.height - 1 - Math.floor(random() * 12)) : Infinity);
          network.readAt = undefined;
          let asked = 0;
          const { after } = network;
          network.after = (request) => (after?.(request), (asked += 1) >= late ? void network.stuck.fill(Infinity) : undefined);
          if (loses && chance(0.1)) {
            store.kept.clear(); // the store is lost once more
            before = undefined;
          }
          if (chance(0.4) && (restored === undefined || JSON.parse([...store.kept.values()][0] ?? '{}').recovering?.restored === restored)) await startUp();
          app = live(chance(0.3) ? Math.floor(random() * 5) : Infinity);
          const [sender] = app.senders as [SafeSender, SafeSender];
          const { life } = app;
          const answered = await sender.recover({ settle, waitMs: chance(0.3) ? 4 : 400, restored: says ? restored : undefined }).catch((error: CerebralError) => {
            const reason = error.details?.reason ?? error.message;
            if (life.alive) expect([...(says ? ['recovery_begun'] : ['nothing_lost']), 'not_settled', 'the user said no', 'node_unreachable'], `seed ${seed}`).toContain(reason);
            return life.alive ? reason : 'ended';
          });
          network.after = after;
          network.stuck.fill(Infinity);
          if (answered === 'nothing_lost') {
            if (restored !== undefined) {
              says = true; // the recovery that the copy held is over, and the note of the app still stands
              before = undefined;
              continue;
            }
            // Only a last write that the app did not live to confirm is lost unseen, or the declaration was taken when the app ended.
            break;
          }
          if (answered === 'recovery_begun') {
            says = false; // the copy holds one: it is ended first, and then this is said
            continue;
          }
          if (typeof answered === 'string') {
            broken += 1;
            continue;
          }
          if (before !== undefined) expect(answered, `seed ${seed}`).toEqual(before);
          else lost += 1;
          before = answered;
          if (chance(0.3)) continue;
          readHistory();
          if (chance(0.3)) continue;
          const done = await sender.confirmHistoryRead(answered.settledBelow).then(() => life.alive, () => false);
          // The declaration may have been taken although the app ended with it. Then a new recovery begins, which costs payments alone.
          if (!done && says && JSON.parse([...store.kept.values()][0] ?? '{}').recovering === undefined) before = undefined;
          if (done && restored !== undefined && !says) {
            says = true;
            before = undefined;
            continue;
          }
          if (done) break;
        }
        expect(await startUp(), `seed ${seed}: the start after a recovery`).toBe(true);
      };

      if (chance(0.5)) {
        // The app has ended before: a payment of one of the two alike is stored, and has not left.
        app = live(1);
        await act(app.senders[0] as SafeSender, names.at(-1) as string, 0);
      }
      let behind = 0;
      for (let step = 0; step < 12; step += 1) {
        if (!app.life.alive || chance(0.1)) app = live();
        const [key] = [...store.kept.keys()];
        if (loses && chance(0.2) && key !== undefined) {
          // The store is cleared, or loses its last writes. The app recovers it.
          if (chance(0.3)) store.kept.clear();
          else store.kept.set(key, written.at(-2 - Math.floor(random() * 6)) ?? (written[0] as string));
          behind = 0;
          await recoverAll();
          written.length = 0;
          check();
        }
        if (copies && chance(0.2) && key !== undefined) {
          // A backup of any age is put back, with what the app itself had noted. The app knows that, and says so.
          const copy = pick(written);
          store.kept.set(key, copy);
          for (const name of names) if (chance(0.7)) settled.delete(orderOf(name));
          behind = 0;
          app = live();
          if (DECLARES) {
            putBack += 1;
            await recoverAll(`backup ${putBack}`);
          } else {
            await startUp();
          }
          check();
        }
        // Which node answers the reads, and whether one stands still, changes between calls and not within one.
        // One that stands still does so for a while, as a node does that has fallen behind.
        if (behind === 0 && chance(0.5)) {
          behind = 4;
          network.at = 0; // the other one takes what is sent
          network.stuck[1] = network.height;
        }
        network.readAt = behind > 0 ? 1 : chance(0.5) ? undefined : node();
        behind = Math.max(0, behind - 1);
        if (behind === 0) network.stuck[1] = Infinity;
        if (chance(0.06)) {
          const tx = buildInstantPayment(CHAIN, { from: payer.address, nonce: network.nonce(payer.address), to: shop, amount: '1' });
          const { signature } = await other.sign({ domain: 'cerebral:tx:v2', bytes: bytesToHex(encodeTransaction(tx)) });
          network.submit(bytesToHex(encodeSignedTx({ tx, signature })));
          network.balances.set(shop, 0n);
        }
        const name = pick(names);
        const what = random();
        const [one, two] = app.senders as [SafeSender, SafeSender];
        // Often two at once, for one name or for two. No name is forgotten while it is paid: that is the app's to see to.
        const paired = chance(0.5) && what < 0.95;
        await Promise.all([act(one, name, what), ...(paired ? [act(two, chance(0.6) ? name : pick(names), chance(0.5) ? what : random() * 0.95)] : [])]);
        check();
      }

      // Calm: every copy that is still held anywhere gets its block, and every payment in doubt ends.
      network.instead = () => undefined;
      network.submitWay = () => 'pass';
      network.after = () => undefined;
      network.stuck.fill(Infinity);
      network.readAt = undefined;
      network.balances.set(payer.address, 10_000n);
      for (let i = 0; i < 8; i += 1) network.commit(i % 2 === 0 ? 0 : 1);
      check();
      network.after = () => network.commit();
      // A refused payment leaves its nonce free, and those after it wait until another payment takes it.
      let left = await start().unfinished();
      for (let filler = 1; left.length > 0 && filler < 9; filler += 1) {
        for (const name of left) note(name, await start({ waitMs: 60 }).resume(name));
        left = await start().unfinished();
        if (left.length > 0) await start({ waitMs: 60 }).send(`filler ${filler}`, pay(1));
      }
      expect(left, `seed ${seed}`).toEqual([]);
      check();
    }
    use(undefined);
    // Enough runs reach every case.
    if (RUNS >= 100) expect(putBack + lost).toBeGreaterThan(10);
    if (RUNS >= 100 && !LOSES) expect(putBack).toBeGreaterThan(10);
    if (RUNS >= 100) expect(broken).toBeGreaterThan(10);
    if (RUNS >= 100) expect(Object.keys(seen).sort()).toEqual(['cannotCommit', 'committed', 'refused', 'replaced', 'unknown']);
  }, Math.max(600_000, RUNS * 5_000));
});
