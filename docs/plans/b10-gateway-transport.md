# Queue row B10: the gateway client, the event stream and safe sending

This is the design record of queue row B10, the second half of P24: the SDK's client for a public gateway. What it says of cerebral-node holds at `462029c`, the commit in `contract/SOURCE`, whose HTTP interface is version 5.

The row's acceptance check: "CI runs the client against recorded gateway responses. A live run against the devnet pays, makes a mandate and reverses a protected payment, with its log attached."

## Acceptance evidence

| Part of the check | Evidence |
|---|---|
| CI runs the client against recorded responses | `src/recordings.test.ts`, in `npm test`, over `recordings/gateway.json` |
| The live run and its log | `scripts/gateway-check.ts`, run by `npm run test:devnet`; the log is [`b10-live-run.txt`](./b10-live-run.txt) |

## Two clients

`CerebralClient` speaks to the enclave on the device. `GatewayClient` speaks to a public gateway.

| Option | For | Against |
|---|---|---|
| One client with two addresses | One name to learn | A call does not show which party answers it, and an enclave's token could go to a public host |
| `GatewayClient` as a subclass | Shared code | It would inherit `sign` and `transfer`, which a gateway cannot do |
| Two clients and a sender between them | Each has the calls that its party serves | Two objects to make |

The third is chosen.

| Part | Holds a private key | Signs | Sends |
|---|---|---|---|
| The enclave | yes | yes | no |
| `CerebralClient` | no | asks the enclave | to the enclave |
| `GatewayClient` | no | no | reads, and bytes signed elsewhere |
| `SafeSender` | no | asks its `signer`, a `CerebralClient` or anything with the same `sign` | through a `GatewayClient` |

With no enclave at all, a `GatewayClient` reads every public route, follows blocks, asks a test network's faucet for funds, and submits bytes that another device signed. It cannot make a payment.

## Types

| Option | For | Against |
|---|---|---|
| `openapi-typescript` or a like generator | Known tool | A development dependency with its own tree. It gives types alone, so an answer still needs a check when it arrives |
| A schema library such as `zod` | Types and checks in one | A runtime dependency of every app |
| Written by hand, held to the document by a test | No generator | Some 35 schemas twice, and a test as long as a generator |
| A generator of this repository | One source for the types, their comments, the checks and the reasons | About 250 lines to keep |

The fourth is chosen. `scripts/generate-gateway.ts` writes `src/gateway.generated.ts` from `contract/openapi.json`, and stops at a form it does not know. A test generates the module again and compares. `scripts/refresh-contract.sh` copies the document from a commit of cerebral-node, as `scripts/refresh-vectors.sh` does the vectors, and its `--check` compares the copy with that commit.

- The types stand under one exported name, `Gateway`, since the package already exports a `Transaction`, a `Block` and a `Validator` that mean other things.
- Fields are in camelCase, as every type of the SDK is.
- An amount is a decimal string. A count or a height is a number, and one past 2^53 - 1 is refused, since JavaScript would round it.
- A field that the document does not name is left out of the result. A field that is missing or of another type is a `bad_answer` that names the field.
- A new value of a state, a kind or a reason passes as its text. A new kind of transaction or transition comes as `unknown`, with what was sent. Row B08 added a kind without a new interface version, so this happens.

## Sending safely

`SafeSender` does the steps of `x-send-safely`. An app gives each payment a name of its own, such as an order number, and calls `send(name, build)` as often as it likes. The rules below were written down first and the code was then held to them. Earlier versions paid twice in three ways, let one payment pass for another in two, told an app to do what paid a receiver twice, and locked an account whose store was cleared. Each of those is a test now.

### The rules

Two properties of the network carry everything: the id of a transaction is known before it is sent, and the chain takes one transaction for each nonce of an account. For a name to be paid twice, two of its transactions must commit, so they must have two nonces. The rules leave no way to that.

