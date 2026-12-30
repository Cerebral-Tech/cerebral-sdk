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

`SafeSender` does the steps of `x-send-safely`. An app gives each payment a name of its own, such as an order number, and calls `send(name, build)` as often as it likes.

| Step of the document | What the sender does |
|---|---|
| Sign at the next nonce, store the bytes and the id before sending | It takes the nonce, has the transaction built and signed, verifies the signature, writes the record to the app's store and reads it back. Only then it sends |
| Send | One request, which nothing below it repeats |
| Look up on any doubt | Every id signed at that nonce, by any name |
| Send only the same bytes again | The stored bytes, whose signature is checked first. `resume` signs nothing |
| `nonce_too_low` | It reads every id after that answer, waits, and reads them all again |
| A replacement | `replace(name, build)` signs at the same nonce and keeps every copy |
| A new nonce | Only a new call to `send`, only after the proof above, and only once every older id was looked up again |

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
| `unknown` | It may commit, now or later | Shows it as pending and calls `resume(name)` |
| `refused` | The node refused every copy each time it was sent, so none was taken | Mends the cause and calls `send` again, or drops it |
| `cannotCommit` | Another transaction used the nonce, and none of these ids is on the chain | Calls `send` again, which signs at a new nonce |

Once bytes have been sent, no call throws: a fault then is `unknown`. The time of a call starts when the payment is stored, so a person who takes a minute to approve it loses nothing, and an app that ends the call meanwhile has sent nothing.

`refused` rests on the document's own words, where a refusal is a doubt only for bytes "that you sent before". The sender is stricter in one way and wider in another. Only a 400 with a submit reason that this SDK knows counts, so a 429, a 503 or a new reason leaves a doubt. And bytes sent twice still count as refused when each sending was itself refused. The nonce is then free, and the next payment takes that same nonce. So if something between the app and the node had repeated a request unseen, still only one of the two could commit.

### The cases of row B09

| Case | What the sender answers |
|---|---|
| The answer is lost, and the payment committed | `committed` |
| The answer is lost, and the payment never arrived | It sends the same bytes again, then `committed` |
| The bytes sent again are refused for a balance that has fallen | `unknown` |
| A replacement was signed, and the first payment committed after all | `committed`, with the first id |
| Another holder of the key used the nonce | `cannotCommit`, and the next `send` signs at a new nonce |

`src/send.test.ts` has a test of each, a lost answer and a restart at each step, and runs of random faults over a small network of its own. Those hold that no name is ever paid twice, and that no payment called `refused` or `cannotCommit` commits.

### The store

The app gives a store with `getItem` and `setItem`, which `localStorage` and React Native's `AsyncStorage` have. One record per account and chain holds every payment. A record that does not parse, or whose bytes do not give its ids, is an error and never an empty record, since a sender that forgets signs again. `forget(name)` removes a payment that is over and refuses one that is not.

One account needs one store. Two devices with one key are safe against each other only by the nonce, as the fifth case shows, and do not know each other's names.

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
3. It gives each block of the stream once it is whole. It passes over one it gave before, and reads the ones between when a height is skipped.
4. When the stream ends, or brings nothing for 45 s, it starts again at step 1.

An app stores the height of the last block it has dealt with and passes it as `after` at the next start. The order is the chain's, with no gap and no double. A block that is dealt with and not stored before a crash comes again.

| Runtime | How |
|---|---|
| Node and browsers | `fetch` with a body that streams |
| React Native | Its own `fetch` has no such body, so `followBlocks` reads by height every 2 s. An app that passes a streaming `fetch` gets the stream |

`EventSource` was the other choice. React Native has none, and it reconnects by itself, which hides the gap.

A block read by height does not name the kinds of its transactions, so `kind` is absent there.

## What an untrusted gateway can do

| Answer | Checked | How |
|---|---|---|
| The content of a transaction | yes | Its fields are encoded and hashed, and must give the id asked for |
| That the answer is for what was asked | yes | The account, the id or the height in it |
| The chain | yes, with `chainId` or `network` set | The chain identifier in the status, the parameters and the network status |
| The validators and the enabled kinds | yes, with `network` set | Against the genesis file |
| That blocks follow one another | yes | Each `parent` is the hash before it |
| That a transaction is in a block | no | No route gives a commit certificate or a proof |
| A balance, a nonce, a payment's state, a list | no | No route gives a proof against `post_root` |
| That a transaction is not found, or a nonce is used | no | As above |

