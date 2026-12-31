# Queue rows C03 and C04: two sample apps

This is the design record of two examples for outside developers: `examples/debit-orders/`, a shop that collects debit orders (row C03), and `examples/savings-pot/`, a savings pot for a group (row C04). Each row's acceptance check: "A test runs the steps of its README against the devnet through the harness."

Later work builds on them. Row C05 makes a CI template that runs these tests, and in row X12 an agent builds an app from public documentation alone.

## What both have in common

| Choice | Reason |
|---|---|
| A command line, and no web page | The idea is in the order of a few calls. A page adds a server, a build and a browser to the test, and shows no more of the SDK |
| Node runs the TypeScript as it is | No build step stands between the README and the code. It needs Node 22.18 |
| `examples/shared/` for what both need | The store, the test keys and the runner of the README are the same in both. A copy in each would be read twice and mended once. The price is that an app does not run when its folder alone is copied, nor with `shared/` beside it: both need the SDK in the folder above them. `examples/take-out.sh` copies an app with what it needs, and `take-out.live.ts` runs it |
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

`examples/shared/readme-steps.ts` runs the `bash` blocks of a README in one shell and holds what they print to the `text` block after each. A README that the runner does not understand fails, so that no command drops out of the test by its marking.

| What it finds | What it does |
|---|---|
| A block marked other than `bash`, `text` or `sh`, a `~~~` fence, an indented fence | Refuses it |
| A `bash` block with neither a `text` block nor the comment `<!-- prints nothing -->` after it | Refuses it |
| An `sh` block, which is not run, without a comment that says why | Refuses it |
| A line of output that the README does not have | Fails, unless the README has a line of three points there |
| `<block>`, `<address>`, `<transaction>` | Takes a number, an address or an id, and nothing else. Any other placeholder is refused |
| A command that fails, also in `$(...)` or in the background | Fails, by a trap that the shell's parts inherit |
| Anything written to the error output | Fails |
| A comment other than those two | Refuses it, since it can hide commands from the reader |
| `&&` | Refuses it, since the shell passes over a failure before it. A failure behind `\|\|` is one that the README provides for |

A reader pastes a block and then reads. So no step depends on how long that takes: what must happen within a period stands in one block, and the other mandates have periods of a month. `README_PAUSE=30` has the runner wait that many seconds before each block.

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
| The program runs again, or is killed in the middle | The instalment has one name for `SafeSender`, made of the mandate, the period and the number of the try. What an earlier run left is asked for before anything is sent: all that the sender says may still commit, and what each order notes that it sent last |
| It is killed after it has signed a collection and before it has noted that it leaves | Nothing was sent. The next run forgets that one. Else it would keep its place in the order, a collection for a later period would take the next place, and no block could ever take it |
| An answer is lost and the outcome is `unknown` | It is noted as in doubt, nothing else is sent, and the next run resumes it |
| The outcome is `cannotCommit` | Nothing was collected. The next run sends the same name, which `SafeSender` signs anew after it has proved that |
| The customer cancels in the block that collects | The period is then not owed, and its collection is still looked for. It was sent, and that is all that counts |
| Two programs run at once | The file is locked |
| An old copy of the file is put back | The chain's collections are compared with the records before each collection. One that is unknown stops that customer |
| It is killed after it has signed the replacement of a dead collection and before it has noted that it leaves | The order notes `replaced` only once the replacement has left. Without that note the next run calls `replace` again, and all copies have one place in the order |
| A collection was given up and is tried again | The number of the try rises only after the outcome `replaced`, by which the first can never commit |

### Watching

`watch` ends when the period it was given has been tried and nothing is in doubt. When the mandate has no such period, it ends once the chain says that the mandate has ended, so that `list` says the same right after. Until then a doubt is asked for again with each block, as it holds up every customer. A customer who could not pay is tried ten times in a period. A gateway that does not answer ends nothing.

### Records

Each payment keeps its amount, so a new amount does not change what was paid. An order is kept by its mandate, and a customer whose mandate has ended gets a second one. A file that is lost or empty is told, and only `start` makes a new shop.

When the sender's record is damaged, `unfinished` throws and so does each command, before anything is sent. The app names the SDK's section on a lost store and has no command for it: `recover` spends up to 16 payments, and a person has to read the history before it ends. An old copy that is put back reads as a good one, which `recover` cannot tell either. There the comparison with the chain's collections stops the shop.

