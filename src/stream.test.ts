import { describe, expect, it } from 'vitest';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { GatewayClient, type ChainBlock, type FollowOptions, type GatewayResponse } from './gateway.js';
import { answer, CHAIN, gatewayFetch, refusal, streamed } from './gateway-helpers.js';

const hashOf = (height: number, fork = ''): string => `${fork}${height}`.padStart(64, fork ? 'f' : '0');
/** Text that a stream brings a moment after it has opened, made only then. */
const later = (text: () => string) => async (): Promise<string> => (await new Promise((done) => setTimeout(done, 15)), text());
const txOf = (height: number, position: number): string => `${height}${position}`.padStart(64, 'e');
const settled = (height: number) => ({
  type: 'payment_settled', height, payment_id: hashOf(height), sender: `00${hashOf(1)}`, receiver: `00${hashOf(2)}`, amount: '5',
});

/** A chain whose block `h` holds `h % 3` transactions, and one settlement where `h` is even. */
const txCount = (height: number): number => height % 3;
const transitions = (height: number): object[] => (height % 2 === 0 ? [settled(height)] : []);
const block = (height: number) => ({
  height, hash: hashOf(height), parent: hashOf(height - 1), round: height, post_root: hashOf(9),
  tx_ids: Array.from({ length: txCount(height) }, (_, i) => txOf(height, i)), transitions: transitions(height),
});
const event = (data: { type: string; [field: string]: unknown }): string => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
/** The highest block that a stream has named: a gateway serves it from then on. */
let named = 0;
const run = (height: number): string => (named = Math.max(named, height), runOf(height));
const runOf = (height: number): string =>
  [
    { type: 'block', height, hash: hashOf(height), tx_count: txCount(height), transition_count: transitions(height).length },
    ...(transitions(height) as Array<{ type: string }>),
    ...Array.from({ length: txCount(height) }, (_, position) => ({ type: 'tx', height, position, id: txOf(height, position), kind: 'refund' })),
  ]
    .map(event)
    .join('');

/** A gateway at `head` whose every connection to the stream gives the next of `streams`. */
function chain(head: number, streams: Array<(at: { head: number }) => GatewayResponse>, instead: (path: string) => GatewayResponse | undefined = () => undefined) {
  const at = { head };
  named = 0;
  const { fetch, asked } = gatewayFetch(({ url }) => {
    const path = new URL(url).pathname;
    const other = instead(path);
    if (other) return other;
    if (path === '/v1/events') return (streams.shift() ?? (() => refusal(503, 'busy')))(at);
    if (path === '/v1/chain/status') {
      return answer(200, {
        protocol_version: 5, chain_id: CHAIN, height: Math.max(at.head, named), head_hash: hashOf(at.head), root_hash: hashOf(9), mempool_size: 0, fee_refusals: 0,
      });
    }
    const height = Number(path.split('/').at(-1));
    return height <= Math.max(at.head, named) ? answer(200, block(height)) : refusal(404, 'block_not_found');
  });
  const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', fetch, retryBaseMs: 1, readRetries: 0, requestsPerSecond: 100_000 });
  return { gateway, at, paths: () => asked.map(({ url }) => new URL(url).pathname) };
}

/** Follow until `count` blocks have come. */
async function follow(gateway: GatewayClient, count: number, options: FollowOptions = {}): Promise<ChainBlock[]> {
  const got: ChainBlock[] = [];
  for await (const one of gateway.followBlocks({ pollMs: 5, ...options })) {
    got.push(one);
    if (got.length === count) break;
  }
  return got;
}
const heights = (blocks: ChainBlock[]): number[] => blocks.map(({ height }) => height);

async function failure(work: Promise<unknown>): Promise<CerebralError> {
  const error = await work.then(
    () => 'nothing failed',
    (caught) => caught,
  );
  if (!CerebralError.is(error)) throw new Error(`no CerebralError: ${String(error)}`);
  return error;
}

