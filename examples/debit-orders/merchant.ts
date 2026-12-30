/** The shop's command line. Its records and its test keys are in data/shop.db. */

import { accountOf, fund, senderOf, type Net } from '../shared/account.ts';
import { runCommand, whole } from '../shared/cli.ts';
import type { Store } from '../shared/store.ts';
import { Collector } from './collector.ts';

const collectorOf = (net: Net, store: Store): Collector => {
  const shop = accountOf(store, 'shop');
  return new Collector({ net, store, shop: shop.address, sender: senderOf(net, shop, store), spare: accountOf(store, 'spare').address, say: console.log });
};

await runCommand(import.meta.dirname, {
  start: ['', async ({ gateway }, store) => {
    const { address } = accountOf(store, 'shop');
    await fund(gateway, address);
    console.log(address);
  }],
  add: ['<customer> <mandate> <amount>', async (net, store, customer, mandateId, amount) => {
    const order = await collectorOf(net, store).add(customer as string, mandateId as string, amount as string);
    console.log(`${order.customer}: ${order.amount} every ${order.periodBlocks} blocks until block ${order.expiresAt}`);
  }],
  collect: ['', async (net, store) => {
    if (await collectorOf(net, store).collectDue()) console.log('nothing more to collect now');
    else process.exitCode = 1;
  }],
  watch: ['<period>', async (net, store, period) => collectorOf(net, store).watch(whole(period as string, 'The period'))],
  list: ['', async (net, store) => (await collectorOf(net, store).list()).forEach((line) => console.log(line))],
}, () => 'shop.db');
