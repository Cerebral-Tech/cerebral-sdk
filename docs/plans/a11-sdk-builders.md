# Queue row A11: SDK codec v2 with one builder per kind

This is the design record of queue row A11: migration step 5 of cerebral-node's ADR-010 and build step 6 of its ADR-011 (P24, first half), with cerebral-sdk#9. It names what the change considered and decided, as Cerebral's architecture conformance checklist asks of a change; the items of that list stand in brackets. Both ADRs are proposed, so this record cites their rows as design text. What it says of cerebral-node holds at `267b059`, the commit in `vectors/SOURCE`.

The row's acceptance check: `src/codec.test.ts` checks every `tx_` and `block_` vector of the node, copied and pinned to a node commit, byte for byte. A transaction signed for one `chain_id` fails verification on another. `npm test` passes in CI.

## What it serves

| The source | What meets it |
|---|---|
| ADR-010, migration step 5: "Codec v2 against the shared golden vectors, transfer v2 tag, chain identifier and scheme field" | The codec of transactions, blocks, commit certificates, block sync and block payloads, held to the node's vectors. Every transaction carries its chain identifier and hashes under `cerebral:tx:v2`, and every account and signature its scheme byte |
| ADR-011, build step 6: "SDK and mobile FFI builders per kind, checked against the vectors" | A builder for each of the twelve kinds. The mobile FFI's are row A14, in cerebral-node |
| cerebral-sdk#9: the vectors lag the node and leave out its P-256 file | The vectors and the node's values come from one commit, and the script copies every file of the node's folder (`scripts/refresh-vectors.sh:248`) |
| The queue's rule 8: an integration test against the devnet covers every change that is observable there | A script sends a transaction of every kind but the arbiter's and the reserved two to a devnet, through the built package (`scripts/devnet-check.ts:172`) |

The acceptance check: each test of `src/codec.test.ts` notes the vector whose bytes it takes, and the last one fails for a `tx_` or `block_` vector that none took (`src/codec.test.ts:599`). A transaction of every kind, signed by the node, fails verification on another chain (`src/codec.test.ts:245`).

## Threats and controls (S1, S5)

| Threat | Control | Second control | Test |
|---|---|---|---|
| A peer sends a block whose commit certificate is forged, or is that of another block, height or chain | The certificate is checked against the network's validators before the block is returned, by the node's rules C1, C2 and Q1 (`src/block.ts:617`) | Each transaction in the payload must verify under its own signer's key (`src/block.ts:576`), so a wrong set of validators still makes none in another's name. The block's own commitment has the certificate alone | `src/codec.test.ts:433`, `src/block.test.ts:571` |
| An app is handed other validators, whose keys certify that source's blocks | A reader takes a network from `networkFromGenesis` alone (`src/block.ts:548`), which refuses a file whose genesis does not hash to the chain identifier the app holds (`src/genesis.ts:106`) | The network is frozen whole, so nothing enters it later (`src/genesis.ts:113`) | `src/genesis.test.ts:94`, `src/genesis.test.ts:130` |
| A peer answers with other heights than asked, or with blocks that do not follow one another | An answer must hold the heights the node would serve for its request, as one chain (`src/block.ts:600`) | Each block's certificate is checked besides | `src/block.test.ts:670`, `src/block.test.ts:708` |
| Bytes that exhaust memory, or that two readers take for two values | A decoder refuses input over its limit before it reads, and any byte left over (`src/block.ts:750`) | A list count is held to its limit and to the bytes left before an item is read (`src/codec.ts:327`). The limits are the node's own (`src/node.generated.ts:14`) | `src/block.test.ts:182`, `src/block.test.ts:762` |
| A transaction signed for one network is replayed on another | The chain identifier is among the signed bytes (`src/tx.ts:308`) | The decoder refuses another chain's transaction as `wrong_chain`, and so does the node | `src/codec.test.ts:245`, `scripts/devnet-check.ts:193` |
| A builder writes other bytes than the node reads, or swaps two values | Each of the ten builders that build gives the bytes of the node's vector of its kind, the reference aside where the node holds it to all zero since | On a devnet the node's record of each transaction is held to what was asked | `src/build.test.ts:196`, `src/build.test.ts:315`, `scripts/devnet-check.ts:147` |
| Funds go to an address no key can sign for, where they are lost: the node takes any 32 bytes | A builder refuses such a receiver (`src/tx.ts:673`) | `sign` refuses it in a transaction made in any other way (`src/build.ts:306`). Both go by the one definition, so a fault in it passes both | `src/build.test.ts:254`, `src/client.test.ts:500` |
| Personal data reaches the chain in a reference, a commitment or a name (`H4`) | A builder gives a payment or a refund no reference but one that this process made (`src/build.ts:381`), and six kinds an all-zero one (`src/build.ts:370`). The two reserved kinds are not built (`src/build.ts:392`) | `sign` refuses text, padded values and the reserved kinds in a transaction written by hand. It cannot tell the hash of a personal value from a salted one | `src/build.test.ts:237`, `src/build.test.ts:414` |
| The enclave signs something else than the client checked | `sign` takes the domain and the bytes once, and asks for what it checked (`src/client.ts:162`) | `signTransfer` verifies the signature that comes back (`src/client.ts:282`) | `src/client.test.ts:523`, `src/client.test.ts:264` |
| What a user typed reaches a log or a count | An error that refuses an amount, a nonce, a number of blocks or a reference names the field and its rule, never the value (`src/intent.ts:32`) | A count holds a source and a code of a fixed set; any other text of a node counts as `unknown_reason` (`src/client.ts:402`) | `src/build.test.ts:283`, `src/measure.test.ts:8` |