### Lack of funds

**A node takes a collection although the payer is short.** Only the making of a block looks at the payer's balance, and then drops the collection. The gateway answers `accepted`, no reason ever comes, and the outcome stays `unknown`. Every later transaction of the shop waits behind it.

So the shop reads the mandate and the payer's balance before it sends. That costs a few reads and no fee, and leaves the second between the look and the block. When that is hit, the shop calls `replace` with a payment of 1 to a second account of its own.

That takes five to seven minutes, and with an older node over ten. The node behind the gateway holds the collection for five minutes, and until then it refuses the replacement as `duplicate_slot`. With a node that repeats its gossip, four replacements took 302 to 410 seconds. With the one before it they took 305 to 671, since what the validators had once missed did not reach them again.

The app's own code was run through it by hand against a devnet, with a wrong answer to the first look at the payer's balance. The shop gave up the collection, went on to the next customer, and collected the instalment once when the money was there. The test in the repository does the same against the chain in memory, since a run takes too long for a test.

### What the tests cover

| Test | What it holds |
|---|---|
| `readme.live.ts` | The README's commands and output against a devnet, also with 35 seconds before each block, the collections of each mandate on the chain after each part, no period above its cap, and at the end the shop's nonce and balance, which leave room for no other transaction |
| `collector.test.ts` | Each rule above against the chain in memory. One test kills the program at each request and each write, before and after it, starts it again and counts the collections. Another makes random runs with kills, lost answers, a gateway that lags, cancels and empty accounts, and compares the records with the chain. It is the reviewer's, and kills at any request and any write of the store. `COLLECT_RUNS=1000` passes, and with the code before the third review two of 500 stood still |
| `shared/*.test.ts` | The store's lock and mode, and the runner of the README |

### Faults planted

59 faults were planted one at a time, and a test fails for each. Some passed at first and got a test: 5 of our own, and those of the two reviews that no test had caught. One of our own led to a fault of the app: `watch` ended at once when all that an earlier run had left was a collection of a mandate that had ended.