describe('the events of one connection', () => {
  const read = async (chunks: Array<string | Uint8Array>): Promise<unknown[]> => {
    const { gateway } = chain(0, [() => streamed(chunks)]);
    const seen: unknown[] = [];
    for await (const one of gateway.streamEvents()) seen.push(one);
    return seen;
  };
  const tx = { type: 'tx', height: 1, position: 0, id: txOf(1, 0), kind: 'refund' };

  it('reads any line end, comments, and data over several lines', async () => {
    const data = JSON.stringify(tx);
    const cut = data.indexOf(',') + 1;
    for (const end of ['\n', '\r\n', '\r']) {
      const text = [':', ': alive', 'event: tx', `data: ${data.slice(0, cut)}`, `data:${data.slice(cut)}`, 'id: 7', '', ''].join(end);
      expect(await read([...text])).toEqual([tx]);
    }
  });

  it('gives no event that the end cut off', async () => {
    expect(await read([event(tx), event(tx).slice(0, -1)])).toEqual([tx]);
  });

  it('gives an event of a new kind as unknown', async () => {
    expect(await read([event({ type: 'later', of: 'é' })])).toEqual([{ type: 'unknown', sent: { type: 'later', of: 'é' } }]);
    const bytes = new TextEncoder().encode(event({ type: 'later', of: 'é' }));
    expect(await read(Array.from(bytes, (byte) => Uint8Array.of(byte)))).toEqual([{ type: 'unknown', sent: { type: 'later', of: 'é' } }]);
  });

  it('refuses an event that is not of the contract, and one with no end', async () => {
    expect((await failure(read(['data: no json\n\n']))).code).toBe(CerebralErrorCode.BadAnswer);
    expect((await failure(read([event({ ...tx, id: 'x' })]))).message).toContain("'id'");
    expect((await failure(read(['data: ', ...Array.from({ length: 40 }, () => 'x'.repeat(50_000))]))).details?.reason).toBe('event_too_long');
  });

  it('passes on a refusal, and says where a body does not stream', async () => {
    const { gateway } = chain(0, [() => refusal(429, 'rate_limited'), () => answer(200, '')]);
    const all = async (): Promise<void> => {
      for await (const _ of gateway.streamEvents());
    };
    expect((await failure(all())).details?.reason).toBe('rate_limited');
    expect((await failure(all())).code).toBe(CerebralErrorCode.PlatformUnsupported);
  });

  it('closes the connection when the app stops, and at the signal', async () => {
    const connections = [streamed([event(tx)], true), streamed([event(tx)], true)];
    const { gateway } = chain(0, connections.map((one) => () => one));
    for await (const _ of gateway.streamEvents()) break;
    expect(connections[0]?.cancelled()).toBe(true);
    const stop = new AbortController();
    const seen: unknown[] = [];
    for await (const one of gateway.streamEvents({ signal: stop.signal })) {
      seen.push(one);
      setTimeout(() => stop.abort(), 5);
    }
    expect([seen.length, connections[1]?.cancelled()]).toEqual([1, true]);
  });

  it('ends a connection that brings nothing for too long', async () => {
    const connection = streamed([event(tx)], true);
    const { gateway } = chain(0, [() => connection]);
    const all = async (): Promise<void> => {
      for await (const _ of gateway.streamEvents({ idleMs: 20 }));
    };
    expect((await failure(all())).code).toBe(CerebralErrorCode.Timeout);
    expect(connection.cancelled()).toBe(true);
  });
});

