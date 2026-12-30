# Debit orders

A shop that collects a fixed amount from each of its customers in every period, such as a gym with a monthly fee. A customer signs a **mandate** once. It says who may collect, how much in a period, how long a period is and when it all ends. After that the shop collects without the customer, and the chain refuses whatever the mandate does not allow.

This is an example for a **test network**. Its keys are made on your machine and kept in `data/`, in files that only you can read. In a real app the enclave of the customer's phone holds the customer's key and signs, and the shop's key is not in a file beside the program.

| File | What it is |
| --- | --- |
| [`collector.ts`](./collector.ts) | What is owed, and how it is collected once and not twice. Read this one first |
| [`merchant.ts`](./merchant.ts) | The shop's command line |
| [`customer.ts`](./customer.ts) | The customer's command line, in place of an app on a phone |
| [`../shared/`](../shared/) | The file with the records, the test keys, and the runner of this README |

## What you need

- Node 22.18 or later (of version 23, 23.6 or later), and `bash`.
- The SDK, built: run `npm ci && npm run build` once in the root of this repository.
- A test network with a faucet. Put the address of its gateway into `CEREBRAL_GATEWAY`. When that is not set, the app asks `http://127.0.0.1:18090`, where the devnet of cerebral-node listens. The test of this README starts a devnet of its own.

A devnet that is started again is a new network. Delete `data/` then.

## Set up

Run everything below in one terminal, in this folder. Node 22 still calls two of its parts experimental, SQLite and running TypeScript, and the second line keeps it from saying so each time.

```bash
npm install --no-audit --no-fund
export NODE_OPTIONS=--disable-warning=ExperimentalWarning
```

The shop and two customers each make a key, and the faucet pays each of them 1000000. `start` prints the address.

```bash
SHOP=$(node merchant.ts start)
ADA=$(node customer.ts start ada)
BOB=$(node customer.ts start bob)
```

## Sign the mandates

Time on the chain is counted in blocks, about one a second. Here a period is 60 blocks, so that you see several. A month is about 2592000.

Ada allows the shop to collect up to 40000 in a period, and her mandate ends after 180 blocks. Bob allows 20000, for 600 blocks. `sign` prints the id of the mandate.

```bash
ADA_MANDATE=$(node customer.ts sign ada gym "$SHOP" 40000 60 180)
BOB_MANDATE=$(node customer.ts sign bob gym "$SHOP" 20000 60 600)
```

The shop takes them on for 20000 a period each. It reads the terms from the chain and not from the customer.

```bash
node merchant.ts add ada "$ADA_MANDATE" 20000
node merchant.ts add bob "$BOB_MANDATE" 20000
```

```text
ada: 20000 every 60 blocks until block <block>
bob: 20000 every 60 blocks until block <block>
```

## Collect

The first period begins with the mandate, so there is something to collect at once.

```bash
node merchant.ts collect
```

```text
ada: period 1 collected, 20000 in block <block>
bob: period 1 collected, 20000 in block <block>
nothing more to collect now
```

Run `collect` as often as you like, for example each minute by a timer. What is paid is not collected again.

```bash
node merchant.ts collect
node merchant.ts list
```

```text
nothing more to collect now
ada: paid 20000, owes 0, mandate active until block <block>
  period 1: paid in block <block> by <transaction>
bob: paid 20000, owes 0, mandate active until block <block>
  period 1: paid in block <block> by <transaction>
```

## A customer without funds

Ada spends nearly all she has. `watch 2` then follows the chain, collects when a period begins, and ends once period 2 of every mandate has been tried.

```bash
node customer.ts pay ada rent "$BOB" 970000
node merchant.ts watch 2
node merchant.ts list
```

```text
ada: period 2 not collected, the account holds 8000
ada: paid 20000, owes 20000, mandate active until block <block>
  period 2: owed
  last try: the account holds 8000
```

The shop looks at the account first, so a try without funds costs no fee. Ada gets money again, and the next `collect` takes what she owes. `watch` tries ten times in a period by itself.

```bash
node customer.ts pay bob loan "$ADA" 500000
node merchant.ts collect
```

```text
ada: period 2 collected, 20000 in block <block>
```

What was missed can be collected in a later period too, when the mandate has room for it. Ada's has, with 40000 for an instalment of 20000. Bob's has not: an instalment of his that is missed for a whole period stays owed.

## Stop it in the middle

Kill the program at any moment, as a power cut would, and start it again. Here that is after 20 seconds.

```bash
node merchant.ts watch 3 &
sleep 20
kill -9 $!
wait $! || true
node merchant.ts watch 3
node merchant.ts list
```

```text
ada: paid 60000, owes 0, mandate active until block <block>
  period 3: paid in block <block> by <transaction>
bob: paid 60000, owes 0, mandate active until block <block>
  period 3: paid in block <block> by <transaction>
```

## A mandate that ends

Bob cancels. He needs neither the shop nor a fee for that. Ada's mandate comes to the end of its 180 blocks.

```bash
node customer.ts cancel bob gym
node merchant.ts watch 4
node merchant.ts list
```

```text
cancelled in block <block>
bob: period 4 not collected, the mandate is cancelled
ada: paid 60000, owes 0, mandate expired at block <block>
bob: paid 60000, owes 0, mandate cancelled at block <block>
```

An instalment that is still owed when the mandate has ended stays on the list. The chain no longer lets the shop collect it, so the shop has to ask for it in another way.

## How it does not collect twice

- **One name for each instalment.** The collection for a period always goes to [`SafeSender`](../../README.md#pay-through-it-and-never-twice) under the same name, made of the mandate, the period and the number of the try. A name is paid once, however often it is sent.
- **In doubt is not failed.** When no answer comes, the outcome is `unknown` and the collection may still go through. The shop then sends nothing else, and asks for that one first the next time.
- **One file for all records.** What the sender signed and what the shop noted are in `data/shop.db`, so one is not lost without the other. A second program that opens the file is refused.
- **The chain has the last word.** Before each collection the shop compares the mandate's collections with its records. When the chain has one that the records do not know, as after an old copy of the file was put back, it collects nothing more from that customer and says so.

Keep `data/shop.db` safe and do not put back an old copy.

It rests on the three things that the [SDK's README](../../README.md#pay-through-it-and-never-twice) names at the end of that section. The first is that the gateway is one honest node, and always the same one.

## When a collection is stuck

A customer can spend the money, or cancel, in the second between the shop's look and the block. The node may then hold the collection for minutes, and every other collection of the shop waits behind it, since the chain takes the transactions of one account in their order.

The shop gives such a collection up. It cannot call it back, so it signs a payment of 1 to a second account of its own for the same place in the order, and the chain takes only one of the two. On a devnet that took five to ten minutes. The outcome is then `replaced`, nothing was collected, and the next try gets a new name.

## Test it

`npm test` starts a devnet, runs the commands of this README in their order, and compares what they print with what stands here. After each part it reads from the chain what was really collected. It needs a checkout of cerebral-node, whose repository is not public, or its built programs. The SDK's README tells [how to name them](../../README.md#test-an-app-against-a-devnet).

```sh
CEREBRAL_NODE_CHECKOUT=<cerebral-node checkout> npm test
```

`collector.test.ts` needs no network. It kills the shop's program at each request and each write in turn, and runs with the SDK's own `npm test`.