| Fault | Tests | The first of them |
|---|---|---|
| What the sender says may still commit is not settled first | 2 | what the sender still has in doubt is found by its name, also when the order does not say that it was sent |
| Nothing of an earlier run is settled | 13 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| unknown is taken as failed, and the round goes on | 5 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| replaced is taken as paid | 3 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| What an order sent last is not looked for | 3 | killed at any step and started again, it collects each instalment once |
| Each run gives an instalment a new name | 9 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| replace is called again on each run | 3 | a collection is replaced once, however many runs it takes until a block has the replacement |
| watch ends while a collection is in doubt | 3 | watch does not end while a collection is in doubt or somebody was not tried |
| watch asks again only after a tenth of a period | 1 | watch asks for what an earlier run left before anything else, also when no mandate is in effect any more |
| watch for one customer waits for all | 1 | watch for one customer collects from all, and ends with the period of that one |
| A customer with an active mandate is added again | 1 | a customer whose mandate has ended signs a new one, and what was owed under the first stays on the list |
| The cap of the period is not looked at | 1 | no collection goes past what the mandate allows in a period |
| The payer's money is not looked at | 5 | a customer without funds is told, costs nothing, holds nobody up and is tried again |
| Collections that the records do not know are passed over | 2 | a collection that the records do not know stops everything for that customer |
| Periods go on after the mandate has ended | 3 | a period begins at its first block and ends with the mandate |
| An amount above the cap is taken on | 1 | a mandate is taken on only as the chain has it |
| watch ends before the last period was tried | 2 | watch collects as periods begin, and ends when the last period has been tried |
| What is noted is not written | 20 | an instalment is collected once in each period, however often it is asked for |
| A customer without funds ends the round for all | 5 | a customer without funds is told, costs nothing, holds nobody up and is tried again |
| A mandate that has ended is taken on | 1 | a mandate that has ended is not taken on |
| A name that no order explains is passed over | 1 | what is in doubt under a name that no order explains stops everything |
| watch goes by the height and not by the chain | 1 | watch ends once the chain says that the mandate has ended, and not a block before |
| unknown is taken as paid | 10 | a collection whose answer is lost is in doubt, and is never taken for a failure |
| After a collection is given up the same name is used | 1 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| A collection that died with its mandate is not given up | 1 | a collection that the node still holds after its mandate has ended is replaced at once |
| watch forgets a doubt at the next block | 1 | watch asks for what an earlier run left before anything else, also when no mandate is in effect any more |
| watch ends when a gateway does not answer | 1 | watch goes on when the gateway cannot be reached for a while |
| The amount of the present is taken for what was paid | 1 | each payment keeps its amount |
| The look before adding is left out | 1 | a customer whose mandate has ended signs a new one, and what was owed under the first stays on the list |
| The cap counts what other periods collected | 4 | an instalment is collected once in each period, however often it is asked for |
| A mandate that has ended is collected from | 3 | nothing is collected after a cancel or the end of the term, and what was owed stays on the list |
| A period begins one block late | 7 | a period begins at its first block and ends with the mandate |
| A mandate for somebody else is taken on | 1 | a mandate is taken on only as the chain has it |
| A customer in doubt is asked to pay in another way | 1 | while it is in doubt nobody is asked to pay in another way, also after the mandate has ended |
| A paid instalment is not noted | 21 | an instalment is collected once in each period, however often it is asked for |
| A stuck collection is never given up | 5 | a customer who spends the money first: the collection is given up, others go on, and it is tried again by another name |
| Only the newest collection is compared with the records | 1 | each collection of the chain is compared with the records, and not the newest alone |
| A collection that comes to nothing is tried without end | 1 | a collection that comes to nothing each time is tried three times in a run |
| A collection that was signed and never sent keeps its place | 1 | a collection that was signed and never sent leaves no gap, also when the next run is in a later period |
| pay takes replaced as paid | 1 | a payment that was replaced is told as replaced and not as made |
| pay takes cannotCommit as paid | 1 | a payment whose place another one took is told as not made, and the next run makes it |
| pay takes unknown as failed | 3 | a payment in doubt is told as one that may still be made, and is not made again |
| The client has no chain identifier | 1 | a store stays with the network of its first use |
| A lost file gets a new key | 1 | an account has one key, which is made at its first use |
| A failure in $(...) passes | 2 | fails for one within an argument that says nothing |
| Errors that are written pass | 4 | fails for one within an argument |
| Failures in the background pass | 2 | fails for one in the background |
| Any fence is taken | 5 | refuses a block marked shell |
| Output that the README does not have passes | 1 | holds all that is printed to the README, but for what stands as three points |
| Two programs may open the records | 1 | a store keeps what it was given, for its owner alone and for one program at a time |
| Others can read the file with the keys | 1 | a store keeps what it was given, for its owner alone and for one program at a time |
| Commands within a comment pass | 1 | refuses commands within a comment |
| A damaged record is taken for an empty one | 1 | a sender whose record is damaged stops everything, and is not taken for one that sent nothing |
| watch ends a block before the chain says that the term is over | 2 | watch collects as periods begin, and ends when the last period has been tried |
| A replacement that was signed and not sent is taken for sent | 2 | killed after the replacement was signed and before it was noted as sent, it is sent by the next run |
| The note of the replacement is made before it leaves | 2 | killed after the replacement was signed and before it was noted as sent, it is sent by the next run |
| watch ends when the gateway fails in the block that ends a term | 1 | watch goes on when the gateway fails in the block in which a term ends |
| One collection of a mandate is read | 1 | each collection of the chain is compared with the records, and not the newest alone |
| Who had no funds is tried again only in the next period | 1 | watch tries a customer without funds again within the period |

### What the review found

| Point | What the new test said before the fix |
|---|---|
| A collection sent in the block that also cancels the mandate was never looked for again | `expected [ 1 ] to deeply equal [ 1, 2 ]`, the periods noted as paid. When the node still held it, every other customer waited |
| `watch` ended while a collection was in doubt | It ended after 9 sends that were lost, and nobody was paid |
| `watch` asked for a doubt again only after a tenth of a period | No collection in 50 blocks |
| The README was right only for a reader who pastes at once | None. The live test was run with 35 seconds before each block |
| A new amount changed what the list said of old payments | `paid 60000` in place of 50000 |
| A customer whose mandate had ended could not be added again | `The records have ada with mandate ... already` |
| The runner passed blocks that it did not run, and failures in `$(...)` | 22 of its 30 tests failed |
| A copied app did not run | None. `take-out.live.ts` copies one and runs it |