| Rule | What it closes | Test, in `src/send.test.ts` |
|---|---|---|
| R1. A name has one live payment. It is looked up when a call begins, again where a nonce is taken, and again where the record is written | Two calls at once, by two senders, through two store objects | `R1:`, `two senders, each with a store object of its own` |
| R2. Bytes leave only while the record says that they do, read back from the store and known to every tab. Before that nothing sends them by itself, and once the record is gone or lost nothing sends them again | A crash or a failed write at any point, and a call that still runs while its record is recovered | `R2:`, a crash before and after each write, `sends nothing any more for a call whose record is gone`, `tells the other tabs of a record before it goes by it` |
| R3. All copies of a payment are signed at one nonce | A replacement beside the first | B09 case 4, `a replacement` |
| R4. A name is signed for at another nonce only when no earlier copy can commit: each was never sent, or refused for good, or its nonce is proven used, and that is proven again just before | An attempt that went through after all | `R4:`, `a proof is taken again` |
| R5. A nonce is proven used by one node, which says so itself and then knows none of the ids | A lookup that failed, a node that is behind, another chain, a record that is gone | `R5:`, `a node that is behind gives no proof`, `takes no proof from another chain` |
| R6. Only a reason that follows from the bytes and the genesis file makes a copy refused | A refusal by one node while another holds a copy | `R6:`, `a refusal by the state of one node` |
| R7. A nonce that was used is not signed at again, also after its payment was forgotten | Two payments that are the same bytes and pass for each other | `R7:`, `a payment like one that was forgotten` |
| R8. A record that does not read is an error and never an empty one | A sender that forgets signs again | `a record that does not read` |
| R9. Once bytes may have left, a call ends with an outcome and never with an error | An app that takes an error for a failure | `a restart or a fault at each step`, `replace of a payment that may be out never throws` |
| R10. One transaction belongs to one name | One payment that settles two orders | `two names never share a transaction` |
| R12. A new record is begun only when the app asks, and only once every nonce at which anything of the lost one may have left is used | A cleared store, whose lost payments commit beside what is paid again | `what the fourth review found` |
| R13. Of a lost record nothing is believed. Once it is settled every call is refused, after a restart and in every tab too, until the app says that it has looked for each order in the history | An old record that does not know of a later attempt, and an app that is ended before it has read the history and pays an order again at its next start | `refuses everything until the app says that it has read the history`, the random runs |
| R11. `committed` is said only of the payment the name was made for | A replacement that passes for the order | `a name whose replacement was paid`, `counts the kind, the receiver` |

They rest on three things that the SDK cannot check: the store keeps what it has read back, one running app uses it at a time, or the tabs of a browser as below, and the gateway is one honest node. The last is a promise of the gateway's operator. The README says each of these to the app.

Six errors are left once a payment may be out, and each says so: `name_in_use`, since answering for another payment would be worse, `store_unreadable`, `store_lost`, `history_not_read` and `lock_refused`, since there is nothing to answer from, and `aborted`, when the store did not even give the record in time.

### The steps of the contract

The contract's `x-send-safely` at `462029c`, step by step:

| Step | The sender |
|---|---|
| 1. Store the bytes, the id and the chain before sending, for every copy at the nonce | The record is kept by chain and account, and each copy's bytes hold the chain. R2, R3 |
| 2. Send | Once for each round, never repeated below it |
| 3. On any doubt read the chain first. On another one stop, and sign nothing | It reads the chain before it looks, in each round that is in doubt, and ends the call as `unknown` with `wrong_chain`. A refusal as `wrong_chain` ends it too, with no second sending |
| 4. While none is found send the same bytes again | The stored bytes |
| 5. After `nonce_too_low` read the account, then every id, at one node | R5, with the chain read before each of two passes |
| 6. A dropped copy ends no doubt | Time never ends one |
| 7. Replace at the same nonce | `replace`, for a payment that may commit and for no other |

### After each outcome

`replace` was once the advice for a refused payment too. The receiver was then paid, the outcome said `replaced`, and an app that did as it was told paid again under a new name. So `replace` is for a payment that may still commit. For one of which nothing is out it fails and names the way, which is to `forget` the name and `send` the corrected payment, or to `send` again. `forget` proves first that a payment which could not commit did not go through after all. `replaced` was then told as if the receiver were paid whenever the money went there, though it may be a part. Now the app is told to compare and to pay the rest. A test follows the README's table to the letter through five cases, and each receiver gets what is owed.

