/** The group's command line. In a real group each person runs it on their own device: data/<name>.db is what one person has. */

import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { buildInstantPayment, checkReceivingAddress } from '@cerebral/sdk';
import { accountOf, fund, makeAccount, pay, senderOf, type Net } from '../shared/account.ts';
import { nameOf, runCommand, whole } from '../shared/cli.ts';
import type { Store } from '../shared/store.ts';
import { contribute, describe, payOut, readPot, type Terms } from './pot.ts';

const senderFor = (net: Net, store: Store) => senderOf(net, accountOf(store, 'me'), store);

/** The person's own copy of what was agreed. */
function termsOf(store: Store): Terms {
  const terms = store.getItem('terms');
  if (terms === null) throw new Error('This person is in no pot yet.');
  return JSON.parse(terms) as Terms;
}

await runCommand(import.meta.dirname, {
  start: ['<name>', async ({ gateway }, store) => {
    const { address } = makeAccount(store, 'me');
    await fund(gateway, address);
    console.log(address);
  }],
  open: ['<organiser> <contribution> <blocks in a round> <name=address ...> <file>', async ({ gateway, chainId }, store, _, contribution, blocks, people, file) => {
    if (store.getItem('terms') !== null) throw new Error('This person holds a pot already.');
    const pot = accountOf(store, 'me').address;
    const members = (people as string).trim().split(/\s+/).map((one) => {
      const [name, address = ''] = one.split('=');
      return { name: nameOf(name), address: checkReceivingAddress(address, `the address of ${name}`) };
    });
    if (new Set(members.flatMap(({ name, address }) => [name, address])).size < 2 * members.length) throw new Error('A name or an address is there twice.');
    if (members.some(({ address }) => address === pot)) throw new Error('The account that holds the pot cannot be that of a member.');
    const terms: Terms = {
      chainId, pot, contribution: String(whole(contribution as string, 'The contribution')),
      startsAt: (await gateway.getChainStatus()).height + 1, roundBlocks: whole(blocks as string, 'A round'), members,
    };
    writeFileSync(file as string, `${JSON.stringify(terms, null, 2)}\n`);
    store.setItem('terms', JSON.stringify(terms));
    console.log(`${members.length} rounds of ${terms.roundBlocks} blocks, ${terms.contribution} from each of ${members.length} members`);
  }],
  join: ['<name> <file>', async ({ chainId }, store, name, file) => {
    const terms = JSON.parse(readFileSync(file as string, 'utf8')) as Terms;
    if (store.getItem('terms') !== null) throw new Error('This person is in a pot already.');
    if (terms.chainId !== chainId) throw new Error('This pot is on another network.');
    const turn = terms.members.findIndex((one) => one.name === name && one.address === accountOf(store, 'me').address) + 1;
    if (turn === 0) throw new Error(`These terms do not have ${name} with the address of their account.`);
    store.setItem('terms', JSON.stringify(terms));
    console.log(`${name} pays ${terms.contribution} in each of ${terms.members.length} rounds, and is paid in round ${turn}`);
  }],
  show: ['<name>', async ({ gateway }, store) => {
    const terms = termsOf(store);
    describe(terms, await readPot(gateway, terms)).forEach((line) => console.log(line));
  }],
  contribute: ['<name>', async (net, store, name) => console.log(await contribute(net.gateway, termsOf(store), name as string, senderFor(net, store)))],
  'pay-out': ['<organiser>', async (net, store) => console.log(await payOut(net.gateway, termsOf(store), senderFor(net, store)))],
  wait: ['<name> <round>', async ({ gateway }, store, _, round) => {
    const { startsAt, roundBlocks } = termsOf(store);
    const begins = startsAt + (whole(round as string, 'The round') - 1) * roundBlocks;
    while ((await gateway.getChainStatus()).height < begins) await pause(1_000);
    console.log(`round ${round} has begun`);
  }],
  // Any other payment from a person's own account.
  pay: ['<name> <what for> <to> <amount>', async (net, store, _, what, to, amount) => {
    const { height } = await pay(senderFor(net, store), `pay ${what}`, (slot) => buildInstantPayment(net.chainId, { ...slot, to: to as string, amount: String(whole(amount as string, 'The amount')) }));
    console.log(`paid ${amount} in block ${height}`);
  }],
}, ([name]) => `${nameOf(name)}.db`);