The second review found these:

| Point | What the new test said before the fix |
|---|---|
| `watch` ended a block before the chain said that the mandate had ended, so the README's `list` said `active` in four of five live runs of the reviewer. Six in a row pass now, at a load of 8 to 26 on 8 processors | The order was still `active` after `watch` |
| A collection that was signed and never sent kept its place for good | `collectDue` gave `false` for ever |
| The commands that took an app out could delete a developer's files | None. A script now copies and deletes nothing. A test runs it against a folder that is there |
| Five faults that no test caught | They are in the table above |

The third review found one more: a kill between the two writes of `replace` left a replacement that was signed and not sent. The app took it for one that was on its way, and stood still for good. The new tests said `expected false to be true` for a shop that settles.

The first point of the first review was run on a devnet as well, by hand: a cancel and a kill in the first block of a period. The shop gave the dead collection up and collected from the next customer.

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
| Is the money there? | What the account holds is compared with all that members paid in, less all that was paid out or given back to them. Every other payment of the account is listed with its amount and the other side, also one by a mandate or a protected payment |
| Can somebody else empty the account? | The mandates that let others collect from it are listed as long as they are in effect, also those from before the pot was opened |
| Do all members have the same terms? | The chain cannot tell. `join` prints the account, the amounts and the members in their order, and the README has the members compare them without the organiser |

A reference in each payment that names its round was the first plan. The SDK refuses a reference that another process made, also when it is computed again from a salt that the group shares (see the findings). Counting needs no reference, and a payment made twice is then the next round's and not lost.

The history and the balance come from two requests. When a payment arrives between them they do not fit, so what is new is read, and the balance again, until the newest entry of the history stays the same. Anybody can pay into the account all the time. So this ends after ten rounds, and `show` then says that the last line may be a few blocks behind. Each transaction is read once.

A refund to a member gives money back as a payment does. A protected payment of a member is shown and counts for nothing, since it can still go back.

`join` holds each value of the file to its kind. An amount that is a number in place of a text would print the same lines and count no payment.

### Not twice

A contribution and a payout each have one name for `SafeSender`, by the round. The chain is also read before each, so a person whose records are lost does not pay a round again that a block holds. A payment that no block holds yet cannot be seen in that way. For a contribution it then counts for the next round. For a payout it would be paid twice, so the organiser's file matters most.

The builder of a payout refuses any account but the pot's. Paid from another one, the payout would not count, and the organiser would pay the round again. That of a contribution refuses any but the member's.

A payout waits until everybody has paid for the round. What a group does about a member who never pays is for its agreement, and the app only shows it.

### What the tests cover

| Test | What it holds |
|---|---|
| `readme.live.ts` | The README's commands and output against a devnet, also with 35 seconds before each block. After each part, every payment of the organiser's account in its order, and the balances of all |
| `pot.test.ts` | Each rule above against the chain in memory. One test kills the program at each request and each write of a contribution and a payout, and starts it again |

The first tests of `pot.test.ts` were run against an empty stand-in for `pot.ts`, and those of the review against the app as it was. Each failed.

### What the review found

| Point | What the new test said before the fix |
|---|---|
| `pay-out` with a member's name paid the round from that member's account, and the organiser then paid it again | Planted again as a fault, a test fails |
| Members could hold different terms and each see `enough` | `agreement is not a function` |
| Money that left by a mandate or a protected payment had no amount and no receiver | The line was not there |
| A mandate from before the pot was not shown | The line was not there |
| What a member paid too much was not in what the account must hold | `mustHold` was 0 and not 50000 |

The second review found these:

| Point | What the new test said before the fix |
|---|---|
| A stranger who kept paying 1 kept `show`, `contribute` and `pay-out` from ending | It ended only when the stranger stopped |
| Money given back by a refund was not counted as given back | `mustHold` was 60000 and not 0 |
| A file with a number in place of a text printed the same lines | `readTerms is not a function` |
| After a payout before all had paid, the account had to hold -100000 | The line said so |