### Turns

Calls for one name, signatures and writes each wait their turn, in the app by a queue and between tabs by `navigator.locks`. A call that is ended while it waits gives its place up. A signer that never answers is no longer waited for once the call is ended, and what it signs later is dropped. A store that never answers keeps its place, since its late write could fall on a newer record. The app still gets its answer.

A lock alone does not do for tabs. A tab in another process can read the old value of `localStorage` after it has the lock. The browser's database is of one mind for every tab. So each write of the record raises a number that is put there before anything goes by it, and a tab that reads a record with a lower number waits. A browser that has locks and no database is refused, as is one whose database gives no answer in 3 s. Node has locks from version 24 on and no database, and no tabs either, so there nothing is asked.

What stands for each part, in Chromium 145:

| Part | Evidence |
|---|---|
| The locks | `scripts/tabs-check.ts` runs the sender in two tabs, for one name and for two, and closes a tab in the middle of a call. Of 900 names in 600 rounds each was paid once. Without the locks 21 of 90 were paid twice |
| The number in the database | Those rounds say nothing of it: without it no name was paid twice either, since a read of an old record is rare. The same script counts in the store in two tabs, one step for each lock, through `src/tabs.ts` itself. In four runs of 50,000 steps 2, 10, 34 and 36 were lost without the number. With it none was lost, and a tab read an old value 3 times, never, 57 and 20 times, and waited each time |

No other browser was tested.

### A store that is lost

The sender refuses a record that does not read, is gone or is not the last. For a time that was all, and an app whose user had cleared the site's storage could never pay from that account again. `recover` is the one way out. It never runs by itself, and leaves a record that reads and is the last as it is.

What it has to settle is what a lost payment may still do. The history shows what has committed. A copy that waits in a node shows nowhere, and no time ends that. But a copy can commit only while its nonce is unused, so all lost ones are decided once the account has used the highest nonce at which one left.

| Option | Why not |
|---|---|
| Begin a new record at the next free nonce | The next payment takes nonce N, which sets a lost copy at N + 1 free to commit. If the app has paid that order again at N, it is paid twice |
| Ask the app to confirm that nothing is out | It cannot know |
| Refuse new payments until the account has used those nonces | Nothing else may ever use them |
| Use them up with payments that nobody is owed | Chosen. The app gives them, small ones to another account of its own. At each nonce either that or the lost one commits, and both settle it |

How far the lost ones went is one above the highest nonce that was ever noted as sent. That goes into the browser's database with the number of the record, before the bytes leave, so it outlives a cleared `localStorage`. Where nobody knows it, a node's own limit bounds it, since it holds nothing more than 15 above the next nonce. A gateway whose node has another limit breaks that bound.

That bound counts from the next nonce of the chain, which a node that is behind gives too low. So the count is certain only once a payment of `settle` is in a block: the chain was no further than its nonce when the recovery began. Until then the count follows each higher nonce that is read. A node that stays behind settles nothing, and the call ends as `not_settled`.

The count is written into the record before anything is spent, with whether it is certain. A recovery that is broken off goes on to the same nonce, and until it has ended the record is refused as `store_lost`, in Node too. An uncertain count is kept out of the browser's database.

A new account takes 16 payments as well. That its nonce is 0 proves only that nothing has committed: a payment that was sent and lost may wait at each of the nonces 0 to 15. So `recover` without `settle` spends and writes nothing, and tells the number as `details.unsettled`. An app that would not spend that asks a person first. No limit of its own was added, since that call gives one.

These payments need no record. However many are signed at one nonce, one at most commits, and none is owed. The call holds the queue of signatures and its lock until it is done, so nothing new is signed meanwhile. What a running call has signed already is at one of the nonces that are used up. A running call reads the record before each time it sends, and stops once its payment is no longer there.