Two lies cost money. One is a payment reported that was not made, so a merchant reads a gateway that it or someone it trusts runs. The other is `nonce_too_low` with `tx_not_found` for a payment that went through, after which a second one is signed. The SDK cannot see through that one. It never signs again by itself, so the app decides.

## Threats and controls

| Threat | Control | Test |
|---|---|---|
| A payment is made twice after a lost answer | The rules under Sending safely | `src/send.test.ts` |
| A cache on the way answers an old `tx_not_found` | Requests ask for no cache. The proof is read twice, 12 s apart | `reads the ids again after a wait` |
| The gateway serves another chain, where the id is not found | The chain and the interface version are read before a signature and before the proof | `takes no proof from another chain` |
| The store loses or changes a record | It is read back before sending, and checked when read | `sends nothing when the store does not keep it` |
| An endless body, page list or event | A bound on one event, a cursor that must advance | `src/stream.test.ts`, `src/gateway.test.ts` |
| A secret reaches the gateway | There is none to send: no token, no cookie, and `credentials` is `omit` | `src/gateway.test.ts` |

## What the node could do

| Finding | Effect | Proposal |
|---|---|---|
| Of the reads, only the network status and the gateway's own two routes carry `Cache-Control`. A `tx_not_found` carries none | A cache in front of the gateway may keep it, and one kept from before the payment committed reads as the proof that it cannot. The sender waits 12 s and reads again, which outlasts a cache of 10 s and no longer one | `no-store` on every other route, or at least on `/v1/tx/{hex}` and `/v1/accounts/{hex}` |
| No route gives a commit certificate | No app can check that a payment committed, though this SDK can check a certificate | A route that gives the committed block's bytes |
| The document lists no connection limit beside a status, but a gateway closes the 33rd connection of one address unanswered | A client sees a broken connection, which it reads again | None needed. The limits state it |

## Compatibility

Every name of row S5 keeps its form and its behaviour. `CerebralErrorCode`, `CerebralErrorDetails` and `MeasuredSource` gain members. `CerebralClient.getAccount` also reads a balance that is a decimal string, which it refused before.

## Faults planted

35 faults were put into the code one at a time, 25 of them in `src/send.ts`. The tests now catch each. One passed at first, a change of the store's record that does not wait for the one before it, and got the test `loses no payment in a store that takes its time`.

| Part | Faults |
|---|---|
| Proof | A lookup that failed, or any 404, counts as not found. The ids are read once. The chain is not checked. Only the last copy is looked up. No look back before a new nonce. The content of a found transaction is not checked |
| Refusals | One after a doubt counts as refused. So does an unknown reason, and `nonce_too_low`. An open payment starts again as if it had never been sent |
| Store | Bytes leave before they are read back. A broken record reads as empty. `forget` takes an open payment. Changes do not wait for each other |
| Nonce and names | A refused nonce is not used again. An open one is. Calls for one name, or signatures, do not wait for each other. A name is taken for another payment. A replacement forgets the first copy |
| Outcome | `match` passes over a missing case. A fault after sending throws |
| Client and stream | A submit is repeated. A cache is allowed. `Retry-After` is ignored. An id is not checked. A cursor stands still. A block is given twice, or half, or without its parent. The height is not read again once the stream is open. A missing field passes |

## Risks

| Risk | Why it stands |
|---|---|
| An app loses its store with a payment in doubt | Nothing on the chain names the app's payment. The README says to read the account's history first |
| Two running apps over one store, such as two browser tabs, can each lose what the other wrote | The store of a phone or a browser has no lock that the SDK could take everywhere. Within one app the senders over one store share their queues. The README says one app at a time |
| A payment waits 5 minutes | A follower passes a transaction on once. If that is lost, sending again helps only after the follower has dropped its copy. The answer is `unknown` until then |
| The body of an answer has no size limit | `text()` gives none, and React Native has no other way |
| The document's commit is of an integration branch | The copy is taken again once cerebral-node merges it. The check compares the content |

## Rollback

Reverting the row takes out the new files and exports. Nothing on a chain or in an enclave depends on it. A store that holds an open payment outlives the code, and its bytes can still be sent by hand.
