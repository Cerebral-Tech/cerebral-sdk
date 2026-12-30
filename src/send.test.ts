/**
 * The sender against a small network of its own (`FakeNetwork`), since what it
 * must get right is what happens when answers are lost.
 */

import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildInstantPayment } from './build.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { GatewayClient } from './gateway.js';
import { answer, CHAIN, FakeNetwork, refusal, wallet, type Way } from './gateway-helpers.js';
import { SafeSender, type SafeSenderOptions, type SendOutcome, type TransactionBuilder } from './send.js';
import { randomReference, transactionId } from './tx.js';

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
    new SafeSender({ gateway, chainId: CHAIN, from: payer.address, signer, store, waitMs: 60, pollMs: 1, settleMs: 1, ...options, ...more });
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
    const arms = { committed: () => 1, refused: () => 1, cannotCommit: () => 1 };
    expect(() => outcome.match(arms as never)).toThrow('unknown');
    expect(Object.keys(outcome)).toEqual([]);
    expect(JSON.parse(JSON.stringify(outcome))).toMatchObject({ outcome: 'committed', name: 'order 1' });
  });

  it('does not compile without the unknown case', () => {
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
    const three = "committed: () => 'a', refused: () => 'b', cannotCommit: () => 'c'";
    expect([check(`${three}, unknown: () => 'd'`), check(three)]).toEqual([0, 1]);
  });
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
    expect(read(await start().send('order 1', pay(6))).is).toBe('committed');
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
    network.lag[1] = 1;
    expect(read(await sender.send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'node_behind' });
    expect(read(await start().send('order 1', pay(5))).is).toBe('unknown');
    expect([paid(network), signer.signed.length]).toEqual([['5'], 1]);
    network.lag[1] = 0;
    expect(read(await start().resume('order 1')).is).toBe('committed');
  });

  it('a proof is taken again from the node of the day before anything is signed', async () => {
    const { network, signer, sender, start } = setup();
    network.after = ({ url }) => {
      if (url.includes('/accounts/')) network.nonces.set(payer.address, 1);
    };
    expect(read(await sender.send('order 1', pay(5))).is).toBe('cannotCommit');
    network.lag[0] = 1;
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
    network.lag[1] = 1;
    expect(read(await start().send('rent of February', pay(5)))).toMatchObject({ is: 'unknown', nonce: 1 });
    network.lag[1] = 0;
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
      expect(error.message).toContain('Nothing was sent');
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
    const failing = { getItem: store.getItem, setItem: (name: string, value: string) => { if (++writes > 1) throw new Error('disk'); store.setItem(name, value); } };
    expect(read(await start({ store: failing }).send('order 1', pay(5))).is).toBe('committed');
  });
});