What an old record says of a payment is no outcome. Three later events may be missing from it, and each led to a second payment when its payments were kept: a second attempt after `cannotCommit`, a new signature after one that never left, and `forget` with a corrected payment after a refusal. And an order may be missing altogether. So nothing of it is kept but the list of its names, which is read from the text and helps the app to look.

| Option | Why not |
|---|---|
| Keep each payment that reads, as sent | The three ways above |
| Refuse each name of the old record until the app forgets it | It was so for one version. A name that the record did not have was signed like a new one, and `recover` called again said that nothing was lost. An app that was ended before it had read the history paid that order again at its next start |
| Tell the app to keep a mark of its own | It would be one more thing to get right in the one moment when it goes wrong |
| One mark in the record for all orders | Chosen. It covers every name, so the marks for single ones went |

The mark stands from the end of `recover` until `confirmHistoryRead`. While it stands every call but these two is refused as `history_not_read`, also `resume` and `forget`, since there is nothing to resume or to forget. `recover` called again gives the same answer from the record, and asks no node. The declaration names the nonce that `recover` gave, so that a tab which was slow to read the history does not end a later recovery. Called twice it changes nothing, for an app that was ended before it knew.

What the SDK cannot check is whether the app did what it declares.

A record that does not read is copied aside if the store has room for it. The new record is written first and is the smaller one, so a full store does not stop a recovery. An old record that reads is not copied: its names are in the new one, and nothing else of it is believed.

A record that was put back from an old copy reads well, and in Node and React Native nothing outside it tells. So the app has to say it, with `restored`. The record then counts as lost: its names are told, its nonces and that of the database are lower bounds, and the count is certain only once a payment of `settle` is in a block, since the database may be as old as the record.

| Option | Why not |
|---|---|
| Tell the app to move the entry of the store aside | It has to know the name of the entry, and loses what the record knows of the nonces |
| A yes or no, such as `recordIsOld: true` | A broken-off recovery has to go on when the call is repeated, and a copy can bring a recovery along. A yes tells neither from the other. The random runs paid orders twice by it: such a recovery ended at a nonce below the payments made since |
| Go by the account's nonce to see that a recovery is old | A payment made since may wait in a node and show nowhere |
| A text for this one time | Chosen. It is stored with the recovery. The same text goes on, and any other recovery in the record is refused as `recovery_begun`, which changes nothing |

After `confirmHistoryRead` the text is gone. The same one would begin again, which costs payments. To remember it would be cheaper for an app that passes a fixed text, and would let the next backup pass without a word.

Two devices with one account, as when one is set up from the backup of the other, are out of reach. Each record lacks what the other device sends after any recovery.

What a tab wrote and did not live to note in the database is noted by the next call that reads it, before it goes by it. Otherwise that call could send on the word of a record whose loss nothing shows. The random runs found this one.

A second tab with a store of its own, such as `sessionStorage`, finds no record where the database knows of one. That is refused too, and the error names it as a cause. Two stores for one account would each lack what the other sent.

### What a transaction and a name are to each other

Two orders of one amount to one receiver, signed at one nonce, are the same bytes and so the same id. The sender gives an instant payment or a refund a random reference where the app gives none. The kinds that take no reference are signed at the next nonce when another name has the id. The id is looked for before anything is signed, so a person approves once, and again where the record is written.

The record keeps what the name was first asked to pay. A payment that is signed again is made from that and not from the app's builder, so its reference stays. What commits is compared with it: the kind, the receiver, the amount, the reference and the terms. Anything else is `replaced`.

A name stands for what it was first asked to pay, and a new reference makes another payment. A payment that was signed and never sent gives way to another at its nonce and is signed again at a free one. So only one sent payment ever holds a nonce.