The README had one pot with rounds of 90 blocks, so that a slow reader saw other lines. It now has a pot with rounds of a month, and a small one with rounds of 40 blocks whose first round stands in one block of commands.

### Faults planted

41 faults were planted one at a time, and a test fails for each. Two passed at first and got a test.

| Fault | Tests | The first of them |
|---|---|---|
| A member's payment is counted twice | 6 | each member pays once in each round, and one is paid out |
| The amount of a contribution is not looked at | 3 | a payment counts once, and one that was made twice is for the next round |
| Anybody's payment counts for the first who has not paid | 1 | a payment counts once, and one that was made twice is for the next round |
| A round is paid out although a member has not paid | 2 | each member pays once in each round, and one is paid out |
| A payout goes to the first member each time | 2 | each member pays once in each round, and one is paid out |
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
| What was paid out is not taken off | 3 | each member pays once in each round, and one is paid out |
| A member pays for a round that has not begun | 3 | each member pays once in each round, and one is paid out |
| The organiser is not stopped when the money is short | 1 | money that the organiser takes is shown, and is no payout |
| Other money is not shown | 5 | a payment counts once, and one that was made twice is for the next round |
| A restart does not ask the chain what was paid | 4 | each member pays once in each round, and one is paid out |
| Any account can pay out | 1 | only the account that holds the pot pays out, and only a member pays in |
| Any account can pay a member's contribution | 1 | only the account that holds the pot pays out, and only a member pays in |
| What a member paid too much is not in what must be held | 3 | a payment counts once, and one that was made twice is for the next round |
| What is given back is not taken off | 2 | what a member paid too much is still theirs: the account must hold it until it is given back |
| More than was paid too much counts as given back | 2 | money that the organiser takes is shown, and is no payout |
| Money that leaves by a mandate has no amount | 1 | money that leaves by a mandate or a protected payment is shown with its amount and who gets it |
| Money that leaves by a protected payment has no amount | 2 | a protected payment of a member is said to count for nothing |
| A mandate from before the pot is not shown | 1 | a mandate that the organiser signed before the pot was opened is shown while it is in effect |
| The terms are printed without the order of the members | 1 | what was agreed names the account, the terms and the members in their order, so that two copies can be compared |
| A stranger can keep the pot from being read | 1 | a stranger who keeps paying in keeps nobody from looking and paying, and no transaction is read twice |
| What was read is read again | 2 | a stranger who keeps paying in keeps nobody from looking and paying, and no transaction is read twice |
| The balance and the payments are of two moments | 1 | a few payments that come while the pot is read are all in what is shown |
| That money kept coming is not told | 1 | a stranger who keeps paying in keeps nobody from looking and paying, and no transaction is read twice |
| A refund does not give back | 1 | money given back by a refund is given back |
| A refund counts as a contribution | 1 | a refund that a member pays in is for no round, and the account must hold it |
| A protected payment counts as money that is owed | 1 | a protected payment of a member is said to count for nothing |
| A protected payment of a member has no word on what it counts for | 1 | a protected payment of a member is said to count for nothing |
| The account must hold less than nothing | 1 | a payout before all have paid is money that the organiser has advanced |
| Mandates that let the organiser collect are warned of | 1 | a mandate that lets the organiser collect is no danger to the pot and no warning |
| An amount in the file may be a number | 1 | terms from a file are taken only when each value is of its kind |
| A member in the file may be there twice | 1 | terms from a file are taken only when each value is of its kind |

## Findings about the SDK

Nothing in `src/` was changed. The smallest fix is named for each.

| Finding | What it did here | Smallest fix |
|---|---|---|
| The README does not say that a collection from a payer without funds is accepted and then stays `unknown` with no reason | A shop that sends first and waits for a refusal holds up every customer | A row in the README's section on `SafeSender`: read the payer's balance before `buildMandateCollect`, and look at it when a collection stays `unknown`. Better, a node that refuses it at submission with `payer_insufficient_balance` |
| The README says that a node drops the first copy "after some minutes" and does not say that the replacement can then wait as long again | An operator would take the app for broken | Say five to seven minutes, and over ten with an older node |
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
| Three periods of 30 blocks pass too fast on a very slow machine | Only one block of the README depends on them, and the chain slows down with the machine |

## Rollback

Reverting a row takes out its folder. Nothing in the published package knows of the examples.