describe('a refusal', () => {
  it('of a payment never sent before is refused, and leaves the nonce to the next one', async () => {
    const { network, sender, start } = setup();
    expect(read(await sender.send('order 1', pay(2_000_000)))).toMatchObject({ is: 'refused', reason: 'insufficient_balance', nonce: 0 });
    expect(network.submits()).toHaveLength(1);
    expect(await start().unfinished()).toEqual([]);
    commitAtOnce(network);
    expect(read(await start().send('order 2', pay(5)))).toMatchObject({ is: 'committed', nonce: 0 });
    // The nonce is used, so the first can never commit.
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'cannotCommit' });
    expect(paid(network)).toEqual(['5']);
  });

  it('is mended by a new call, with the same bytes', async () => {
    const { network, signer, sender, start } = setup();
    await sender.send('order 1', pay(2_000_000));
    expect(read(await start().send('order 1', pay(2_000_000))).is).toBe('refused');
    expect(read(await start().resume('order 1'))).toMatchObject({ is: 'refused', reason: 'insufficient_balance' });
    network.balances.set(payer.address, 3_000_000n);
    commitAtOnce(network);
    expect(read(await start().send('order 1', pay(2_000_000))).is).toBe('committed');
    expect([signer.signed.length, new Set(network.submits()).size]).toEqual([1, 1]);
  });

  it('leaves a doubt by any answer but a 400 with a reason that this SDK knows', async () => {
    for (const said of [
      refusal(400, 'later_reason'), refusal(400, 'bad_request'), refusal(400, 'nonce_too_low'), refusal(403, 'forbidden'), refusal(413, 'body_too_large'), refusal(429, 'rate_limited'),
      refusal(500, 'server_error'), refusal(502, 'node_unreachable'), refusal(503, 'busy'), refusal(503, 'insufficient_balance'), refusal(504, 'timeout'), answer(400, '<html>'),
      answer(200, '{}'), answer(202, { status: 'later', mempool_size: 1 }),
    ]) {
      const { network, sender } = setup({ waitMs: 15, settleMs: 1000 });
      network.instead = ({ url }) => (url.endsWith('/submit_tx') ? said : undefined);
      expect(read(await sender.send('order 1', pay(5))).is).toBe('unknown');
    }
  });

  it('after a lost answer stays a doubt, also for the next start', async () => {
    const { network, sender, start } = setup();
    network.submitWay = () => 'lost_before';
    await sender.send('order 1', pay(5));
    network.submitWay = () => 'pass';
    network.balances.set(payer.address, 0n);
    expect(read(await start().send('order 1', pay(5)))).toMatchObject({ is: 'unknown', reason: 'insufficient_balance' });
    // So the next payment does not take its nonce.
    network.balances.set(payer.address, 10n);
    expect(read(await start().send('order 2', pay(5))).nonce).toBe(1);
  });

  it('waits for another payment of the account at the same nonce', async () => {
    const { network, signer, sender, start } = setup();
    await sender.send('order 1', pay(2_000_000));
    expect(read(await start().send('order 2', pay(5)))).toMatchObject({ is: 'unknown', nonce: 0 });
    network.balances.set(payer.address, 3_000_000n);
    expect(read(await start().send('order 1', pay(2_000_000)))).toMatchObject({ is: 'refused', reason: 'duplicate_slot' });
    expect(read(await start().replace('order 1', pay(7)))).toMatchObject({ is: 'refused', reason: 'duplicate_slot' });
    expect(signer.signed).toHaveLength(2);
    network.commit();
    expect(read(await start().send('order 1', pay(2_000_000))).is).toBe('cannotCommit');
    network.after = () => network.commit();
    expect(read(await start().send('order 1', pay(2_000_000)))).toMatchObject({ is: 'committed', nonce: 1 });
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
    expect(second).toMatchObject({ is: 'committed', nonce: 0 });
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

  it('a reference made anew at each call does not make it another payment', async () => {
    const { network, signer, sender, start } = setup();
    const build: TransactionBuilder = ({ from, nonce }) =>
      buildInstantPayment(CHAIN, { from, nonce, to: shop, amount: '5', reference: randomReference() });
    await sender.send('order 1', build);
    network.commit();
    expect(read(await start().send('order 1', build)).is).toBe('committed');
    // After a restart the builders refuse the old reference. The record needs no new one.
    const refuses: TransactionBuilder = ({ from, nonce }) => buildInstantPayment(CHAIN, { from, nonce, to: shop, amount: '5', reference: '7f'.repeat(32) });
    expect(read(await start().send('order 1', refuses)).is).toBe('committed');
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
      good.replace(other.payments[0].copies[0].id, 'ab'.repeat(32)), good.replace('"nonce":0', '"nonce":1'), good.replace('"open"', '"later"'),
      good.replace('"payments":[', '"payments":[5,'), good.replace(payer.address, shop),
    ];
    for (const text of broken) {
      expect(text).not.toBe(good);
      store.kept.set(name, text);
      for (const call of [() => start().send('order 1', pay(5)), () => start().send('order 2', pay(5)), () => start().resume('order 1'), () => start().unfinished()]) {
        expect((await failure(call())).details?.reason).toBe('store_unreadable');
      }
    }
    store.kept.set(name, good.replace(raw, raw.replace(/..$/, '00'))); // its signature
    const submits = network.submits().length;
    expect((await failure(start().resume('order 1'))).details?.reason).toBe('store_unreadable');
    expect([signer.signed.length, network.submits().length]).toEqual([1, submits]);
    store.kept.set(name, good);
    network.commit();
    expect(read(await start().resume('order 1')).is).toBe('committed');
  });

  it('forgets only what is over', async () => {
    const { network, sender, start } = setup();
    await sender.send('order 1', pay(5));
    expect((await failure(sender.forget('order 1'))).details?.reason).toBe('not_over');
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

describe('random faults', () => {
  /** A small generator (mulberry32), so that a run that fails can be run again. */
  const generator = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it('never pay a name twice, and never commit what was called refused or cannotCommit', async () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = generator(seed);
      const { network, start } = setup({ waitMs: 4 });
      network.balances.set(payer.address, 40n);
      const other = wallet(0xa1); // a second device with the same key
      const ids = new Map<string, Set<string>>();
      const over = new Map<string, string[]>(); // ids that were said not to commit, by name
      network.submitWay = () => (['pass', 'pass', 'lost_before', 'lost_after'] as Way[])[Math.floor(random() * 4)] as Way;
      network.instead = () => (random() < 0.1 ? refusal(502, 'node_unreachable') : undefined);
      network.after = () => {
        if (random() < 0.15) network.commit(random() < 0.5 ? 0 : 1);
        if (random() < 0.05) network.at = network.at === 0 ? 1 : 0;
        if (random() < 0.05) network.balances.set(payer.address, BigInt(Math.floor(random() * 60)));
        if (random() < 0.03) network.pools[random() < 0.5 ? 0 : 1].clear(); // copies wait too long and are dropped
      };
      let sender = start();
      const note = (name: string, outcome: SendOutcome): void => {
        const { is, txIds } = read(outcome);
        seen[is] = (seen[is] ?? 0) + 1;
        const all = ids.get(name) ?? new Set();
        txIds.forEach((id: string) => all.add(id));
        ids.set(name, all);
        over.set(name, is === 'cannotCommit' || is === 'refused' ? txIds : []);
      };
      const check = (): void => {
        for (const [name, all] of ids) {
          const committed = [...all].filter((id) => network.chain.has(id));
          expect(committed.length, `seed ${seed}: ${name} was paid ${committed.length} times`).toBeLessThanOrEqual(1);
          const lied = (over.get(name) ?? []).filter((id) => network.chain.has(id));
          expect(lied, `seed ${seed}: ${name} was called over and committed`).toEqual([]);
        }
      };
      for (let step = 0; step < 14; step += 1) {
        const name = `order ${1 + Math.floor(random() * 3)}`;
        const amount = 5 * Number(name.at(-1));
        const act = random();
        if (act < 0.2) sender = start(); // the app starts again
        if (act > 0.93) {
          const nonce = network.nonce(payer.address);
          const tx = buildInstantPayment(CHAIN, { from: payer.address, nonce, to: shop, amount: '1' });
          const { signature } = await other.sign({ domain: 'cerebral:tx:v2', bytes: Buffer.from((await import('./tx.js')).encodeTransaction(tx)).toString('hex') });
          network.submit(Buffer.from((await import('./tx.js')).encodeSignedTx({ tx, signature })).toString('hex'));
          expect(transactionId(tx)).toHaveLength(64);
        }
        try {
          const outcome =
            act < 0.7 ? await sender.send(name, pay(amount)) : act < 0.85 ? await sender.replace(name, pay(amount + 1)) : await sender.resume(name);
          note(name, outcome);
        } catch (error) {
          // Before anything is signed a call may fail; `replace` makes a name stand for a payment of another amount as well.
          if (!CerebralError.is(error)) throw error;
          expect(['node_unreachable', 'unknown_name', 'name_in_use']).toContain(error.details?.reason);
        }
        check();
      }
      // Calm: every copy that is still held anywhere gets its block.
      network.instead = () => undefined;
      network.submitWay = () => 'pass';
      network.balances.set(payer.address, 1_000n);
      network.after = () => undefined;
      for (let i = 0; i < 8; i += 1) network.commit(i % 2 === 0 ? 0 : 1);
      check();
      network.after = () => network.commit();
      for (const name of await start({ waitMs: 500 }).unfinished()) {
        const outcome = await start({ waitMs: 500 }).resume(name);
        note(name, outcome);
        expect(read(outcome).is, `seed ${seed}: ${name}`).toMatch(/committed|cannotCommit/);
      }
      check();
    }
    // The runs reached every case.
    expect(Object.keys(seen).sort()).toEqual(['cannotCommit', 'committed', 'refused', 'unknown']);
  }, 120_000);
});
