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

Run everything below in one terminal, in this folder. Paste each block as a whole, and take as long as you like between two blocks.

Node 22 still calls two of its parts experimental, SQLite and running TypeScript. The second line keeps it from saying so each time.

```bash
npm install --silent --no-audit --no-fund
export NODE_OPTIONS=--disable-warning=ExperimentalWarning
```

<!-- prints nothing -->

The shop and three customers each make a key, and the faucet pays each of them 1000000. `start` prints the address, which goes into a variable here.

```bash
SHOP=$(node merchant.ts start)
ADA=$(node customer.ts start ada)
BOB=$(node customer.ts start bob)
CY=$(node customer.ts start cy)
```

<!-- prints nothing -->

## Sign a mandate

Time on the chain is counted in blocks, about one a second, so a month is about 2592000.

Ada allows the shop to collect up to 40000 in a month, for twelve months. `sign` prints the id of the mandate. The shop takes it on for 20000 a month. It reads the terms from the chain and not from the customer.

```bash
ADA_MANDATE=$(node customer.ts sign ada gym "$SHOP" 40000 2592000 31104000)
node merchant.ts add ada "$ADA_MANDATE" 20000
```

```text
ada: 20000 every 2592000 blocks until block <block>
```

## Collect

The first period begins with the mandate, so there is something to collect at once.

```bash
node merchant.ts collect
```

```text
ada: period 1 collected, 20000 in block <block>
nothing more to collect now
```

A real shop has a timer run `collect`, for example each minute, or leaves `watch` running. What is paid is not collected again, however often it runs.

```bash
node merchant.ts collect
node merchant.ts list
```

```text
nothing more to collect now
ada: paid 20000, owes 0, mandate active until block <block>
  period 1: paid in block <block> by <transaction>
```

## A customer without funds

Bob signs too, and then spends nearly all that he has.

```bash
BOB_MANDATE=$(node customer.ts sign bob gym "$SHOP" 20000 2592000 31104000)
node merchant.ts add bob "$BOB_MANDATE" 20000
node customer.ts pay bob rent "$ADA" 990000
node merchant.ts collect
node merchant.ts list
```

```text
bob: 20000 every 2592000 blocks until block <block>
paid 990000 in block <block>
bob: period 1 not collected, the account holds 8000
nothing more to collect now
...
bob: paid 0, owes 20000, mandate active until block <block>
  period 1: owed
  last try: the account holds 8000
```

The shop looks at the account first, so a try without funds costs no fee. Bob gets money again, and the next `collect` takes what he owes.

```bash
node customer.ts pay ada loan "$BOB" 500000
node merchant.ts collect
```

```text
paid 500000 in block <block>
bob: period 1 collected, 20000 in block <block>
nothing more to collect now
```

What was missed can be collected in a later period too, when the mandate has room for it. Ada's has, with 40000 for an instalment of 20000. Bob's has not: an instalment of his that is missed for a whole period stays owed.

## Period after period, and killed in the middle

`watch` follows the chain and collects from every customer when a period begins. Who could not pay is tried ten times in a period. `watch cy 3` ends once period 3 of Cy's mandate was tried.

Cy's periods are 30 blocks, so that you see three of them, and the mandate ends after 90 blocks. The program is killed after 20 seconds, as by a power cut, and started again.

```bash
CY_MANDATE=$(node customer.ts sign cy gym "$SHOP" 20000 30 90)
node merchant.ts add cy "$CY_MANDATE" 20000
node merchant.ts watch cy 3 &
sleep 20
kill -9 $! || true
wait $! 2>/dev/null || true
node merchant.ts watch cy 3
node merchant.ts list
```

```text
cy: 20000 every 30 blocks until block <block>
...
cy: paid 60000, owes 0, mandate active until block <block>
  period 1: paid in block <block> by <transaction>
  period 2: paid in block <block> by <transaction>
  period 3: paid in block <block> by <transaction>
```

## A mandate that ends

Bob cancels. He needs neither the shop nor a fee for that. Cy's mandate comes to the end of its 90 blocks, and `watch` ends with it.

```bash
node customer.ts cancel bob gym
node merchant.ts watch cy 4
node merchant.ts collect
node merchant.ts list
```

```text
cancelled in block <block>
nothing more to collect now
...
bob: paid 20000, owes 0, mandate cancelled at block <block>
  period 1: paid in block <block> by <transaction>
cy: paid 60000, owes 0, mandate expired at block <block>
...
```

An instalment that is still owed when the mandate has ended stays on the list. The chain no longer lets the shop collect it, so the shop has to ask for it in another way. The app has no command to note what a customer pays by hand.

A customer who signs a new mandate after that is added again under the same name.

## How it does not collect twice

- **One name for each instalment.** The collection for a period always goes to [`SafeSender`](../../README.md#pay-through-it-and-never-twice) under the same name, made of the mandate, the period and the number of the try. A name is paid once, however often it is sent.
- **In doubt is not failed.** When no answer comes, the outcome is `unknown` and the collection may still go through. The shop then sends nothing else, and asks for that one first the next time. It does so also when the customer has cancelled since, because the block that ended the mandate may hold the collection as well.
- **One file for all records.** What the sender signed and what the shop noted are in `data/shop.db`, so one is not lost without the other. A second program that opens the file is refused.
- **The chain has the last word.** Before each collection the shop compares the mandate's collections with its records. When the chain has one that the records do not know, as after an old copy of the file was put back, it collects nothing more from that customer and says so.

Keep `data/shop.db` safe and do not put back an old copy. It also holds the shop's key, without which nobody can collect or use what was collected. When the file is gone or empty the app says so, and makes a new shop only when you run `start`.

When the sender's part of the file is damaged, each command that sends says so and sends nothing. `list` still shows what the shop had noted, which may lack the last collection. A customer whose file is damaged cannot cancel with this app either. What was sent is then not known, and the way on is that of ["When the store is lost"](../../README.md#when-the-store-is-lost) in the SDK's README. This app has no command for it.

It rests on the three things that the [SDK's README](../../README.md#pay-through-it-and-never-twice) names at the end of that section. The first is that the gateway is one honest node, and always the same one.

## When a collection is stuck

A customer can spend the money, or cancel, in the second between the shop's look and the block. The node may then hold the collection for minutes, and every other collection of the shop waits behind it, since the chain takes the transactions of one account in their order.

The shop gives such a collection up. It cannot call it back, so it signs a payment of 1 to a second account of its own for the same place in the order, and the chain takes only one of the two. That takes five to seven minutes, and over ten with an older node. The outcome is then `replaced`, nothing was collected, and the next try gets a new name.

## Take it out

The app needs the folder `shared/` beside it and the SDK above both. [`take-out.sh`](../README.md#take-an-example-out) copies it into a folder of your own.

## Test it

`npm test` starts a devnet, runs the commands of this README in their order, and compares what they print with what stands here. After each part it reads from the chain what was really collected. It needs a checkout of cerebral-node, whose repository is not public, or its built programs. The SDK's README tells [how to name them](../../README.md#test-an-app-against-a-devnet).

<!-- not run: it starts the test that runs this README -->

```sh
CEREBRAL_NODE_CHECKOUT=<cerebral-node checkout> npm test
```

`collector.test.ts` needs no network. It kills the shop's program at each request and each write in turn, and runs with the SDK's own `npm test`.
