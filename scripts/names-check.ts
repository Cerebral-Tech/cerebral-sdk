/**
 * Names on a running devnet, through the built package as a wallet uses it: two
 * accounts want one name at once, one gets it and the other takes another, a
 * payer looks a name up, checks its account and pays it. Beside it stand a
 * gateway that lies and one of an older node. scripts/devnet-test.sh starts the
 * devnet:
 *
 *   scripts/devnet-test.sh <cerebral-node checkout> scripts/names-check.ts
 *
 * The devices are played by test keys that the devnet's faucet funds.
 */

import { deepEqual, equal, ok } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  GatewayClient,
  HANDLE_RULE,
  SafeSender,
  buildInstantPayment,
  buildNameRegister,
  networkFromGenesis,
  type CerebralError,
  type GatewayFetch,
  type NameLookup,
  type SendOutcome,
  type SignPayload,
  type TransactionBuilder,
} from '@cerebral/sdk';
import { ed25519Key, p256Key, type TestKey } from './test-keys.ts';

const [address, genesisFile] = process.argv.slice(2);
if (address === undefined || genesisFile === undefined) {
  console.error("usage: node scripts/names-check.ts <the gateway's address> <the devnet's genesis.bin>");
  process.exit(2);
}
const say = (text: string): void => console.log(`${new Date().toISOString().slice(11, 23)} ${text}`);
const short = (hex: string): string => `${hex.slice(0, 12)}...`;

const chainId = (await new GatewayClient({ baseUrl: address }).getChainStatus()).chainId;
const network = networkFromGenesis(readFileSync(genesisFile), chainId);
/** The status of each submit, in the order of the answers. */
const submitted: number[] = [];
const watched: GatewayFetch = async (url, init) => {
  const answer = await fetch(url, init);
  if (url.endsWith('/v1/submit_tx')) submitted.push(answer.status);
  return answer;
};
const gateway = new GatewayClient({ baseUrl: address, network, fetch: watched });
const { ledger } = await gateway.getChainParams();
ok(ledger.enabledKinds.includes(64), 'the devnet takes names');
say(`chain ${short(chainId)} takes names`);

/** What a device keeps. */
const device = () => {
  const kept = new Map<string, string>();
  return { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string): void => void kept.set(name, value) };
};
const signerOf = (key: TestKey) => ({
  sign: async ({ domain, bytes }: SignPayload) => {
    const digest = createHash('sha256').update(`${domain}\0`).update(bytes, 'hex').digest();
    return { signer: key.address, signature: key.signDigest(digest).toString('hex') };
  },
});
const [shop, rival, payer] = [ed25519Key(0xe1), p256Key(), ed25519Key(0xe3)];
const senders = new Map([shop, rival, payer].map((key) => [key, new SafeSender({ gateway, chainId, from: key.address, signer: signerOf(key), store: device(), waitMs: 60_000, pollMs: 400 })]));
const send = (key: TestKey, name: string, build: TransactionBuilder): Promise<SendOutcome> => (senders.get(key) as SafeSender).send(name, build);
const take = (name: string): TransactionBuilder => (slot) => buildNameRegister(chainId, { ...slot, name, shown: HANDLE_RULE });
const read = (outcome: SendOutcome): { is: string; reason?: string; nonce: number } =>
  outcome.match<{ is: string; reason?: string; nonce: number }>({
    committed: ({ nonce }) => ({ is: 'committed', nonce }), unknown: ({ nonce, reason }) => ({ is: 'unknown', nonce, reason }), refused: ({ nonce, reason }) => ({ is: 'refused', nonce, reason }),
    cannotCommit: ({ nonce }) => ({ is: 'cannotCommit', nonce }), replaced: ({ nonce }) => ({ is: 'replaced', nonce }),
  });
type Found = { is: 'known' | 'first' | 'changed' | 'free' | 'noNames' } & Record<string, any>;
const found = (lookup: NameLookup): Found =>
  lookup.match<Found>({
    known: (is) => ({ is: 'known', ...is }), first: (is) => ({ is: 'first', ...is }), changed: (is) => ({ is: 'changed', ...is }), free: (is) => ({ is: 'free', ...is }), noNames: () => ({ is: 'noNames' }),
  });

for (const [who, key] of [['the shop', shop], ['the rival', rival], ['the payer', payer]] as const) {
  for (;;) {
    try {
      await gateway.fundAccount(key.address);
      say(`the faucet pays ${who}`);
      break;
    } catch (error) {
      const { reason, retryAfterMs } = (error as CerebralError).details ?? {};
      if (reason !== 'faucet_window') throw error; // the faucet pays one caller once a second
      await new Promise((done) => setTimeout(done, retryAfterMs ?? 1_000));
    }
  }
}
for (const { address: account } of [shop, rival, payer]) while (!(await gateway.getAccount(account)).exists) await new Promise((done) => setTimeout(done, 300));