## Defaults (S8)

- A block reader has no default network, and `decodeBlockPayload` no default chain or kinds: a call without them is refused, never read with fewer checks (`src/block.test.ts:853`).
- A client with no `chainId` signs no transfer (`src/client.test.ts:350`).
- A reference left out is all zero, the value for none.

## Risks (G5)

| Risk | What meets it, or why it stands |
|---|---|
| An app takes a builder's refusals for all of a kind's rules | The README and the builders' comment (`src/build.ts:25`) say that what depends on the chain is the node's to refuse |
| The rules of a certificate and of a block sync answer are written a second time, in TypeScript, and the node's vectors hold one certificate that verifies | The node exports no definition that the SDK could take. The tests hold both rules to certificates and answers that they make themselves, and an issue of cerebral-node asks for a vector of each rule |
| A builder refuses a reference that the payee made | The payer makes its own with `saltedReference(text)` and sends the payee the text and its salt outside the chain, as the README says |
| A reference is refused because a restart, or 65,536 newer ones, came after it (`src/tx.ts:511`) | The app makes another. The bound limits the memory that references take |
| An app loads the ES module and the CommonJS build side by side | The builders of each copy refuse the references that the other made, its block readers the networks, and it counts its own checks alone. Nothing unsafe passes, and an app that loads one of the two meets none of this |
| A peer that is behind gives a short answer, which the reader takes as it takes that of a node at its head | The README tells an app to compare the last block with its own node's height |
| Nothing published tells a developer outside the network how to get `genesis.bin` or the blocks (`B7`) | Until the network's operator publishes both, the block readers serve an app whose operator holds them. The README says where the bytes come from |
| Reading full blocks may take a phone longer than the desktop computer below | A phone's figure comes before the package's first release |
| A node of today's `holiday` writes a balance as text, which `getAccount` does not read | The README says so. The transport to that node is queue row B10 |
| The node's formats or reasons move past the pinned commit | A refresh takes the vectors and the values of a newer commit (`scripts/refresh-vectors.sh`), and a `tx_` or `block_` vector that it brings fails the tests until one reads it |
| The devnet test runs by hand, since the CI of this public repository has no checkout of cerebral-node, and the program that compares the package with the node's own code is no part of this repository | The row's pull request carries the output of a run of each |

## Effects on other layers and repositories (B3)