The random runs hold R1 to R13 together. In a quarter of them, or in all with `SEND_LOSES` set, the store is cleared or loses its last one to six writes at any moment, and the app recovers it by the steps of the README and no more. It may be ended before each step and in the middle of one, and then does what it does at every start: it calls `send` for each order without an outcome. A recovery may be broken off by its time, by a person or by a write that fails, begin with a node that is behind, and lose its store again. In a part of the runs, or in all with `SEND_COPIES` set, a copy of any age is put back, often with what the app had noted, and the app declares it. With `SEND_COPIES=unsaid` it says nothing, and 144 of 300 runs pay an order twice. A run has two senders with a store object each, two nodes of which one may stand still, answers that are lost, requests that something repeats, refusals by state, a second device with the same key, approvals that are cancelled, and an app that may end at any write. Four names pay accounts of their own, so the chain shows how often each was paid. Four more pay the same amount to the same account, two by a mandate. After each step every name that was told `committed` must have a transaction of its own in a block, which says what the name asked for, and `replaced` one that does not. CI makes 100 runs, and `SEND_RUNS` asks for more. With any of the five faults that the two reviews found put back, they fail by what the fault leads to.

### The states of a payment

| State | In the store | What sends it |
|---|---|---|
| signed | The bytes, and that they have not left | `send` with its name, and nothing else |
| open | That a copy may have left | `send`, `resume`, `replace` |
| refused, committed, cannot commit | How it ended | Nothing |

### The result

| Option | Against |
|---|---|
| A boolean, or an error for a failure | An unknown case reads as a failure |
| A union with a `state` | `if (state === 'committed') ... else failed()` compiles |
| An object that opens only through `match`, with a function for each case | An app writes five functions |

The third is chosen. A call that leaves out `unknown` does not compile, and throws in JavaScript whatever the case is.

| Case | Meaning | What an app does |
|---|---|---|
| `committed` | A block holds it. `txId` says which copy | Nothing more |
| `unknown` | It may commit, now or later. `reason` says what stands in the way | Shows it as pending and calls `resume`, or `replace` |
| `refused` | No node can ever take it as it is | Forgets the name and sends a corrected payment, or leaves it |
| `cannotCommit` | Another transaction used the nonce, and none of these ids is on the chain | Calls `send` again, which signs at a new nonce |
| `replaced` | A block holds what `replace` signed. `paid` says what | Compares `paid` with the order. The receiver has that much and no more, and at most the rest is paid under a new name |

### Which refusal is final

`src/verdicts.ts` sorts every submit reason of the contract, and a test holds the table complete. A reason is final when it follows from the bytes and from the genesis file, which the chain identifier names and which never changes. Every honest node then gives the same answer for ever, so it does not matter who else holds a copy.

| Verdict | Reasons |
|---|---|
| final | A wrong encoding, a zero amount, a payment or a mandate to oneself, a zero period, a commitment and an end that do not go together. Against the genesis file: a kind it does not enable, a term or a window past its limit, the fee account or the arbiter as a party, another signer than the arbiter or the issuer |
| state | All that asks what an account, a mandate, a payment or an attestation is now, and any reason that this SDK does not know |
| queue | As state, for what passes by itself with the next blocks, such as a full pool or `duplicate_slot` |

Four reasons follow from the bytes and are still not final: `wrong_chain`, `signature_invalid`, `bad_tx_hex` and `reference_not_zero`. The sender has checked the opposite of each before it sends. So the answer is not about the bytes it sent, or comes from a node of another chain, where the transaction is worth nothing while it stays good on its own.

A call ends early when a node gives the same reason of state twice, so that an app can show it. The way out of a payment that stays unknown is a replacement at the same nonce, and to wait for one of the two.

### The cases of row B09

| Case | What the sender answers |
|---|---|
| The answer is lost, and the payment committed | `committed` |
| The answer is lost, and the payment never arrived | It sends the same bytes again, then `committed` |
| The bytes sent again are refused for a balance that has fallen | `unknown` |
| A replacement was signed, and the first payment committed after all | `committed`, with the first id |
| Another holder of the key used the nonce | `cannotCommit`, and the next `send` signs at a new nonce |

### The store

The app gives a store with `getItem` and `setItem`, which `localStorage` and React Native's `AsyncStorage` have. One record per account and chain holds every payment. `forget(name)` removes a payment that is over and refuses one that is not.