const phone = device();
const free = found(await gateway.getName('corner-shop', phone));
deepEqual([free.is, free['lookAlike']], ['free', null]);
say('corner-shop is free, and the phone remembers that it saw so');

// Both are sent before a block takes either.
const wanted: Array<[string, TestKey]> = [['the shop', shop], ['the rival', rival]];
const raced = await Promise.all(wanted.map(async ([who, key]) => ({ who, key, ...read(await send(key, 'my handle', take('corner-shop'))) })));
for (const { who, is, reason } of raced) say(`${who} registers corner-shop: ${is}${reason === undefined ? '' : ` (${reason})`}`);
say(`the first two submits were answered ${submitted.slice(0, 2).join(' and ')}`);
const winner = raced.find(({ is }) => is === 'committed');
const loser = raced.find(({ is }) => is === 'refused');
ok(winner && loser, 'one gets the name');
equal(loser.reason, 'name_taken');
const after = await gateway.getAccount(loser.key.address);
deepEqual([after.nonce, after.balance, after.name], [0, '1000000', null]);
say(`${loser.who} paid no fee, and its nonce is still 0`);

await (senders.get(loser.key) as SafeSender).forget('my handle');
const second = read(await send(loser.key, 'my handle', take('paper-moon')));
deepEqual([second.is, second.nonce], ['committed', 0]);
equal((await gateway.getAccount(loser.key.address)).name, 'paper-moon');
say(`${loser.who} forgets that try and registers paper-moon: ${second.is} at nonce ${second.nonce}`);
const third = read(await send(loser.key, 'another handle', take('paper-sun')));
deepEqual([third.is, third.reason], ['refused', 'account_has_name']);
say(`it asks for one more: ${third.is} (${third.reason})`);

const first = found(await gateway.getName('corner-shop', phone));
equal(first.is, 'first');
equal(first['accountToCheck'], winner.key.address);
deepEqual(first['warnings'].map(({ kind }: { kind: string }) => kind), ['recent', 'seen_free']);
say(`the payer looks corner-shop up: ${short(first['accountToCheck'])} to check, with the warnings recent and seen_free`);
const alike = found(await gateway.getName('c0rnershop', phone));
deepEqual([alike.is, alike['lookAlike']], ['free', { kind: 'another_name_reads_the_same', registered: 'corner-shop' }]);
say('c0rnershop is free, with the warning that corner-shop reads the same');

const to: string = await first['confirm']({ comparedWithPayee: 'in_person', warningsShown: first['warnings'] });
let refused: string | undefined;
try {
  buildInstantPayment(chainId, { from: payer.address, nonce: 0, to: 'corner-shop', amount: '2500' });
} catch (error) {
  refused = (error as CerebralError).details?.reason;
}
equal(refused, 'name_in_place_of_account');
const before = BigInt((await gateway.getAccount(to)).balance);
equal(read(await send(payer, 'order 1', (slot) => buildInstantPayment(chainId, { ...slot, to, amount: '2500' }))).is, 'committed');
equal(BigInt((await gateway.getAccount(to)).balance) - before, 2500n);
say('the payer confirms the account and pays it 2500; the name in its place is refused before signing');
const known = found(await gateway.getName('corner-shop', phone));
deepEqual([known.is, known['account']], ['known', to]);
say('corner-shop is known from then on');

/** A gateway of the same chain that changes what it passes on of `path`. */
const through = (path: string, change: (json: any) => any): GatewayClient =>
  new GatewayClient({
    baseUrl: address, network,
    fetch: async (url, init) => {
      const answer = await fetch(url, init);
      return new URL(url).pathname.startsWith(path) ? new Response(JSON.stringify(change(await answer.json())), { status: answer.status, headers: { 'content-type': 'application/json' } }) : answer;
    },
  });
const lie = found(await through('/v1/names/', (json) => ({ ...json, account: payer.address })).getName('corner-shop', phone));
deepEqual([lie.is, lie['kept'], lie['given']], ['changed', to, payer.address]);
say('a gateway that gives another account for corner-shop: changed');
const { name: _, ...older } = await through('/v1/accounts/', ({ name: _, ...rest }) => rest).getAccount(to);
const newer = await gateway.getAccount(to);
deepEqual({ ...older, name: 'corner-shop' }, newer);
say('an account without its name, as an older node gives it, reads as before');
const items = (await gateway.getAccountHistory(to)).names;
deepEqual(items?.map(({ name }) => name), ['corner-shop']);
say('registered, raced for, looked up and paid by names');