- Inside cerebral-sdk: new are the builders (`src/build.ts`), the blocks (`src/block.ts`), the genesis reader (`src/genesis.ts`), the input checks that the client and the builders share (`src/intent.ts`), the counts (`src/measure.ts`) and the node's values (`src/node.generated.ts`), and for those who work on the package the devnet test (`scripts/devnet-test.sh`) and the measure (`scripts/bench-checks.ts`). The client builds its transfer through `buildInstantPayment` and checks what it asks the enclave to sign.
- Apps: `CHANGELOG.md` says what they gain and what changes for them.
- cerebral-node: nothing changes. The issue on the certificate's vectors asks for vectors, and for nothing in what the node does.
- The other repositories: nothing changes. None of them names the package in its code on `holiday`.

## Versions and rollback (G9, L2)

- The package moves from `0.1.0-pre` to `0.2.0-pre` (`package.json:3`). A test holds the names of each version (`src/index.test.ts:95`), so a name added, left out or changed is a change of that list. The formats' versions stay: 2 for a transaction, a payload and a certificate.
- Deploy: an app gets the package as a release. This row makes none, and adds no workflow that would: `docs/adr/adr-001-sdk-public-distribution.md` leaves the account and the credentials to be set up apart from it.
- Rollback: an app takes `0.1.0-pre` again, whose `signTransfer` gives the same signed bytes. Both versions, built side by side, gave 1,000 random transfers the same bytes, with no reference, a random one or a salted one.

## Performance and scale (A1, A4, A5)

`npm run bench` on a desktop computer (Apple M4 Pro, Node 22.22.0):

| Work | Median of one | Runs |
|---|---|---|
| A payment built from an intent | 0.0562 ms | 17313 |
| The check before the enclave signs | 0.0548 ms | 18080 |
| One signature verified | 1.64 ms | 595 |
| A block of one payment read and verified | 8.23 ms | 122 |
| A block of 256 payments read and verified | 435 ms | 3 |

- The checks before a signature add about a tenth of a millisecond to a transfer, which waits for the enclave besides. A block costs one strict Ed25519 verification, in JavaScript, for each signature of its certificate and its payload.
- What the package holds is bounded, however long the chain: an answer has at most 64 blocks and 1,047,552 bytes, a block at most 1,048,576, the references kept are at most 65,536, and the counts' keys are a fixed set.
- Nothing here changes what a node does or how long a block takes.

## Continuity (A6)

- After a restart the package needs nothing back. A network is read again from its genesis file. A transaction that was signed is submitted again by its bytes, which the node applies once, by its nonce. One that was only built is built again, with a new reference where it had one.
- Across a network partition an app reads what its peer has, each block checked whole. A block of another chain is refused by its certificate.

## Operation (G4, L3)

- Signal: `measurements()` counts what was passed and refused, and why, at each of the six sources that `MeasuredSource` names (`src/measure.ts:22`). The SDK runs inside an app and writes no log.
- Failure shows as a count that rises: `node:` with a reason, when the node refuses what a builder made; `genesis:wrong_chain`, when an app holds another network's file; `certificate:`, when a peer serves false blocks.
- Alert: none. The app's operator reads the counts, which describe one user's activity on a phone, and sends them only where the app may.

## The interface, its definitions and its tests (G7, H7, L4)

- One definition: the node's versions, limits and reason codes that the block codec, the genesis reader, the builders and the counts go by stand in `src/node.generated.ts`, written from the node's own source by the script that copies the vectors. A transaction's version, kinds and fields stand in `src/tx.ts`, as before this row. The key check is `checkReceivingAddress`, the reference rules `madeReference` and `noReference`, and what the client and the builders ask of an input `src/intent.ts`.
- The interface is what `src/index.ts` exports. The codec of blocks without the certificate check, the lists of reasons and the check of a reference stay internal.
- `src/index.test.ts` holds every exported name, compiles every TypeScript example of the README and looks for each new name in it.
- Each encoding is held to the node's vectors, and the readers and builders to the node's own code besides. Over 120,000 random encodings, 4,500 payloads, 4,500 certificates and 15,000 intents the two give one verdict but where a rule is one side's alone by design: the SDK's own checks of a receiver and of a reference, and its refusal of a network on versions or schemes that it does not read; and the node's, on a limit of the network and on a reference in a block. Where both refuse a payload, they may name different faults of it first.

