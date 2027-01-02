/**
 * The customer's side, which in a real product is an app on the customer's
 * phone. Each customer's test key and sent payments are in data/<name>.db.
 */

import { buildInstantPayment, buildMandateCancel, buildMandateCreate } from '@cerebral/sdk';
import { accountOf, fund, makeAccount, pay, senderOf, type Net } from '../shared/account.ts';
import { nameOf, runCommand, whole } from '../shared/cli.ts';
import type { Store } from '../shared/store.ts';

const senderFor = (net: Net, store: Store) => senderOf(net, accountOf(store, 'customer'), store);

await runCommand(import.meta.dirname, {
  start: ['<name>', async ({ gateway }, store) => {
    const { address } = makeAccount(store, 'customer');
    await fund(gateway, address);
    console.log(address);
  }],
  // The customer signs once: who may collect, how much in a period, how long a period is and when it all ends.
  sign: ['<name> <order> <shop> <most in a period> <blocks in a period> <blocks in all>', async (net, store, _, order, payee, cap, period, term) => {
    const terms = { payee: payee as string, capPerPeriod: String(whole(cap as string, 'The most')), periodBlocks: whole(period as string, 'A period'), termBlocks: whole(term as string, 'The term') };
    const { txId } = await pay(senderFor(net, store), `sign ${order}`, (slot) => buildMandateCreate(net.chainId, { ...slot, ...terms }));
    store.setItem(`mandate:${order}`, txId);
    console.log(txId);
  }],
  // The customer can end it at any time, without the shop, and pays no fee for it.
  cancel: ['<name> <order>', async (net, store, _, order) => {
    const mandateId = store.getItem(`mandate:${order}`);
    if (mandateId === null) throw new Error(`There is no mandate for ${order}.`);
    const { height } = await pay(senderFor(net, store), `cancel ${order}`, (slot) => buildMandateCancel(net.chainId, { ...slot, mandateId }));
    console.log(`cancelled in block ${height}`);
  }],
  pay: ['<name> <what for> <to> <amount>', async (net, store, _, what, to, amount) => {
    const { height } = await pay(senderFor(net, store), `pay ${what}`, (slot) => buildInstantPayment(net.chainId, { ...slot, to: to as string, amount: String(whole(amount as string, 'The amount')) }));
    console.log(`paid ${amount} in block ${height}`);
  }],
}, ([name]) => `${nameOf(name)}.db`);
