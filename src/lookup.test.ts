/** A lookup as a wallet meets it: every case, what is remembered, and a gateway that lies. */

import { describe, expect, it } from 'vitest';
import { CerebralError } from './errors.js';
import { GatewayClient } from './gateway.js';
import { answer, gatewayFetch, readJson, refusal } from './gateway-helpers.js';
import type { NameCases, NameLookup } from './lookup.js';

const document = readJson('contract/openapi.json');
const params = Object.values<any>(document.paths['/v1/chain/params'].get.responses['200'].content['application/json'].examples)[0].value;
const CHAIN = params.chain_id;
const RECORD = `cerebral-names:${CHAIN}`;
const ANN = `00${'a1'.repeat(32)}`;
const EVE = `00${'e5'.repeat(32)}`;
const DAY = 86_400; // blocks, at one a second

/** What a wallet keeps on its device. */
function device(start?: string) {
  const kept = new Map<string, string>(start === undefined ? [] : [[RECORD, start]]);
  return { kept, getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string): void => void kept.set(name, value) };
}
type Held = { account: string; at: number };
interface World {
  height: number;
  names: Record<string, Held>;
  kinds?: number[];
  interval?: number;
  /** What the gateway says in place of the truth. */
  lie?: (record: any) => any;
}
const reading = (text: string): string => text.replace(/-/g, '').replace(/0/g, 'o').replace(/1/g, 'l');
function network(world: World) {
  const { fetch, asked } = gatewayFetch(({ url }) => {
    const path = new URL(url).pathname;
    if (path === '/v1/chain/params') {
      return answer(200, { ...params, propose_interval_ms: world.interval ?? 1000, ledger: { ...params.ledger, enabled_kinds: world.kinds ?? [1, 2, 64] } });
    }
    const name = decodeURIComponent(path.replace('/v1/names/', ''));
    const held = Object.hasOwn(world.names, name) ? world.names[name] : undefined;
    const similar = held ? undefined : Object.keys(world.names).find((other) => reading(other) === reading(name));
    const record = {
      name, height: world.height, account: held?.account ?? null, similar: similar ?? null, tx_id: held ? 'cd'.repeat(32) : null, registered_at: held?.at ?? null,
    };
    return answer(200, world.lie ? world.lie(record) : record);
  });
  const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', chainId: CHAIN, fetch, readRetries: 0 });
  return { gateway, asked, world };
}
/** The case of a lookup and what it holds. */
const read = (lookup: NameLookup): any =>
  lookup.match<any>({
    known: (is) => ({ is: 'known', ...is }),
    first: (is) => ({ is: 'first', ...is }),
    changed: (is) => ({ is: 'changed', ...is }),
    free: (is) => ({ is: 'free', ...is }),
    noNames: () => ({ is: 'noNames' }),
  });
const failure = (work: Promise<unknown>): Promise<CerebralError> =>
  work.then(
    () => {
      throw new Error('it was taken');
    },
    (error) => error,
  );
const old = (account = ANN): Held => ({ account, at: 10 });

