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

Run everything below in one terminal, in this folder. Node 22 still calls two of its parts experimental, SQLite and running TypeScript, and the second line keeps it from saying so each time.

```bash
npm install --no-audit --no-fund
export NODE_OPTIONS=--disable-warning=ExperimentalWarning
```

Sam is the organiser. Ada, Bob and Cy are the members. Each makes a key, and the faucet pays each of them 1000000. `start` prints the address.

```bash
SAM=$(node app.ts start sam)
ADA=$(node app.ts start ada)
BOB=$(node app.ts start bob)
CY=$(node app.ts start cy)
```

## Agree on the terms

Sam writes the terms into a file: 50000 from each member in each round, a round of 90 blocks, and the order in which the members are paid out. A block takes about a second, and a month is about 2592000 blocks.

Sam gives the file to the members. Each checks it and keeps a copy, which Sam cannot change later.

```bash
TERMS=$(mktemp)
node app.ts open sam 50000 90 "ada=$ADA bob=$BOB cy=$CY" "$TERMS"
node app.ts join ada "$TERMS"
node app.ts join bob "$TERMS"
node app.ts join cy "$TERMS"
rm "$TERMS"
```

```text
3 rounds of 90 blocks, 50000 from each of 3 members
ada pays 50000 in each of 3 rounds, and is paid in round 1
bob pays 50000 in each of 3 rounds, and is paid in round 2
cy pays 50000 in each of 3 rounds, and is paid in round 3
```

## Round 1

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

Once Cy has paid, Sam pays the pot out. To run a command again does no harm: a round is paid once and paid out once.

```bash
node app.ts contribute cy
node app.ts pay-out sam
node app.ts pay-out sam
node app.ts contribute ada
```

```text
cy paid 50000 for round 1 in block <block>
round 1: 150000 paid out to ada in block <block>
round 2 is not paid out: it waits for ada, bob, cy
ada has nothing to pay before block <block>
```

## A late member

In round 2 Cy does not pay in time. Everybody can see it, and Bob has to wait for his turn. What the group does about it is for the group to agree on: the app only shows it.

```bash
node app.ts wait ada 2
node app.ts contribute ada
node app.ts contribute bob
node app.ts wait ada 3
node app.ts show bob
node app.ts pay-out sam
```

```text
round 2, for bob: not paid out
  ada: paid in block <block>
  bob: paid in block <block>
  cy: not paid, LATE
round 2 is not paid out: it waits for cy
```

Cy pays after all. The payment is for the oldest round that Cy has not paid.

```bash
node app.ts contribute cy
node app.ts pay-out sam
node app.ts show bob
```

```text
cy paid 50000 for round 2 in block <block>
round 2: 150000 paid out to bob in block <block>
round 2, for bob: paid out in block <block>
  cy: paid in block <block>, LATE
```

## What nobody can stop

Everybody has paid for round 3. Then Sam sends most of the money to another account. The chain takes that payment as it takes any other.

```bash
node app.ts contribute ada
node app.ts contribute bob
node app.ts contribute cy
OTHER=$(node app.ts start other)
node app.ts pay sam trip "$OTHER" 1100000
node app.ts show cy
```

```text
round 3, for cy: not paid out
other money: 1100000 out, to <address>, in block <block>
the organiser's account holds 47000 and must hold 150000: SHORT BY 103000
```

Cy sees it at once and has no way to get the money back. Here it comes back because Sam wants it to.

```bash
node app.ts pay-out sam
node app.ts pay other back "$SAM" 1000000
node app.ts pay-out sam
node app.ts show cy
```

```text
round 3 is not paid out: that takes 151000 with the fee, and the organiser's account holds 47000
round 3: 150000 paid out to cy in block <block>
round 3, for cy: paid out in block <block>
the organiser's account holds 896000 and must hold 0: enough
```

## Who has to trust whom

| Question | Answer |
| --- | --- |
| Who holds the money? | The organiser, from each payment until the payout |
| What can go wrong with that? | The organiser keeps it, spends it or loses the key. The members then lose what is in the pot |
| Who makes the members pay? | Nobody. Who was paid out in round 1 can stop paying, and the later ones lose by it |
| What can a member check alone? | Who has paid and when, who was paid out, what else left the account, and whether it holds enough now |
| What can no member see? | What the organiser is going to do, and who stands behind an address |
| Whom does the check itself trust? | The gateway, which could give a false answer. A member who does not want to trust the organiser's gateway sets `CEREBRAL_GATEWAY` to another |
| Who else can see it? | Everybody. The addresses, the amounts and the times are public for good. The names are in the terms alone |

A group in which nobody should hold the money can do without a pot: each member pays the one whose turn it is directly.

The organiser's own money is in the same account, and the fee of each payout comes out of it. A separate account for the pot makes `show` easier to read.

## How nobody pays twice

- **One name for each payment.** A contribution always goes to [`SafeSender`](../../README.md#pay-through-it-and-never-twice) under the name of its round, and so does a payout. A name is paid once, however often it is sent.
- **The chain is asked first.** Before anything is sent, the app reads what was paid already. So a person who lost their records, but not their key, does not pay a round again that a block holds. A payment that is still on its way does not show there. The organiser's file matters most, since without it a payout on its way could be sent a second time.
- **In doubt is not failed.** When a payment is in no block after five minutes, the app says that it may still be made and to run the same command again.
- **A second payment is not lost.** A member's payments are counted in their order, so one that was made twice pays the next round.

It rests on the three things that the [SDK's README](../../README.md#pay-through-it-and-never-twice) names at the end of that section. The first is that the gateway is one honest node, and always the same one.

## Test it

`npm test` starts a devnet, runs the commands of this README in their order, and compares what they print with what stands here. After each part it reads from the chain what was really paid. It needs a checkout of cerebral-node, whose repository is not public, or its built programs. The SDK's README tells [how to name them](../../README.md#test-an-app-against-a-devnet).

```sh
CEREBRAL_NODE_CHECKOUT=<cerebral-node checkout> npm test
```

`pot.test.ts` needs no network and runs with the SDK's own `npm test`.
