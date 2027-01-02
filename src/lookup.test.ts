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
const MAL = `00${'3a'.repeat(32)}`;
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
/** Confirm as an app does whose person has compared the account and seen each warning. */
const checked = (first: any): Promise<string> => first.confirm({ comparedWithPayee: 'in_person', warningsShown: first.warnings });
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
    expect(await checked(first)).toBe(ANN);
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
    await checked(read(await gateway.getName('modern-bank', memory)));
    world.names['rnodern-bank'] = old(EVE);
    expect(read(await gateway.getName('rnodern-bank', memory)).warnings).toEqual([{ kind: 'looks_like_one_you_know', known: 'modern-bank' }]);
  });

  it('warns of each name that it looks like, and not of the first alone', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { shop: old(), 'modern-bank': old(), 'rnodern-bank': old(EVE) } });
    for (const name of ['shop', 'modern-bank', 'rnodern-bank']) await checked(read(await gateway.getName(name, memory)));
    world.names['modem-bank'] = old(MAL);
    expect(read(await gateway.getName('modem-bank', memory)).warnings).toEqual(['modern-bank', 'rnodern-bank'].map((known) => ({ kind: 'looks_like_one_you_know', known })));
  });

  it.each(['corner-shops', 'corner-shop-pay', 'the-corner-shop', 'corner-shcp', 'cornor-shop', 'conrer-shop', 'corner-hop', 'c-o-r-n-e-r-s-h-o-p-2', 'corner'])('warns that %s is close to corner-shop, which was confirmed', async (name) => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { 'corner-shop': old() } });
    await checked(read(await gateway.getName('corner-shop', memory)));
    world.names[name] = old(EVE);
    expect(read(await gateway.getName(name, memory)).warnings).toEqual([{ kind: 'close_to_one_you_know', known: 'corner-shop' }]);
  });

  it.each(['flower-shop', 'shop', 'corner-cafe', 'corn-shop'])('gives no such warning for %s', async (name) => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { 'corner-shop': old() } });
    await checked(read(await gateway.getName('corner-shop', memory)));
    world.names[name] = old(EVE);
    expect(read(await gateway.getName(name, memory)).warnings).toEqual([]);
  });

  it('warns of a name whose reading this device saw free, however it was written', async () => {
    const memory = device();
    const { gateway, world } = network({ height: 5000, names: {} });
    await gateway.getName('cornershop', memory);
    world.names = { 'corner-shop': { account: EVE, at: 5001 } };
    world.height = 5001 + 30 * DAY;
    // Its reading is taken now, so this is no sighting of a free one.
    expect(read(await gateway.getName('c0rnershop', memory))).toMatchObject({ is: 'free', lookAlike: { registered: 'corner-shop' } });
    expect(read(await gateway.getName('corner-shop', memory)).warnings).toEqual([{ kind: 'seen_free', atHeight: 5000 }]);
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
    expect(await checked(read(await gateway.getName('constructor', memory)))).toBe(ANN);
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

describe('confirm', () => {
  const found = async (names: Record<string, Held> = { shop: { account: ANN, at: 30 * DAY } }) => {
    const memory = device();
    return { memory, first: read(await network({ height: 30 * DAY, names }).gateway.getName('shop', memory)) };
  };

  it('asks how the account was compared, and takes no other word', async () => {
    const { first, memory } = await found();
    for (const comparedWithPayee of [undefined, true, '', 'yes', 'last_characters']) {
      expect((await failure(first.confirm({ comparedWithPayee, warningsShown: first.warnings }))).details?.reason).toBe('not_compared');
    }
    expect((await failure(first.confirm())).details?.reason).toBe('not_compared');
    expect(memory.kept.size).toBe(0);
    expect(await first.confirm({ comparedWithPayee: 'channel_known_before', warningsShown: first.warnings })).toBe(ANN);
  });

  it('asks which warnings were shown, and misses none', async () => {
    const { first, memory } = await found();
    expect(first.warnings.map(({ kind }: any) => kind)).toEqual(['recent']);
    for (const warningsShown of [undefined, true, [], [{ kind: 'seen_free', atHeight: 1 }]]) {
      expect((await failure(first.confirm({ comparedWithPayee: 'in_person', warningsShown }))).details?.reason).toBe('warnings_not_shown');
    }
    expect(memory.kept.size).toBe(0);
  });

  it('is not told by a list that was emptied', async () => {
    const { first } = await found();
    first.warnings.length = 0;
    expect((await failure(first.confirm({ comparedWithPayee: 'in_person', warningsShown: first.warnings }))).details?.reason).toBe('warnings_not_shown');
  });

  it('does not compile without both', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    const no = (): undefined => undefined;
    const lookup = await gateway.getName('shop', device());
    // @ts-expect-error Nobody was asked.
    await expect(lookup.match<unknown>({ known: no, first: (payee) => payee.confirm(), changed: no, free: no, noNames: no })).rejects.toThrow(/compare/);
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
    await checked(read(await gateway.getName('shop', memory)));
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
    await checked(read(await gateway.getName('shop', memory)));
    world.names = {};
    world.height = 9;
    expect((await failure(gateway.getName('shop', memory))).details?.reason).toBe('node_behind');
  });

  /** A device where corner-shop was confirmed, and what its gateway says from then on. */
  async function afterCornerShop() {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { 'corner-shop': old() } });
    await checked(read(await gateway.getName('corner-shop', memory)));
    return { memory, gateway, world, before: memory.kept.get(RECORD) };
  }

  it('is proved by an account for a name that reads as a confirmed one', async () => {
    const { memory, gateway, world, before } = await afterCornerShop();
    for (const account of [EVE, ANN]) {
      world.names['cornershop'] = old(account);
      expect((await failure(gateway.getName('cornershop', memory)))).toMatchObject({ code: 'bad_answer', details: { reason: 'contradicts_confirmed_name' } });
    }
    expect(memory.kept.get(RECORD)).toBe(before);
  });

  it('is proved by such a name that is free with nothing like it, or with another', async () => {
    const { memory, gateway, world, before } = await afterCornerShop();
    expect(read(await gateway.getName('cornershop', memory))).toMatchObject({ is: 'free', lookAlike: { registered: 'corner-shop' } });
    world.names = {};
    expect((await failure(gateway.getName('cornershop', memory))).details?.reason).toBe('contradicts_confirmed_name');
    world.names = { 'c0rner-shop': old(EVE) };
    expect((await failure(gateway.getName('cornershop', memory))).details?.reason).toBe('contradicts_confirmed_name');
    expect(memory.kept.get(RECORD)).toBe(before);
    // A node from before the registration tells the truth.
    world.names = {};
    world.height = 9;
    expect((await failure(gateway.getName('cornershop', memory))).details?.reason).toBe('node_behind');
  });

  it.each([['another account', EVE], ['the same account', ANN]])('is proved when two such names are looked up before either is confirmed: %s', async (_, account) => {
    const memory = device();
    const { gateway, world } = network({ height: 30 * DAY, names: { 'corner-shop': old() } });
    const one = read(await gateway.getName('corner-shop', memory));
    world.names = { cornershop: old(account) };
    const other = read(await gateway.getName('cornershop', memory));
    await checked(one);
    expect((await failure(checked(other))).details?.reason).toBe('name_changed');
  });

  it.each<[string, Partial<World> | undefined]>([['no kind of names', { kinds: [1, 2] }], ['no route of names', undefined]])('is seen when a network with a confirmed name has %s', async (_, change) => {
    const { memory } = await afterCornerShop();
    const { fetch } = gatewayFetch(({ url }) => (url.endsWith('/params') ? answer(200, { ...params, ledger: { ...params.ledger, enabled_kinds: [1, 64] } }) : refusal(404, 'not_found')));
    const gateway = change ? network({ height: 30 * DAY, names: {}, ...change }).gateway : new GatewayClient({ baseUrl: 'https://gateway.example', chainId: CHAIN, fetch });
    expect(read(await gateway.getName('corner-shop', memory))).toEqual({ is: 'changed', name: 'corner-shop', kept: ANN, given: null });
    expect((await failure(gateway.getName('another', memory))).details?.reason).toBe('contradicts_confirmed_name');
  });

  it('with a huge height at the first lookup does not make each later node one that is behind', async () => {
    for (const at of [10, 2 ** 53 - 1]) {
      const memory = device();
      const { gateway, world } = network({ height: 2 ** 53 - 1, names: { shop: { account: EVE, at } } });
      await checked(read(await gateway.getName('shop', memory)));
      world.height = 40 * DAY;
      world.names = {};
      expect(read(await gateway.getName('shop', memory))).toEqual({ is: 'changed', name: 'shop', kept: EVE, given: null });
      world.names = { shop: { account: EVE, at: 9 } };
      expect(read(await gateway.getName('shop', memory)).is).toBe('known');
    }
  });

  it('or is behind: before the block of the registration by a day at most, and not at it', async () => {
    const at = 10 * DAY;
    const memory = device();
    const { gateway, world } = network({ height: at + 5, names: { shop: { account: ANN, at } } });
    await checked(read(await gateway.getName('shop', memory)));
    world.names = {};
    const told = async (height: number): Promise<unknown> => {
      world.height = height;
      return gateway.getName('shop', memory).then((lookup) => read(lookup).is, (error) => error.details.reason);
    };
    expect([await told(at), await told(at - 1), await told(at - DAY), await told(at - DAY - 1)]).toEqual(['changed', 'node_behind', 'node_behind', 'changed']);
  });

  it('is no proxy that answers 404, which says nothing of names', async () => {
    for (const said of [answer(404, '<html>'), refusal(404, 'no_upstream'), answer(404, '{}')]) {
      const { fetch } = gatewayFetch(({ url }) => (url.endsWith('/params') ? answer(200, { ...params, ledger: { ...params.ledger, enabled_kinds: [1, 64] } }) : said));
      const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', chainId: CHAIN, fetch, readRetries: 0 });
      expect((await failure(gateway.getName('shop', device()))).code).toBe('gateway_error');
    }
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

  it('is read by the form of its names alone, so that a stricter rule of later leaves it whole', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    const kept = device(JSON.stringify({ confirmed: [['shop-20261', ANN, 5]], free: [['5k', 5]] }));
    expect(read(await gateway.getName('shop', kept)).is).toBe('first');
  });

  it('that does not keep what it is given lets nobody confirm', async () => {
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    const forgets = { getItem: () => null, setItem: () => undefined };
    expect((await failure(checked(read(await gateway.getName('shop', forgets))))).details?.reason).toBe('not_stored');
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect((await failure(checked(read(await gateway.getName('shop', full))))).details?.reason).toBe('not_stored');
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
    await Promise.all(found.slice(0, 2).map((lookup) => checked(read(lookup))));
    const { confirmed, free } = JSON.parse(plain.kept.get(RECORD) as string);
    expect(confirmed.map(([name]: [string]) => name).sort()).toEqual(['one', 'two']);
    expect(free.map(([name]: [string]) => name).sort()).toEqual(['four', 'three']);
  });

  it('keeps the newest 200 names that it saw free, and every one that was confirmed', async () => {
    const memory = device();
    const { gateway } = network({ height: 30 * DAY, names: { shop: old() } });
    await checked(read(await gateway.getName('shop', memory)));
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
    await checked(before);
    expect((await failure(checked(lied))).details?.reason).toBe('name_changed');
    expect([...memory.kept.keys()]).toEqual([RECORD]);
  });
});