Within one app all senders of an account wait for each other, by the name of the record and not by the store object, since a component may make a new object each time.  Two devices with one key are safe against each other only by the nonce, as the fifth case shows, and do not know each other's names.

## Reads

- Method names are the document's `operationId`. A test holds that every operation but `callRpc` has one. `/rpc` repeats what the REST routes serve.
- A list gives one page. `pages` walks them all, and stops at a cursor that does not advance.
- A read is tried again up to 3 times after no answer, a 408, 429, 502, 503 or 504. It waits for `Retry-After`, or twice as long each time without it. A wait above 30 s is given to the app as `details.retryAfterMs`. A submit and a faucet request are never repeated.
- Every call takes a `signal`. The time limit covers the body. It is 15 s, above the gateway's own 12 s, so that a slow node gives a 504 and not a guess.
- A plain `http:` address is refused but for loopback, unless `allowInsecureHttp` is set.

## Events

`streamEvents` gives the events of one connection and ends with it. The node sends nothing again, so an app that must miss nothing uses `followBlocks({ after })`.

1. It reads the blocks from `after` up to the height of the chain.
2. It opens the stream, then reads the height again and the blocks between. Without that second read, a block made meanwhile would wait for the next one.
3. A block whose event names its parent is put together from its events, and costs no request. One whose event does not, or whose events do not fit together by count, order and height, is read by its height. So is any that was skipped.
4. When the stream ends, or brings nothing for 45 s, it starts again at step 1.

Either way a block is held to the one before it by its parent. The parent is a field that a newer node gives and an older one lacks, so the generator marks it as one that is read where it is given. Neither way proves the content of a block, which no route does.

A follower that catches up could use all that a gateway takes from one address, and leave a payment's lookups none. So it makes at most half of those requests, over all clients of that gateway in the app, and waits while the app's own calls are many. It has one turn a second in any case.

An app stores the height and the hash of the last block it has dealt with and passes them as `after` and `afterHash` at the next start. A chain that was started afresh then does not follow, and one that is still below that height is told to `onTrouble`. The order is the chain's, with no gap and no double. A block that is dealt with and not stored before a crash comes again.

| Runtime | How |
|---|---|
| Node and browsers | `fetch` with a body that streams |
| React Native | Its own `fetch` has no such body, so `followBlocks` reads by height every 2 s. An app that passes a streaming `fetch` gets the stream |

`EventSource` was the other choice. React Native has none, and it reconnects by itself, which hides the gap.

## What an untrusted gateway can do

| Answer | Checked | How |
|---|---|---|
| The content of a transaction | yes | Its fields are encoded and hashed, and must give the id asked for |
| That the answer is for what was asked | yes | The account, the id or the height in it |
| The chain | yes, with `chainId` or `network` set | The chain identifier in the status, the parameters and the network status |
| The validators and the enabled kinds | yes, with `network` set | Against the genesis file |
| That blocks follow one another | yes, in `followBlocks` | The `parent` of each is the hash before it |
| That a transaction is in a block | no | No route gives a commit certificate or a proof |
| A balance, a nonce, a payment's state, a list | no | No route gives a proof against `post_root` |
| That a transaction is not found, or a nonce is used | no | As above |

Two lies cost money. One is a payment reported that was not made, so a merchant reads a gateway that it or someone it trusts runs. The other is `nonce_too_low` with `tx_not_found` for a payment that went through, after which a second one is signed. The SDK cannot see through that one. It never signs again by itself, so the app decides.

## Threats and controls

| Threat | Control | Test |
|---|---|---|
| A payment is made twice after a lost answer | The rules under Sending safely | `src/send.test.ts` |
| An old answer on the way reads as `tx_not_found` | Requests ask for no cache. The proof is read twice, 12 s apart, and once more before anything is signed | `reads the ids again after a wait` |
| The gateway serves another chain, where the id is not found | The chain and the interface version are read before a signature and before the proof | `takes no proof from another chain` |
| The store loses or changes a record | It is read back before sending, and checked when read | `R2:`, `a record that does not read` |
| An endless body, page list or event | An answer is read up to 4 MB and an event up to 1 MB, and a cursor must advance | `the size of an answer`, `src/stream.test.ts` |
| A secret reaches the gateway | There is none to send: no token, no cookie, and `credentials` is `omit` | `src/gateway.test.ts` |