describe('what following costs', () => {
  const withParent = (height: number, parent = hashOf(height - 1)): string => run(height).replace('"type":"block",', `"type":"block","parent":"${parent}",`);

  it('reads nothing for a block whose event names its parent, and gives it as a read does', async () => {
    const [read] = await follow(chain(8, []).gateway, 1, { after: 7 });
    const { gateway, paths } = chain(7, [() => streamed([later(() => withParent(8) + withParent(9))], true)]);
    const blocks = await follow(gateway, 2, { after: 7 });
    expect([blocks[0], heights(blocks)]).toEqual([read, [8, 9]]);
    expect(paths()).toEqual(['/v1/chain/status', '/v1/events', '/v1/chain/status']);
  });

  it('holds a streamed parent to the block before, and reads what a stream leaves out', async () => {
    const wrong = chain(7, [() => streamed([later(() => withParent(8, hashOf(7, 'a')))], true)]);
    expect((await failure(follow(wrong.gateway, 1, { after: 7, afterHash: hashOf(7) }))).details?.reason).toBe('parent_mismatch');
    const gap = chain(7, [() => streamed([later(() => withParent(10))], true)]);
    expect(heights(await follow(gap.gateway, 3, { after: 7 }))).toEqual([8, 9, 10]);
    expect(gap.paths().slice(3)).toEqual(['/v1/blocks/8', '/v1/blocks/9']);
  });

  it('reads a block whose events do not fit together', async () => {
    const good = withParent(8);
    for (const events of [
      good.replaceAll('"height":8,"position"', '"height":9,"position"'), good.replace('"position":1', '"position":0'), good.replace('"height":8,"payment_id"', '"height":7,"payment_id"'),
      good.replace(/event: tx[^]*?\n\n/, '') + withParent(9), good.replace('"tx_count":2', '"tx_count":9000000'),
    ]) {
      expect(events).not.toBe(good);
      const { gateway, paths } = chain(7, [() => streamed([later(() => (run(8), events)), later(() => withParent(9))], true)]);
      expect(heights(await follow(gateway, 1, { after: 7 }))).toEqual([8]);
      expect(paths()).toContain('/v1/blocks/8');
    }
  });

  it('waits for every event of a block, its transitions as well', async () => {
    // Block 6 has a settlement and no transaction.
    const [read] = await follow(chain(6, []).gateway, 1, { after: 5 });
    expect(read?.transitions).toHaveLength(1);
    const { gateway, paths } = chain(5, [() => streamed([later(() => withParent(6))], true)]);
    expect(await follow(gateway, 1, { after: 5 })).toEqual([read]);
    expect(paths()).not.toContain('/v1/blocks/6');
  });

  it('passes over a block that a stream gives twice, and reads one that names more events than it waits for', async () => {
    const twice = chain(7, [() => streamed([later(() => withParent(8) + withParent(8) + withParent(9))], true)]);
    expect(heights(await follow(twice.gateway, 2, { after: 7 }))).toEqual([8, 9]);
    const endless = chain(7, [() => streamed([later(() => withParent(8).replace('"tx_count":2', '"tx_count":9000000'))], true)]);
    expect(heights(await follow(endless.gateway, 1, { after: 7 }))).toEqual([8]);
  });

  it('takes at most half of what one address may ask, and less while others ask', async () => {
    const at: number[] = [];
    const { fetch } = gatewayFetch(({ url }) => {
      const path = new URL(url).pathname;
      if (path.startsWith('/v1/blocks/')) at.push(Date.now());
      if (path === '/v1/events') return answer(200, '');
      if (path.startsWith('/v1/accounts/')) return refusal(400, 'bad_account_hex');
      return path === '/v1/chain/status'
        ? answer(200, { protocol_version: 5, chain_id: CHAIN, height: 99, head_hash: hashOf(9), root_hash: hashOf(9), mempool_size: 0, fee_refusals: 0 })
        : answer(200, block(Number(path.split('/').at(-1))));
    });
    // Another client of the same gateway, as the sender has.
    const options = { baseUrl: 'https://paced.example', fetch, readRetries: 0, requestsPerSecond: 40 };
    const [follower, sender] = [new GatewayClient(options), new GatewayClient(options)];
    const from = Date.now();
    await follow(follower, 41, { after: 0 });
    expect(Date.now() - from).toBeGreaterThanOrEqual(1900);
    const quiet = Math.max(...at.map((time) => at.filter((other) => other >= time && other < time + 950).length));
    expect(quiet).toBeLessThanOrEqual(20);
    // The sender asks nearly all that is left.
    at.length = 0;
    let asking = true;
    const busy = (async () => {
      while (asking) {
        await sender.getAccount(`00${hashOf(1)}`).catch(() => undefined);
        await new Promise((done) => setTimeout(done, 24));
      }
    })();
    await new Promise((done) => setTimeout(done, 1000));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 2000);
    await follow(follower, 99, { after: 0, signal: stop.signal });
    asking = false;
    await busy;
    expect(at.length).toBeGreaterThan(0); // it is slow and does not stand still
    expect(at.length).toBeLessThan(15);
  }, 15_000);

  it('refuses a hash with no height, and takes one in capitals', async () => {
    expect((await failure(follow(chain(3, []).gateway, 1, { afterHash: hashOf(2) }))).code).toBe(CerebralErrorCode.InvalidArgument);
    expect((await failure(follow(chain(3, []).gateway, 1, { after: 2, afterHash: 'xyz' }))).code).toBe(CerebralErrorCode.InvalidArgument);
    const upper = hashOf(2, 'ab').toUpperCase();
    const { gateway } = chain(3, [], (path) => (path === '/v1/blocks/3' ? answer(200, { ...block(3), parent: hashOf(2, 'ab') }) : undefined));
    expect(heights(await follow(gateway, 1, { after: 2, afterHash: upper }))).toEqual([3]);
  });
});

