# A savings pot

**One person holds the money.** This chain has no shared account and no contract that could hold a pot, so the members pay into the account of an organiser, who pays it out. The organiser can keep the money or spend it, and nothing on the chain stops that. The members have to trust the organiser with whatever is in the pot.

What each member can do alone, without asking the organiser, is look. Every payment is on the chain, so the app shows who has paid, who is late, who was paid out, and whether the organiser's account still holds what it must.

A group saves in rounds, such as one a month. In each round every member pays the same amount, and one member, in turn, gets it all. In many countries the law regulates such pots when real people save in them.

This is an example for a **test network**. Its keys are made on your machine and kept in `data/`, in files that only you can read. In a real app each person has their own phone, whose enclave holds the key and signs.

| File | What it is |
| --- | --- |
| [`pot.ts`](./pot.ts) | Reads the pot from the chain, pays in and pays out. Read this one first |
| [`app.ts`](./app.ts) | The command line of all the people. The first word after the command says who runs it |
| [`../shared/`](../shared/) | The file with a person's records, the test keys, and the runner of this README |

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

Sam is the organiser. Ada, Bob and Cy are the members. Each makes a key, and the faucet pays each of them 1000000. `start` prints the address, which goes into a variable here.

```bash
SAM=$(node app.ts start sam)
ADA=$(node app.ts start ada)
BOB=$(node app.ts start bob)
CY=$(node app.ts start cy)
```

<!-- prints nothing -->

## Agree on the terms

Sam writes the terms into a file: 50000 from each member in each round, a round of 2592000 blocks, and the order in which the members are paid out. A block takes about a second, so a round is a month.

```bash
TERMS=$(mktemp)
node app.ts open sam 50000 2592000 "ada=$ADA bob=$BOB cy=$CY" "$TERMS"
```

```text
the pot is the account <address>
50000 from each member in each round, 3 rounds of 2592000 blocks from block <block>
round 1 is for ada, <address>
round 2 is for bob, <address>
round 3 is for cy, <address>
```

Sam gives the file to the members. `join` checks that a member is in it with their own address, prints what it says, and keeps a copy, which Sam cannot change later.

```bash
node app.ts join ada "$TERMS"
node app.ts join bob "$TERMS"
node app.ts join cy "$TERMS"
rm "$TERMS"
```

```text
the pot is the account <address>
50000 from each member in each round, 3 rounds of 2592000 blocks from block <block>
round 1 is for ada, <address>
round 2 is for bob, <address>
round 3 is for cy, <address>
...
```

**The members then compare these lines with one another, and not through Sam.** Sam could give each of them another file, with that member first in turn. Each would then see a pot that is in order, until it is somebody else who gets the money. `node app.ts terms ada` prints the lines again.

## Pay in and pay out

Ada and Bob pay. `show` reads the pot from the chain. Here Ada looks, and Sam has no part in it.

```bash
node app.ts contribute ada
node app.ts contribute bob
node app.ts show ada
node app.ts pay-out sam
```

```text
ada paid 50000 for round 1 in block <block>
bob paid 50000 for round 1 in block <block>
round 1, for ada: not paid out
  ada: paid in block <block>
  bob: paid in block <block>
  cy: not paid
the organiser's account holds 1100000 and must hold 100000: enough
round 1 is not paid out: it waits for cy
```

A member's payments of the exact amount count, each for one round. Whoever pays with another app has to pay exactly 50000 for each round: one payment of 100000 is for no round. `show` then lists it as `for no round`, and counts it to what the account must hold until Sam gives it back, by a payment or a refund. If Sam gives back a contribution that already counts for a round, the round stays paid and `show` still counts that money to what the account must hold. The payout of that round then comes out of Sam's own money. A protected payment counts for nothing here, since it can still go back.

## What nobody can stop

Cy pays as well. Then Sam sends most of the money to another account. The chain takes that payment as it takes any other.

```bash
node app.ts contribute cy
OTHER=$(node app.ts start other)
node app.ts pay sam trip "$OTHER" 1100000
node app.ts show cy
node app.ts pay-out sam
```

```text
cy paid 50000 for round 1 in block <block>
paid 1100000 in block <block>
round 1, for ada: not paid out
  ada: paid in block <block>
  bob: paid in block <block>
  cy: paid in block <block>
other money: 1100000 out, to <address>, in block <block>
the organiser's account holds 49000 and must hold 150000: SHORT BY 101000
round 1 is not paid out: that takes 151000 with the fee, and the organiser's account holds 49000
```

Cy sees it at once and has no way to get the money back. Here it comes back because Sam wants it to, and Ada is paid out. To run a command again does no harm: a round is paid once and paid out once.

```bash
node app.ts pay other back "$SAM" 1000000
node app.ts pay-out sam
node app.ts pay-out sam
node app.ts contribute ada
```

```text
paid 1000000 in block <block>
round 1: 150000 paid out to ada in block <block>
round 2 is not paid out: it waits for ada, bob, cy
ada has nothing to pay before block <block>
```

## A late member