## Compatibility

Every name of row S5 keeps its form and its behaviour. `CerebralErrorCode`, `CerebralErrorDetails` and `MeasuredSource` gain members. `CerebralClient.getAccount` also reads a balance that is a decimal string, which it refused before.

## Faults planted

The code was tried with 138 faults, one at a time, and the tests catch each. The groups below the next table hold 73 of them. The other 65 are of a store that is lost or was put back, of how a call ends and of the database.

| New group | Faults |
|---|---|
| R12, a lost store | Only the next nonce counts, or one too few, or the call ends one too early. The number in the database, or what the old record shows, is passed over. The count is certain at once, or once the nonce rises, or goes to the database before it is. It is not kept, or not taken up again. A recovery that has not ended counts as done. A nonce is used by a payment signed for another. The chain is not read. Payments may be signed meanwhile. A person's time to approve counts. A good record is replaced. The new one has no floor, or is not the last. A damaged record is thrown away |
| R13, the history | A call is taken before the declaration, or in the middle of a wait. `recover` called again starts over, or goes by an older recovery. The declaration is taken for another recovery, before one has ended, or ends nothing. The names are not kept, or only those of a record that parses, or a quoted one is cut |
| A record put back | The declaration does nothing, or is taken from a yes. The database is believed. A recovery that the copy brought along goes on. The text goes missing from the record, or from one that a plain call takes up, or is taken unread |
| R2 after a loss | A running call goes on sending. The tabs are not told of a record that its writer did not note. The database goes back to a lower number |
| What a recovery says | The number of payments is not told. After a payment it says that nothing was sent. A time that ran out reads as ended by the app |
| How a call ends | A time that ran out is told as ended by the app, and the reverse. A round that was cut short counts. A person is asked for a call that has ended |
| The database | It reads nothing, or is waited for. Locks and no database are passed over, or Node is refused. An older number does not read. A connection stays open |

One passed at first, a name that is lost while its call waits to sign, and got a test. Another showed that the chain was read once more than anything goes by, so that code went.

The fifth review found three ways to a second payment of a name that a recovery still knew. With the code as it was then, 700 random runs find them: a corrected payment after a refusal 24 times, a new signature after one that never left 6 times, and a second attempt after `cannotCommit` once, or 8 times with those that the old record held as unknown.

The sixth review found that an app which is ended before it has read the history pays an order again at its next start. With the code as it was then, 44 of 300 random runs that lose their store pay an order twice.

Two faults in the running program are caught by the live check against a devnet: a `settle` that ends after its first round, with a reason and without. An earlier form of that check went on with every unknown payment, and passed with both.


## Risks

| Risk | Why it stands |
|---|---|
| An app loses its store with a payment in doubt | Nothing on the chain names the app's payment. The README says to read the account's history first |
| Two programs over one store can each lose what the other wrote | No store of a phone or a browser has a lock of its own. The README says one app at a time |
| Another browser may keep the promise of tabs less well than Chromium 145 | None was tested. The README says so |
| A payment may stay unknown for minutes | A copy sent again may add nothing while the node still holds the first. The answer is `unknown` until then |
| An address that leads to several nodes at random can give a false proof, half of it from each | One answer of the contract does not hold both halves. The README says that this is not supported |
| React Native measures an answer only once it is whole | Its `fetch` gives no body that streams |
| A payment waits behind a nonce that a refused or unsent one left free | The next payment takes it. The README says what to do |
| A replacement needs balance too | The network takes no transaction without its fee. The README says to fund the account |
| The document's commit is of an integration branch | The copy is taken again once cerebral-node merges it. The check compares the content |

## Rollback

Reverting the row takes out the new files and exports. Nothing on a chain or in an enclave depends on it. A store that holds an open payment outlives the code, and its bytes can still be sent by hand.