describe('following the blocks', () => {
  it('catches up from the last height the app saw, then streams, with no gap and no double', async () => {
    const { gateway, paths } = chain(5, [
      (at) => {
        at.head = 7; // two blocks come while the stream opens
        return streamed([run(6), run(7), run(8), run(9)]);
      },
    ]);
    const blocks = await follow(gateway, 7, { after: 2 });
    expect(heights(blocks)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(paths().filter((path) => path.startsWith('/v1/blocks/'))).toEqual([3, 4, 5, 6, 7, 8, 9].map((height) => `/v1/blocks/${height}`));
  });

  it('gives a block whole, whichever of its events have come', async () => {
    const [read] = await follow(chain(8, []).gateway, 1, { after: 7 });
    expect(read).toEqual({
      height: 8, hash: hashOf(8), parent: hashOf(7), txIds: [txOf(8, 0), txOf(8, 1)],
      transitions: [expect.objectContaining({ type: 'payment_settled', paymentId: hashOf(8) })],
    });
    const first = run(8).slice(0, run(8).indexOf('\n\n') + 2);
    const { gateway } = chain(7, [(at) => ((at.head = 8), streamed([first], true))]);
    expect(await follow(gateway, 1, { after: 7 })).toEqual([read]);
  });

  it('gives a block that was made while the stream opened, though the stream then says nothing', async () => {
    const { gateway } = chain(5, [(at) => ((at.head = 6), streamed([], true))]);
    expect(heights(await follow(gateway, 1, { after: 5 }))).toEqual([6]);
  });

  it('gives a block when the stream says that there is one, over the same connection', async () => {
    let reads = 0;
    const { gateway, paths } = chain(5, [
      () => ({
        ...answer(200, ''),
        body: {
          getReader: () => ({
            read: async () => {
              await new Promise((done) => setTimeout(done, 15));
              return (reads += 1) <= 2 ? { done: false, value: new TextEncoder().encode(run(5 + reads)) } : new Promise<never>(() => undefined);
            },
            cancel: async () => undefined,
          }),
        },
      }),
    ]);
    expect(heights(await follow(gateway, 2, { after: 5 }))).toEqual([6, 7]);
    expect(paths()).toEqual(['/v1/chain/status', '/v1/events', '/v1/chain/status', '/v1/blocks/6', '/v1/blocks/7']);
  });

  it('starts at the next block when the app names none', async () => {
    expect(heights(await follow(chain(5, [() => streamed([run(6)], true)]).gateway, 1))).toEqual([6]);
  });

  it('reads what it missed across a reconnect, a block cut in half included', async () => {
    const whole = run(5);
    const { gateway, at } = chain(3, [
      () => streamed([run(4), whole.slice(0, whole.lastIndexOf('event: tx'))]),
      () => {
        at.head = 9;
        return streamed([run(9), run(10)], true);
      },
    ]);
    const troubles: unknown[] = [];
    const next = follow(gateway, 7, { after: 3, onTrouble: (error) => troubles.push(error) });
    expect(heights(await next)).toEqual([4, 5, 6, 7, 8, 9, 10]);
    expect(troubles).toHaveLength(1);
  });

  it('reads the blocks that a stream skips, and passes over one that it repeats', async () => {
    const { gateway, at } = chain(1, [() => ((at.head = 1), streamed([run(2), run(2), run(1), run(5)], true))]);
    const got: number[] = [];
    for await (const { height } of gateway.followBlocks({ after: 1 })) {
      got.push(height);
      at.head = 5;
      if (height === 5) break;
    }
    expect(got).toEqual([2, 3, 4, 5]);
  });

  it('reads by height where no body streams, or no stream is free', async () => {
    for (const streams of [[() => answer(200, '')], []]) {
      const { gateway, at } = chain(2, streams);
      setTimeout(() => (at.head = 4), 15);
      expect(heights(await follow(gateway, 4, { after: 0 }))).toEqual([1, 2, 3, 4]);
    }
  });

  it('goes on after any fault that may pass, and tells the app', async () => {
    let faults = 3;
    const { gateway } = chain(3, [() => streamed([run(4)], true)], () => (faults-- > 0 ? refusal(502, 'node_unreachable') : undefined));
    const troubles: CerebralError[] = [];
    expect(heights(await follow(gateway, 4, { after: 0, onTrouble: (error) => troubles.push(error) }))).toEqual([1, 2, 3, 4]);
    expect(troubles.map(({ details }) => details?.reason)).toEqual(['node_unreachable', 'node_unreachable', 'node_unreachable']);
  });

  it('stops at a streamed block that does not follow the one before it', async () => {
    const { gateway } = chain(1, [(at) => ((at.head = 2), streamed([run(2)], true))], (path) =>
      path === '/v1/blocks/2' ? answer(200, { ...block(2), parent: hashOf(1, 'a') }) : undefined,
    );
    expect((await failure(follow(gateway, 2, { after: 0 }))).details?.reason).toBe('parent_mismatch');
    const later = chain(1, [() => streamed([run(2)], true)], (path) => (path === '/v1/blocks/2' ? answer(200, { ...block(2), parent: hashOf(1, 'a') }) : undefined));
    expect((await failure(follow(later.gateway, 2, { after: 0 }))).details?.reason).toBe('parent_mismatch');
  });

  it('holds the first block to the hash the app stored', async () => {
    expect(heights(await follow(chain(3, []).gateway, 1, { after: 2, afterHash: hashOf(2) }))).toEqual([3]);
    expect((await failure(follow(chain(3, []).gateway, 1, { after: 2, afterHash: hashOf(2, 'a') }))).details?.reason).toBe('parent_mismatch');
  });

  it('tells the app when the chain is below the height it saw', async () => {
    const troubles: CerebralError[] = [];
    const stop = new AbortController();
    const { gateway } = chain(3, [() => streamed([run(4)], true)]);
    const got = await follow(gateway, 1, { after: 5000, signal: stop.signal, onTrouble: (error) => (troubles.push(error), stop.abort()) });
    expect([got, troubles[0]?.details?.reason]).toEqual([[], 'node_behind']);
  });

  it('closes the connection when the app leaves the loop', async () => {
    for (const chunks of [[run(4)], [run(4), run(5)]]) {
      const connection = streamed(chunks, true);
      const { gateway } = chain(5, [() => connection]);
      await follow(gateway, 1, { after: 4 });
      const busy = streamed(chunks, true);
      await follow(chain(3, [(at) => ((at.head = 5), busy)]).gateway, 1, { after: 3 });
      await new Promise((done) => setTimeout(done, 5));
      expect(busy.cancelled()).toBe(true);
    }
  });

  it('stops at blocks that do not follow one another, and at another chain', async () => {
    const forked = chain(3, [], (path) => (path === '/v1/blocks/3' ? answer(200, { ...block(3), parent: hashOf(2, 'a') }) : undefined));
    expect((await failure(follow(forked.gateway, 3, { after: 0 }))).details?.reason).toBe('parent_mismatch');
    let chainId = CHAIN;
    const reset = chain(1, [], (path) =>
      path === '/v1/chain/status'
        ? answer(200, {
            protocol_version: 5, chain_id: chainId, height: 1, head_hash: hashOf(1), root_hash: hashOf(9), mempool_size: 0, fee_refusals: 0,
          })
        : undefined,
    );
    setTimeout(() => (chainId = 'dd'.repeat(32)), 15);
    expect((await failure(follow(reset.gateway, 9, { after: 0 }))).details?.reason).toBe('wrong_chain');
  });

  it('ends quietly at the signal', async () => {
    const stop = new AbortController();
    const { gateway } = chain(2, [() => streamed([], true)]);
    setTimeout(() => stop.abort(), 20);
    expect(heights(await follow(gateway, 9, { after: 0, signal: stop.signal }))).toEqual([1, 2]);
  });

  it('refuses a height that is none', async () => {
    expect((await failure(follow(chain(2, []).gateway, 1, { after: -1 }))).code).toBe(CerebralErrorCode.InvalidArgument);
  });
});
