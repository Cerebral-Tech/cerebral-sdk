# Queue rows C03 and C04: two sample apps

This is the design record of two examples for outside developers: `examples/debit-orders/`, a shop that collects debit orders (row C03), and `examples/savings-pot/`, a savings pot for a group (row C04). Each row's acceptance check: "A test runs the steps of its README against the devnet through the harness."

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

## C04: a savings pot

### Who holds the money

The chain has accounts, payments and mandates. It has no shared account, no account that needs several signatures, and no contract. So nothing on it can hold a pot that no single person can empty.

| Option | Against |
|---|---|
| An organiser's account holds the pot | The members have to trust the organiser with it |
| Each member pays the one whose turn it is directly | Nobody holds the money, and there is no pot. The group still has to trust that those who were paid first go on paying |
| Each member signs a mandate for the organiser | Contributions come by themselves. The organiser holds the pot as before, and can also collect up to the cap without paying out |
| Protected payments, which the arbiter decides on in a dispute | They are held for one receiver, and the network's arbiter would have to judge the group's affairs |

The first is built, since the row asks for a pot. The README opens with who holds the money and what follows from it, has the organiser take it in one of its steps, and ends with a table of who has to trust whom. It names the second as the way without a pot.

### What a member can check alone

`readPot` takes the terms and a gateway, and nothing from the organiser. Each member keeps a copy of the terms, made when they joined.

| Question | How it is answered |
|---|---|
| Who has paid for which round? | A member's payments of the agreed amount are counted in the order of the chain: the first is for round 1, the second for round 2 |
| Who was paid out? | A payment of the whole sum from the organiser's account to the member whose turn it is |
| Is the money there? | What the account holds is compared with all that was paid in, less all that was paid out. Every other payment of the account is listed |

A reference in each payment that names its round was the first plan. The SDK refuses a reference that another process made, also when it is computed again from a salt that the group shares (see the findings). Counting needs no reference, and a payment made twice is then the next round's and not lost.

The history and the balance come from two requests. When a payment arrives between them they do not fit, so both are read again until the newest entry of the history stays the same.

### Not twice

A contribution and a payout each have one name for `SafeSender`, by the round. The chain is also read before each, so a person whose records are lost does not pay a round again that a block holds. A payment that no block holds yet cannot be seen in that way. For a contribution it then counts for the next round. For a payout it would be paid twice, so the organiser's file matters most.

A payout waits until everybody has paid for the round. What a group does about a member who never pays is for its agreement, and the app only shows it.

### What the tests cover

| Test | What it holds |
|---|---|
| `readme.live.ts` | The README's commands and output against a devnet. After each part, every payment of the organiser's account in its order, and the balances of all |
| `pot.test.ts` | Each rule above against the chain in memory. One test kills the program at each request and each write of a contribution and a payout, and starts it again |

The tests of `pot.test.ts` were first run against an empty stand-in for `pot.ts`, and each failed.

### Faults planted

20 faults were planted one at a time, and a test failed for each. In a first round the fault "What was paid out is not taken off" passed, and a check was added for it.

| Fault | Tests | The first of them |
|---|---|---|
| A member's payment is counted twice | 5 | each member pays once in each round, and one is paid out |
| The amount of a contribution is not looked at | 1 | a payment counts once, and one that was made twice is for the next round |
| Anybody's payment counts for the first who has not paid | 1 | a payment counts once, and one that was made twice is for the next round |
| A round is paid out although a member has not paid | 2 | each member pays once in each round, and one is paid out |
| A payout goes to the first member each time | 1 | each member pays once in each round, and one is paid out |
| Each run gives a contribution a new name | 1 | killed at any step and started again, each round is paid in once and out once |
| Each run gives a payout a new name | 1 | killed at any step and started again, each round is paid in once and out once |
| The outcome unknown is taken as failed and the payment is sent under a new name | 1 | an answer that is lost is no failure: run again, it is the same payment |
| The outcome unknown is taken as paid | 1 | an answer that is lost is no failure: run again, it is the same payment |
| Any payment of the organiser to the next member is the payout | 1 | money that the organiser takes is shown, and is no payout |
| Any payment of the organiser of the pot's size is the payout | 1 | money that the organiser takes is shown, and is no payout |
| A late member is not shown | 1 | shows who has paid, who has not, and who is late |
| A member is late one block early | 1 | shows who has paid, who has not, and who is late |
| Payments from before the pot count | 2 | what was paid before the pot was opened does not count |
| The missing money is not told | 1 | money that the organiser takes is shown, and is no payout |
| What was paid out is not taken off | 1 | each member pays once in each round, and one is paid out |
| A member pays for a round that has not begun | 3 | each member pays once in each round, and one is paid out |
| The organiser is not stopped when the money is short | 1 | money that the organiser takes is shown, and is no payout |
| Other money is not shown | 2 | a payment counts once, and one that was made twice is for the next round |
| A restart does not ask the chain what was paid | 3 | each member pays once in each round, and one is paid out |

## Findings about the SDK

Nothing in `src/` was changed. The smallest fix is named for each.

| Finding | What it did here | Smallest fix |
|---|---|---|
| The README does not say that a collection from a payer without funds is accepted and then stays `unknown` with no reason | A shop that sends first and waits for a refusal holds up every customer | A row in the README's section on `SafeSender`: read the payer's balance before `buildMandateCollect`, and look at it when a collection stays `unknown`. Better, a node that refuses it at submission with `payer_insufficient_balance` |
| The README says that a node drops the first copy "after some minutes" and does not say that the replacement can then wait as long again | An operator would take the app for broken | Say that it can take ten minutes. Find out in the node why a replacement that it has accepted can wait five minutes for a block |
| `buildInstantPayment` refuses `saltedReference(salt, text)` as `reference_not_made` when the salt was stored or comes from somebody else. The README shows that very call and says further down that a transfer takes a new reference after a restart | A group cannot agree on references by which its payments are matched, and an invoice's reference cannot be made again in the next process | Say at the example that the second form is for a proof and cannot be paid with. Better, a function that takes a salt of 16 bytes and marks what it makes as made |
| `getMandate` gives no amount left in the period, which `listMandates` does | The app works the period out by itself, with the ledger's formula | Add the two fields of the list to the record of an active mandate |
| `resume` of a name that the store does not know throws, and the app tells it by `details.reason` | A `try` around the first question of each run | An example of it in the README |
| A payment that only waits for a slow block ends as `unknown` after a minute | Both apps loop over `resume` for a person at a terminal, `pay` in `shared/account.ts` | Say beside `waitMs` that a person who waits can be given some minutes |

## What is not tested

- A customer's phone and an enclave. Test keys sign.
- macOS, and Node 23 and later.
- A power cut. The tests kill the program, and the file is written with SQLite's `synchronous = EXTRA`.
- A pot with many members. Each `show` reads every payment of the pot by itself, and a gateway takes ten requests a second.
- A shop with hundreds of customers. Each due instalment takes several reads, and a gateway takes ten requests a second.

## Risks

| Risk | Why it stands |
|---|---|
| A later Node changes `node:sqlite` | It is experimental in Node 22. One file of 60 lines uses it |
| The README's steps take longer than a period on a very slow machine | Periods are 60 blocks and rounds 90, and the chain slows down with the machine |

## Rollback

Reverting a row takes out its folder. Nothing in the published package knows of the examples.