To see more than one round, Kim opens a small pot for Dan and Eve, with rounds of 40 blocks. In round 1 Eve does not pay in time. Both can see it, and Dan has to wait for the payout. What the group does about it is for the group to agree on: the app only shows it.

```bash
KIM=$(node app.ts start kim)
DAN=$(node app.ts start dan)
EVE=$(node app.ts start eve)
TERMS=$(mktemp)
node app.ts open kim 50000 40 "dan=$DAN eve=$EVE" "$TERMS"
node app.ts join dan "$TERMS"
node app.ts join eve "$TERMS"
rm "$TERMS"
node app.ts contribute dan
node app.ts wait dan 2
node app.ts show dan
node app.ts pay-out kim
```

```text
...
dan paid 50000 for round 1 in block <block>
round 2 has begun
round 1, for dan: not paid out
  dan: paid in block <block>
  eve: not paid, LATE
round 2, for eve: not paid out
  dan: not paid
  eve: not paid
the organiser's account holds 1050000 and must hold 50000: enough
round 1 is not paid out: it waits for eve
```

Eve pays after all. The payment is for the oldest round that Eve has not paid.

```bash
node app.ts contribute eve
node app.ts pay-out kim
node app.ts contribute dan
node app.ts contribute eve
node app.ts pay-out kim
node app.ts show eve
```

```text
eve paid 50000 for round 1 in block <block>
round 1: 100000 paid out to dan in block <block>
dan paid 50000 for round 2 in block <block>
eve paid 50000 for round 2 in block <block>
round 2: 100000 paid out to eve in block <block>
round 1, for dan: paid out in block <block>
  dan: paid in block <block>
  eve: paid in block <block>, LATE
round 2, for eve: paid out in block <block>
...
the organiser's account holds 998000 and must hold 0: enough
```

## Who has to trust whom

| Question | Answer |
| --- | --- |
| Who holds the money? | The organiser, from each payment until the payout |
| What can go wrong with that? | The organiser keeps it, spends it, signs a mandate to somebody else, or loses `data/<name>.db`, which holds the key. Without the key nobody can move the money, and the members lose what is in the pot |
| Who makes the members pay? | Nobody. Who was paid out in round 1 can stop paying, and the later ones lose by it |
| What can a member check alone? | Who has paid and when, who was paid out, what else left the account by any kind of payment, who may still collect from it by a mandate, and whether it holds enough now |
| What does a WARNING say? | That the organiser signed a mandate, before the pot was opened or since. Its holder can empty the account up to the amount shown, without the organiser |
| What do the members have to compare? | The lines that `join` prints. The chain knows nothing of the terms, so nobody can see there that another member has other ones |
| What can no member see? | What the organiser is going to do, who stands behind an address, and what the organiser has promised outside the chain |
| Whom does the check itself trust? | The gateway, which could give a false answer. A member who does not want to trust the organiser's gateway sets `CEREBRAL_GATEWAY` to another |
| Who else can see it? | Everybody. The addresses, the amounts and the times are public for good. The names are in the terms alone |

A group in which nobody should hold the money can do without a pot: each member pays the one whose turn it is directly.

The organiser's own money is in the same account, and the fee of each payout comes out of it. A separate account for the pot makes `show` easier to read.

## How nobody pays twice

- **One name for each payment.** A contribution always goes to [`SafeSender`](../../README.md#pay-through-it-and-never-twice) under the name of its round, and so does a payout. A name is paid once, however often it is sent.
- **The chain is asked first.** Before anything is sent, the app reads what was paid already. So a person who has the key and not the record of what they sent does not pay a round again that a block holds. A payment that is still on its way does not show there. The organiser's file matters most, since without that record a payout on its way could be sent a second time. Key and record are in one file, `data/<name>.db`, and the app makes a new key only at `start`: who loses the file loses the account, and all that is in it. Who still has the key and not the record follows ["When the store is lost"](../../README.md#when-the-store-is-lost) in the SDK's README before paying anything. This app has no command for it.
- **In doubt is not failed.** When a payment is in no block after five minutes, the app says that it may still be made and to run the same command again.
- **A second payment is seen.** A member's payments are counted in their order, so one that was made twice pays the next round. In the last round there is no next one: it is shown as `for no round`, and Sam has to give it back.

It rests on the three things that the [SDK's README](../../README.md#pay-through-it-and-never-twice) names at the end of that section. The first is that the gateway is one honest node, and always the same one.

## Take it out

The app needs the folder `shared/` beside it and the SDK above both. [`take-out.sh`](../README.md#take-an-example-out) copies it into a folder of your own.

## Test it

`npm test` starts a devnet, runs the commands of this README in their order, and compares what they print with what stands here. After each part it reads from the chain what was really paid. It needs a checkout of cerebral-node, whose repository is not public, or its built programs. The SDK's README tells [how to name them](../../README.md#test-an-app-against-a-devnet).

<!-- not run: it starts the test that runs this README -->

```sh
CEREBRAL_NODE_CHECKOUT=<cerebral-node checkout> npm test
```

`pot.test.ts` needs no network and runs with the SDK's own `npm test`.