describe('a name that is looked up', () => {
  it('is a first until the person has confirmed its account, and known from then on', async () => {
    const memory = device();
    const { gateway, asked } = network({ height: 30 * DAY, names: { 'corner-shop': old() } });
    const first = read(await gateway.getName('corner-shop', memory));
    expect(first).toMatchObject({ is: 'first', name: 'corner-shop', accountToCheck: ANN, registeredAt: 10, height: 30 * DAY, txId: 'cd'.repeat(32), warnings: [] });
    expect(first.account).toBeUndefined();
    expect(read(await gateway.getName('corner-shop', memory)).is).toBe('first');
    expect(await first.confirm()).toBe(ANN);
    expect(read(await gateway.getName('corner-shop', memory))).toEqual({ is: 'known', name: 'corner-shop', account: ANN });
    expect(read(await gateway.getName('corner-shop', device())).is).toBe('first'); // another device
    expect(asked.filter(({ url }) => url.endsWith('/params'))).toHaveLength(1); // they never change
  });

  it('warns of one that is younger than seven days, by the blocks', async () => {
    const at = 100;
    const kinds = async (height: number, interval = 1000): Promise<string[]> =>
      read(await network({ height, interval, names: { shop: { account: ANN, at } } }).gateway.getName('shop', device())).warnings.map(({ kind }: any) => kind);
    expect(await kinds(at)).toEqual(['recent']);
    expect(await kinds(at + 7 * DAY - 1)).toEqual(['recent']);
    expect(await kinds(at + 7 * DAY)).toEqual([]);
    expect(await kinds(at + 7 * DAY, 500)).toEqual(['recent']);
    expect(await kinds(at + 14 * DAY, 500)).toEqual([]);
  });

  it('warns of one that this device saw free before', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 5000, names: {} });
    expect(read(await gateway.getName('shop', memory))).toEqual({ is: 'free', name: 'shop', lookAlike: null });
    world.names = { shop: { account: EVE, at: 5001 } };
    world.height = 5001 + 30 * DAY;
    expect(read(await gateway.getName('shop', memory)).warnings).toEqual([{ kind: 'seen_free', atHeight: 5000 }]);
    expect(read(await gateway.getName('shop', device())).warnings).toEqual([]);
  });

  it('warns of one that looks like a name this person confirmed', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { 'modern-bank': old() } });
    await read(await gateway.getName('modern-bank', memory)).confirm();
    world.names['rnodern-bank'] = old(EVE);
    expect(read(await gateway.getName('rnodern-bank', memory)).warnings).toEqual([{ kind: 'looks_like_one_you_know', known: 'modern-bank' }]);
  });

  it('names a registered look-alike as a warning, and gives no account for it', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { paypa1: old(EVE) } });
    const free = read(await gateway.getName('paypal', device()));
    expect(free).toEqual({ is: 'free', name: 'paypal', lookAlike: { kind: 'another_name_reads_the_same', registered: 'paypa1' } });
  });

  it('is noNames on a network that takes none, which is not asked for it', async () => {
    const { gateway, asked } = network({ height: 5, names: {}, kinds: [1, 2] });
    expect(read(await gateway.getName('shop', device())).is).toBe('noNames');
    expect(asked).toHaveLength(1);
  });

  it('is noNames at a node that has no such route', async () => {
    const { fetch } = gatewayFetch(({ url }) => (url.endsWith('/params') ? answer(200, { ...params, ledger: { ...params.ledger, enabled_kinds: [1, 64] } }) : refusal(404, 'not_found')));
    const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', chainId: CHAIN, fetch });
    expect(read(await gateway.getName('shop', device())).is).toBe('noNames');
  });

  it('is refused before anything is asked when no account can have it', async () => {
    const { gateway, asked } = network({ height: 5, names: {} });
    for (const [name, reason] of [['Thandi', 'bad_name'], ['../faucet', 'bad_name'], ['5k', 'name_starts_with_digit'], ['a?b', 'bad_name']] as const) {
      expect((await failure(gateway.getName(name, device()))).details?.reason).toBe(reason);
    }
    expect(asked).toEqual([]);
  });

  it('is a name like any other when every object has a field of that word', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: {} });
    expect(read(await gateway.getName('constructor', memory)).is).toBe('free');
    world.names = { constructor: old() };
    expect(await read(await gateway.getName('constructor', memory)).confirm()).toBe(ANN);
    expect(read(await gateway.getName('constructor', memory)).is).toBe('known');
  });

  it('is asked for again after a fault of the parameters', async () => {
    let faults = 1;
    const { gateway: working } = network({ height: 5, names: {} });
    expect(working).toBeDefined();
    const { fetch } = gatewayFetch(({ url }) => {
      if (url.endsWith('/params')) return (faults -= 1) >= 0 ? refusal(500, 'internal') : answer(200, { ...params, ledger: { ...params.ledger, enabled_kinds: [1] } });
      return refusal(404, 'not_found');
    });
    const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', chainId: CHAIN, fetch, readRetries: 0 });
    expect((await failure(gateway.getName('shop', device()))).code).toBe('gateway_error');
    expect(read(await gateway.getName('shop', device())).is).toBe('noNames');
  });
});

describe('the result', () => {
  it('opens with a function for each case alone', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    const lookup = await gateway.getName('shop', device());
    // @ts-expect-error A wallet that leaves a case out does not compile.
    expect(() => lookup.match({ known: () => 1 })).toThrow(/first/);
    // @ts-expect-error There is no account on it.
    expect(lookup.account).toBeUndefined();
    const whole: NameCases<number> = { known: () => 1, first: () => 2, changed: () => 3, free: () => 4, noNames: () => 5 };
    expect(lookup.match(whole)).toBe(2);
    expect(JSON.parse(JSON.stringify(lookup))).toEqual({ lookup: 'first', name: 'shop' }); // for a log, with no account in it
  });

  it('needs a memory', async () => {
    const { gateway, asked } = network({ height: 5, names: {} });
    // @ts-expect-error The memory cannot be left out.
    expect((await failure(gateway.getName('shop'))).message).toMatch(/getItem and setItem/);
    expect(asked).toEqual([]);
  });
});

