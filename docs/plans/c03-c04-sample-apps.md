# Queue rows C03 and C04: two sample apps

This is the design record of two examples for outside developers: `examples/debit-orders/`, a shop that collects debit orders (row C03), and a savings pot for a group (row C04). Each row's acceptance check: "A test runs the steps of its README against the devnet through the harness."

Later work builds on them. Row C05 makes a CI template that runs these tests, and in row X12 an agent builds an app from public documentation alone.

## What both have in common

| Choice | Reason |
|---|---|
| A command line, and no web page | The idea is in the order of a few calls. A page adds a server, a build and a browser to the test, and shows no more of the SDK |
| Node runs the TypeScript as it is | No build step stands between the README and the code. It needs Node 22.18 |
| `examples/shared/` for what both need | The store, the test keys and the runner of the README are the same in both. A copy in each would be read twice and mended once. The price is that a folder copied out of the repository needs `shared/` too |
| `file:../..` and no lock file | The example always runs with the SDK beside it. Its lock file would repeat the SDK's dependencies and go stale |

### The records

An app that pays has two sets of records: what `SafeSender` signed, and the app's own. When one is lost or old and the other is not, a payment can be made twice.

| Option | Against |
|---|---|
| JSON files, each written to a new name and renamed | Two files can part. A lock against a second program needs a lock file, which a killed program leaves behind |
| A package for a database | A dependency for a sample |
| SQLite in one file, by Node's own `node:sqlite` | Node 22 calls it experimental and says so at each start |

The third is chosen. One file holds both sets and the test keys, with mode 0600. SQLite's exclusive lock keeps a second program out, and the system drops it when a program is killed. The README's first step turns the warning off.

### The test of the README

`examples/shared/readme-steps.ts` reads the `bash` blocks of a README and runs them in one shell, with `set -euo pipefail`. A `text` block after them says what is printed, and each of its lines must come in that order. So neither the commands nor the output can drift. A block in another language is not run: `sh` marks the command that starts the test itself.

The test names each heading, and fails when a command of the README was not run. Between the headings it reads the chain through a client of its own.

`npm run test:examples -- <cerebral-node checkout>` runs them all. No CI job of this repository does, since it has no node. What needs no network is in `*.test.ts`, which the root's `npm test` runs with a chain in memory (`examples/shared/fake-chain.ts`).

### Keys

Test keys are made at run time and kept in the app's file. The README and the code say that they are for a test network, and that in a real app the enclave signs.

## C03: debit orders

### What is owed

A mandate has a period in blocks and begins with the block that holds it. An instalment is owed for each period that has begun before the mandate's end. The ledger counts a collection to the period of its block, and does not know which instalment it is for. So the shop's records do.

The instalment of the present period is collected first, since the room under its cap ends with it. Then come the missed ones, the oldest first, as far as the cap has room. A shop that wants to collect a missed instalment later needs a cap of more than one instalment, and the README says so.

### Not twice

| What could collect twice | What stops it |
|---|---|
| The program runs again, or is killed in the middle | The instalment has one name for `SafeSender`, made of the mandate, the period and the number of the try. What an earlier run left is asked for before anything is sent |
| An answer is lost and the outcome is `unknown` | It is noted as in doubt, nothing else is sent, and the next run resumes it |
| The outcome is `cannotCommit` | Nothing was collected. The next run sends the same name, which `SafeSender` signs anew after it has proved that |
| Two programs run at once | The file is locked |
| An old copy of the file is put back | The chain's collections are compared with the records before each collection. One that is unknown stops that customer |
| A collection was given up and is tried again | The number of the try rises only after the outcome `replaced`, by which the first can never commit |

### Lack of funds

**A node takes a collection although the payer is short.** Only the making of a block looks at the payer's balance, and then drops the collection. The gateway answers `accepted`, no reason ever comes, and the outcome stays `unknown`. Every later transaction of the shop waits behind it.

So the shop reads the mandate and the payer's balance before it sends. That costs a few reads and no fee, and leaves the second between the look and the block. When that is hit, the shop calls `replace` with a payment of 1 to a second account of its own.

That takes minutes. In one run on a devnet the replacement was in a block five minutes after the collection was sent, and in another ten minutes. The node behind the gateway refuses it as `duplicate_slot` for the first five, while it holds the collection. In the longer run the node then took the replacement, and still no block had it for another five minutes. Why was not looked into.

The first of the two runs was the app's own code, by hand: the first look at the payer's balance was given a wrong answer. The shop gave up the collection, went on to the next customer, and collected the instalment once when the money was there. The test in the repository does the same against the chain in memory, since a run takes too long for a test.