## Easy to develop and expand (L1)

- A new kind of transaction starts at its body type and its row in `src/tx.ts`. The check before signing does not compile until it names the kind's receiver and reference (`src/build.ts:335`), and the last test of `src/codec.test.ts` fails until a test reads the kind's vectors.
- A new limit of the node is a line of the script's list (`scripts/refresh-vectors.sh:37`).

## Removal (L5)

- The block readers go with `src/block.ts`, `src/genesis.ts` and their exports. The builders do not go alone, since the client's transfer and its check before signing stand on them, nor do the counts, which `src/build.ts`, `src/client.ts`, `src/genesis.ts` and `src/block.ts` call. The package leaves nothing behind on a device: what it holds is in memory.

## Continuous verification (S9)

- `.github/workflows/ci.yml` runs the typecheck, the tests and the build on every pull request and on every push to `main` and `holiday`. No test is skipped.
- One edit at a time, 1,390 breaks were made in the lines this row brings to `src/`, the tests and the generated file aside: a comparison turned, a condition forced, a number moved, a word changed, a statement, a call or an element taken out. The tests notice all but 8, each of which changes nothing that can be seen. The generated file's values are held to the node by the script's `--check`.

## Decisions (G1, G2)

Every decision of the row is in the holiday decisions log, with its alternatives and its reasons: the rows of 5, 6, 8, 9, 10, 14, 25 and 26 December that name A11. These shape what an app meets:

| Decision | Reason |
|---|---|
| A builder writes a reference only when this process made it | The hash of something personal looks like a salted one, and no check of the bytes tells them apart |
| The builders of `IdentityAttest` and `NameRegister` refuse every call | Every network refuses both kinds. No check tells an issuer's commitment from the hash of personal data, and a name is whatever a user types |
| `sign` reads each transaction before the enclave does, and signs under no other domain | One written by hand meets the check of its receiver and its reference too |
| A block is read only with a network that `networkFromGenesis` made, and an answer only with its request | A certificate proves nothing under validators taken from elsewhere, and a block at another height answers another question |
| The codec of blocks without the certificate check is not exported | A reader that skips the check would be the easier one to call |
| An error that refuses an amount, a nonce, a number of blocks or a reference does not repeat it | Messages reach logs |
| A count keeps the reason codes of the node's interface and of the SDK, and no other text | An answer of a node could otherwise put any text into an app's monitoring |

## The slices

| Slice | Branch | What it holds |
|---|---|---|
| 1 | `jules/A11-1-tests` | The failing tests of the blocks and of the genesis reader, with stubs |
| 2 | `jules/A11-2-findings` | The node's values, generated |
| 3 | `jules/A11-3-network` | A network read from its genesis file |
| 4 | `jules/A11-4-block-bytes` | A block and its payload |
| 5 | `jules/A11-5-certificate` | The commit certificate and its check |
| 6 | `jules/A11-6-readers` | The readers that return a block once it is verified |
| 7 | `jules/A11-7-references` | The references the SDK made |
| 8 | `jules/A11-8-payments` | The builders of payments, refunds, reversals and disputes |
| 9 | `jules/A11-9-debit-orders` | The builders of debit orders and of the reserved kinds, and the check before signing |
| 10 | `jules/A11-10-client` | The client that uses them |
| 11 | `jules/A11-11-vectors` | The vectors and the node's values at one commit, and the test that none is left out |
| 12 | `jules/A11-12-exports` | What an app calls, the README and the changelog |
| 13 | `jules/A11-13-devnet` | The test against a devnet |
| 14 | `jules/A11-14-record` | This record and the measure of what the checks cost |