describe('a gateway that lies about a name', () => {
  it('cannot name the chain, under which a confirmed name would be a new one', async () => {
    const { fetch, asked } = gatewayFetch(() => refusal(500, 'internal'));
    const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', fetch });
    expect((await failure(gateway.getName('shop', device()))).message).toMatch(/chainId or network/);
    expect(asked).toEqual([]);
  });

  it('is seen when a known name leads to another account, or to none', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { shop: old() } });
    await read(await gateway.getName('shop', memory)).confirm();
    world.names = { shop: old(EVE) };
    expect(read(await gateway.getName('shop', memory))).toEqual({ is: 'changed', name: 'shop', kept: ANN, given: EVE });
    world.names = {};
    expect(read(await gateway.getName('shop', memory))).toEqual({ is: 'changed', name: 'shop', kept: ANN, given: null });
    world.names = { shop: old() };
    expect(read(await gateway.getName('shop', memory)).is).toBe('known'); // the lie changed nothing here
  });

  it('is not taken for a liar when its node is only behind', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 5000, names: { shop: old() } });
    await read(await gateway.getName('shop', memory)).confirm();
    world.names = {};
    world.height = 9;
    expect((await failure(gateway.getName('shop', memory))).details?.reason).toBe('node_behind');
  });

  const none = { account: null, tx_id: null, registered_at: null };
  it.each<[string, (record: any) => any]>([
    ['another name', (r) => ({ ...r, name: 'shop-2' })],
    ['half a registration', (r) => ({ ...r, tx_id: null })],
    ['a registration with no height', (r) => ({ ...r, registered_at: null })],
    ['a transaction and no account', (r) => ({ ...r, account: null })],
    ['a registration in the future', (r) => ({ ...r, registered_at: r.height + 1 })],
    ['a registration before the first block', (r) => ({ ...r, registered_at: 0 })],
    ['an account and a look-alike', (r) => ({ ...r, similar: 'sh0p' })],
    ['a look-alike that reads otherwise', (r) => ({ ...r, ...none, similar: 'shops' })],
    ['the name as its own look-alike', (r) => ({ ...r, ...none, similar: 'shop' })],
    ['a look-alike that is no name', (r) => ({ ...r, ...none, similar: 'pay Eve now' })],
    ['an account that is none', (r) => ({ ...r, account: 'eve' })],
  ])('is refused with %s', async (_, lie) => {
    const { gateway } = network({ height: 5000, names: { shop: old() }, lie });
    const error = await failure(gateway.getName('shop', device()));
    expect(error.code).toBe('bad_answer');
    expect(error.message).not.toMatch(/eve/i);
  });

  it('passes with a false account at the first lookup, which is why a person checks it', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old(EVE) } });
    expect(read(await gateway.getName('shop', device()))).toMatchObject({ is: 'first', accountToCheck: EVE });
  });
});

describe('the memory', () => {
  it('that does not read is an error and never empty', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old(EVE) } });
    for (const damaged of [
      '', '{', '[]', '{"confirmed":[]}', '{"confirmed":[["shop","x",1]],"free":[]}', '{"confirmed":[["shop"]],"free":[]}', '{"confirmed":[],"free":[["Shop",1]]}',
      `{"confirmed":[["shop","${ANN}",1],["shop","${EVE}",1]],"free":[]}`,
    ]) {
      expect((await failure(gateway.getName('shop', device(damaged)))).details?.reason).toBe('names_unreadable');
    }
  });

  it('that does not keep what it is given lets nobody confirm', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    const forgets = { getItem: () => null, setItem: () => undefined };
    expect((await failure(read(await gateway.getName('shop', forgets)).confirm())).details?.reason).toBe('not_stored');
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect((await failure(read(await gateway.getName('shop', full)).confirm())).details?.reason).toBe('not_stored');
  });

  it('may answer later, as that of React Native does, and two at once lose nothing', async () => {
    const plain = device();
    const later = (): Promise<void> => new Promise((done) => setTimeout(done, 2));
    const slow = {
      getItem: async (name: string) => (await later(), plain.getItem(name)),
      setItem: async (name: string, value: string) => (await later(), plain.setItem(name, value)),
    };
    const { gateway } = network({ height: 30 * DAY, names: { one: old(), two: old(EVE) } });
    const found = await Promise.all(['one', 'two', 'three', 'four'].map((name) => gateway.getName(name, slow)));
    await Promise.all(found.slice(0, 2).map((lookup) => read(lookup).confirm()));
    const { confirmed, free } = JSON.parse(plain.kept.get(RECORD) as string);
    expect(confirmed.map(([name]: [string]) => name).sort()).toEqual(['one', 'two']);
    expect(free.map(([name]: [string]) => name).sort()).toEqual(['four', 'three']);
  });

  it('keeps the newest 200 names that it saw free, and every one that was confirmed', async () => {
    const memory = device();
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    await read(await gateway.getName('shop', memory)).confirm();
    const name = (i: number): string => `n${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`;
    for (let i = 0; i < 205; i += 1) await gateway.getName(name(i), memory);
    const { confirmed, free } = JSON.parse(memory.kept.get(RECORD) as string);
    expect([confirmed.length, free.length, free[0][0], free.at(-1)[0]]).toEqual([1, 200, name(5), name(204)]);
  });

  it('confirms no other account for a name that has one, and is apart for each chain', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { shop: old() } });
    const before = read(await gateway.getName('shop', memory));
    world.names = { shop: old(EVE) };
    const lied = read(await gateway.getName('shop', memory));
    await before.confirm();
    expect((await failure(lied.confirm())).details?.reason).toBe('name_changed');
    expect([...memory.kept.keys()]).toEqual([RECORD]);
  });
});