### What the tests cover

| Test | What it holds |
|---|---|
| `readme.live.ts` | The README's commands and output against a devnet, the collections of each mandate on the chain after each part, no period above its cap, and at the end the shop's nonce and balance, which leave room for no other transaction |
| `collector.test.ts` | Each rule above against the chain in memory. One test kills the program at each request and each write, before and after it, starts it again and counts the collections |
| `shared/*.test.ts` | The store's lock and mode, and the runner of the README |

### Faults planted

24 faults were planted one at a time, and a test failed for each.

| Fault | Tests | The first of them |
|---|---|---|
| A restart looks at nothing that an earlier run left | 2 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| Each run gives an instalment a new name | 4 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| A new name after an outcome that is unknown | 1 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| unknown is taken as failed, and the round goes on | 2 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| unknown is taken as paid | 5 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| replaced is taken as paid | 2 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| After a collection is given up the same name is used | 1 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| The cap of the period is not looked at | 1 | no collection goes past what the mandate allows in a period |
| The cap counts what other periods collected | 3 | an instalment is collected once in each period, however often it is asked for |
| The payer's money is not looked at | 2 | a customer without funds is told, costs nothing, holds nobody up and is tried again |
| A mandate that has ended is collected from | 1 | nothing is collected after a cancel or the end of the term, and what was owed stays on the list |
| Collections that the records do not know are passed over | 1 | a collection that the records do not know stops everything for that customer |
| A paid instalment is not noted | 8 | an instalment is collected once in each period, however often it is asked for |
| What is noted is not written | 7 | an instalment is collected once in each period, however often it is asked for |
| A period begins one block late | 3 | a period begins at its first block and ends with the mandate |
| Periods go on after the mandate has ended | 2 | a period begins at its first block and ends with the mandate |
| A stuck collection is never given up | 2 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| A customer without funds ends the round for all | 2 | a customer without funds is told, costs nothing, holds nobody up and is tried again |
| A mandate for somebody else is taken on | 1 | a mandate is taken on only as the chain has it |
| An amount above the cap is taken on | 1 | a mandate is taken on only as the chain has it |
| A customer in doubt is asked to pay in another way | 1 | while it is in doubt nobody is asked to pay in another way, also after the mandate has ended |
| watch ends before the last period was tried | 1 | watch collects as periods begin, and ends when the last period has been tried |
| Two programs may open the records | 1 | a store keeps what it was given, for its owner alone and for one program at a time |
| Others can read the file with the keys | 1 | a store keeps what it was given, for its owner alone and for one program at a time |

## Findings about the SDK

Nothing in `src/` was changed. The smallest fix is named for each.

| Finding | What it did here | Smallest fix |
|---|---|---|
| The README does not say that a collection from a payer without funds is accepted and then stays `unknown` with no reason | A shop that sends first and waits for a refusal holds up every customer | A row in the README's section on `SafeSender`: read the payer's balance before `buildMandateCollect`, and look at it when a collection stays `unknown`. Better, a node that refuses it at submission with `payer_insufficient_balance` |
| The README says that a node drops the first copy "after some minutes" and does not say that the replacement can then wait as long again | An operator would take the app for broken | Say that it can take ten minutes. Find out in the node why a replacement that it has accepted can wait five minutes for a block |
| `getMandate` gives no amount left in the period, which `listMandates` does | The app works the period out by itself, with the ledger's formula | Add the two fields of the list to the record of an active mandate |
| `resume` of a name that the store does not know throws, and the app tells it by `details.reason` | A `try` around the first question of each run | An example of it in the README |
| A payment that only waits for a slow block ends as `unknown` after a minute | Both apps loop over `resume` for a person at a terminal, `pay` in `shared/account.ts` | Say beside `waitMs` that a person who waits can be given some minutes |

## What is not tested

- A customer's phone and an enclave. Test keys sign.
- macOS, and Node 23 and later.
- A power cut. The tests kill the program, and the file is written with SQLite's `synchronous = EXTRA`.
- A shop with hundreds of customers. Each due instalment takes several reads, and a gateway takes ten requests a second.

## Risks

| Risk | Why it stands |
|---|---|
| A later Node changes `node:sqlite` | It is experimental in Node 22. One file of 60 lines uses it |
| The README's steps take longer than a period on a very slow machine | Periods are 60 blocks, and the chain slows down with the machine |

## Rollback

Reverting a row takes out its folder. Nothing in the published package knows of the examples.
