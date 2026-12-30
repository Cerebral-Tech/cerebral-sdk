# Queue row B10: the gateway client, the event stream and safe sending

This is the design record of queue row B10, the second half of P24: the SDK's client for a public gateway. What it says of cerebral-node holds at `18439cc`, the commit in `contract/SOURCE`, whose HTTP interface is version 5.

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

`SafeSender` does the steps of `x-send-safely`. An app gives each payment a name of its own, such as an order number, and calls `send(name, build)` as often as it likes. A review of the first version found three ways to a second payment, so the rules below were written down first and the code was then held to them.

### The rules

Two properties of the network carry everything: the id of a transaction is known before it is sent, and the chain takes one transaction for each nonce of an account. For a name to be paid twice, two of its transactions must commit, so they must have two nonces. The rules leave no way to that.

| Rule | What it closes | Test, in `src/send.test.ts` |
|---|---|---|
| R1. A name has one live payment. It is looked up when a call begins, again where a nonce is taken, and again where the record is written | Two calls at once, by two senders, through two store objects | `R1:`, `two senders, each with a store object of its own` |
| R2. Bytes leave only once the record says that they do, read back from the store. Until then nothing sends them by itself | A crash or a failed write at any point | `R2:`, a crash before and after each write |
| R3. All copies of a payment are signed at one nonce | A replacement beside the first | B09 case 4, `a replacement` |
| R4. A name is signed for at another nonce only when no earlier copy can commit, which is proven again just before | An attempt that went through after all | `R4:`, `a proof is taken again` |
| R5. A nonce is proven used by one node, which says so itself and then knows none of the ids | A lookup that failed, a node that is behind, another chain, a record that is gone | `R5:`, `a node that is behind gives no proof`, `takes no proof from another chain` |
| R6. Only a reason that follows from the bytes and the genesis file makes a copy refused | A refusal by one node while another holds a copy | `R6:`, `a refusal by the state of one node` |
| R7. A nonce that was used is not signed at again, also after its payment was forgotten | Two payments that are the same bytes and pass for each other | `R7:`, `a payment like one that was forgotten` |
| R8. A record that does not read is an error and never an empty one | A sender that forgets signs again | `a record that does not read` |
| R9. Once bytes may have left, a call ends with an outcome and never with an error | An app that takes an error for a failure | `a restart or a fault at each step` |

They rest on this: the store keeps what it has read back, one running app uses it at a time, and the gateway is one node and does not lie. The README says each of these to the app.

The random runs hold R1 to R9 together. A run has two senders with a store object each, two nodes of which one may stand still, answers that are lost, requests that something repeats, refusals by state, a second device with the same key, and an app that may end at any write. Every payment goes to an account of its own, so the chain shows how often it was made. CI makes 150 runs, and `SEND_RUNS` asks for more. With any of the three faults that the review found put back, they fail, and each time a payment is made twice or commits after it was called over.

### The states of a payment

| State | In the store | What sends it |
|---|---|---|
| signed | The bytes, and that they have not left | `send` or `replace` with its name, and nothing else |
| open | That a copy may have left | `send`, `resume`, `replace` |
| refused, committed, cannot commit | How it ended | Nothing |

### The result

| Option | Against |
|---|---|
| A boolean, or an error for a failure | An unknown case reads as a failure |
| A union with a `state` | `if (state === 'committed') ... else failed()` compiles |
| An object that opens only through `match`, with a function for each case | An app writes four functions |

The third is chosen. A call that leaves out `unknown` does not compile, and throws in JavaScript whatever the case is.

| Case | Meaning | What an app does |
|---|---|---|
| `committed` | A block holds it. `txId` says which copy | Nothing more |
| `unknown` | It may commit, now or later. `reason` says what stands in the way | Shows it as pending and calls `resume`, or `replace` |
| `refused` | No node can ever take it as it is | Calls `replace` |
| `cannotCommit` | Another transaction used the nonce, and none of these ids is on the chain | Calls `send` again, which signs at a new nonce |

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

Within one app all senders of an account wait for each other, by the name of the record and not by the store object, since a component may make a new object each time. Two devices with one key are safe against each other only by the nonce, as the fifth case shows, and do not know each other's names.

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
3. When the stream says that there is a block, it reads that block by its height, and any that was skipped.
4. When the stream ends, or brings nothing for 45 s, it starts again at step 1.

A block could also be put together from its events. They do not name its parent and nothing ties them to it, so a gateway could send any. Reading it costs one short request for each block, and gives every block the same check.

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
| That blocks follow one another | yes, in `followBlocks` | Each block is read by height, and its `parent` is the hash before it |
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

After the review the code was tried with 44 faults, one at a time, and the tests catch each.

| Group | Faults |
|---|---|
| The review's blockers, which the random runs alone must find | Senders wait by store object with no second look. The node is not asked whether the nonce is used. `insufficient_balance` counts as final, or any unknown reason does |
| R1 and R2 | Queues by store object. No second look. A copy is sent before it is noted, is stored as sent at once, is noted outside the queue, or is not read back |
| R4 and R5 | No look back, or at the last attempt alone, or not before a replacement. The proof is read once. The chain is not checked. A failed lookup, or any 404, counts as not found. The content is not checked. Ids are taken from the store alone, or from the payment alone. `markUsed` marks one payment alone, or overwrites a committed one |
| R6 | A refused payment, or a refused copy, is sent again. One refused copy refuses the payment |
| R7 and R8 | A used nonce is taken again. The floor is not kept. A broken record reads as empty. `forget` takes an open payment. A replacement drops the first copy. The older record of a name is changed |
| R9 and the rest | A fault after sending throws. A name is taken for another payment. The signature of the signer is not checked. A refusal by state waits to the end of the time. A signed payment is sent by `resume` |
| Stream and client | Parents are not compared. No second read once the stream is open. A chain below `after` is silent. The connection is not closed. Streamed blocks are not given. A body has no bound, by its header, as it arrives or once whole |

Six passed at first and got a test: a copy sent before it is noted, the ids of the payment alone, the chain not checked, a committed payment overwritten, no second read of the height, and a block of the stream not given. The random runs found the race of the first blocker from the start, and the double payment behind it only once the two senders of a run had unequal speed.

## Risks

| Risk | Why it stands |
|---|---|
| An app loses its store with a payment in doubt | Nothing on the chain names the app's payment. The README says to read the account's history first |
| Two running apps over one store, such as two browser tabs, can each lose what the other wrote | The store of a phone or a browser has no lock that the SDK could take everywhere. Within one app the senders over one store share their queues. The README says one app at a time |
| A payment may stay unknown for minutes | A copy sent again may add nothing while the node still holds the first. The answer is `unknown` until then |
| An address that leads to several nodes at random can give a false proof, half of it from each | One answer of the contract does not hold both halves. The README says that this is not supported |
| React Native measures an answer only once it is whole | Its `fetch` gives no body that streams |
| A payment after a refused one waits until another payment takes the free nonce | A refusal for good is a fault of the app's own values, and the next payment fills the gap |
| The document's commit is of an integration branch | The copy is taken again once cerebral-node merges it. The check compares the content |

## Rollback

Reverting the row takes out the new files and exports. Nothing on a chain or in an enclave depends on it. A store that holds an open payment outlives the code, and its bytes can still be sent by hand.
