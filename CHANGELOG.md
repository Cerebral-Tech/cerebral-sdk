# Changelog

What each version of `@cerebral/sdk` changes for an app, newest first. Versions
follow semver, under which a version before 1.0 may change its interface
([ADR-001](./docs/adr/adr-001-sdk-public-distribution.md)). None has been
published to npm yet.

## 0.2.0-pre (unreleased)

The formats are those of cerebral-node at the commit in `vectors/SOURCE`. The
[README](./README.md) describes each name below.

### Added

- A builder for each transaction kind of cerebral-node's ADR-011, from
  `buildInstantPayment` to `buildNameRegister`, with the type of each one's
  intent and `BuilderRefusalReason`.
- `networkFromGenesis`, which reads a network from its genesis file;
  `decodeBlockResponse` and `decodeCommittedBlock`, which return a peer's blocks
  only when a quorum of that network's validators signed for them;
  `verifyCommittedBlock`, the check of a certificate alone; `encodeBlockRequest`,
  `decodeBlockRequest`, `blockHash`, the types they use, and the limits
  `MAX_FRAME_BYTES`, `MAX_BLOCKS_PER_RESPONSE` and `MAX_BLOCK_RESPONSE_BYTES`.
- `measurements` and `resetMeasurements`, the counts of what was passed and
  refused at each of the sources that `MeasuredSource` names.
- `details.index` of an error: the place in a list of what was refused.
- Accounts of scheme 1 (ECDSA P-256), which a phone keystore holds, as signer,
  receiver, payee or subject. `TxRules.enabledSchemes`, `Network.enabledSchemes`
  and the reason `not_a_p256_point` come with them.

- `GatewayClient`, a client of a public gateway that needs no enclave: a method
  for each operation of the gateway's document but `callRpc`, `pages`,
  `streamEvents` and `followBlocks`. The types of its answers stand under
  `Gateway`. The error codes `gateway_unreachable`, `gateway_error`, `bad_answer`
  and `aborted`, and `details.retryAfterMs` and `details.txId`, come with it.
- `SafeSender`, which pays through a gateway and never twice, with its
  `SendOutcome` of five cases and the count `send`. It gives a payment without a
  reference a random one. Tabs of a browser may share its store. `recover` begins a new
  record after a store was lost. Every call is then refused as `history_not_read` until
  the app has looked for each order in the history and says so with `confirmHistoryRead`. `restored` declares that a record was put back from a
  backup, which the sender cannot see. `details.unsettled` says how many payments that takes.
- `@cerebral/sdk/devnet`, a second entry for an app's tests in Node: `startDevnet`
  and `withDevnet` start a devnet of cerebral-node, give its gateway, a client and
  funded accounts, and stop it. The main entry takes in nothing of it.
- A `prepare` script, so that npm builds the package when it installs it from git.
  Before, such an install ended without an error and without a build.
- Names of accounts, for a network that takes them: `buildNameRegister` registers one,
  once it is given `HANDLE_RULE`, the text that a wallet shows first. `checkName` says
  whether an account could take a name. `getName` of `GatewayClient` looks one up and
  gives a `NameLookup` of five cases, which remembers the accounts that a person
  confirmed. `confirm` takes a `NameCheck`, what the app claims that the person did. `name` and `names` stand in the answers of an account, a transaction and
  a history of a node that gives them. `nameFromHex` reads a registration.
- `mcp/`, an MCP server for AI clients, in a package of its own that is not
  published: it reads the chain through a gateway and, when its operator turns
  that on, passes signed transactions on. `@cerebral/sdk` does not change by it.
- An observer in `mcp/`, off until its operator turns it on: eight rules name
  patterns in the chain, and three read-only tools list them and answer questions.
  It is centralised inference on a testnet, and no language model comes with it.
  One could choose the order of an answer, and code writes every sentence.
- `templates/app-tests.yml`, a workflow for GitHub Actions that an app copies. It is
  in the repository and not in the package.

### Changed

- `buildNameRegister` builds a transaction where it refused every call, and takes
  `shown`. `sign` takes a registration whose name an account can have.
- A name in place of an account is refused with the reason `name_in_place_of_account`.
- `getAccount` and `getBalance` read a balance that the node writes as a decimal
  string, and still read a number.
- An `Address` is the encoded account in hex, 66 characters at scheme 0 (`00`
  first) and 68 at scheme 1 (`01` first), as the node's interface version 5
  takes and returns it. A bare 64-character key is refused.
- `checkReceivingAddress(address, label)` reads the scheme from the address and
  no longer takes one.
- `signedTxLength` takes the number of scheme 1 accounts as a second argument,
  so it is not to be passed to `Array.prototype.map` as it is. `MAX_TX_BYTES` is
  256, the longest transaction with scheme 1 accounts.
- A transfer's `reference` must be one that `randomReference()` or
  `saltedReference(text)` made in the same process, or all zero for none. Any
  other 32 bytes are refused, as `not_opaque` or `reference_not_made`.
- `sign` reads the transaction before the enclave sees it. It refuses a reserved
  kind, a receiver no key can sign for, and a reference that reads as text or as
  a padded value or that the kind must leave all zero. Bytes that are no
  transaction, and any domain but `DomainTag.Transaction`, are refused.
- `submitTx` takes any object that holds a signed transaction's bytes in `raw`.
- A transfer of 0 or to its own signer is refused as before, now with
  `zero_amount` or `self_payment` in `details.reason`.
- An error that refuses an amount, a nonce or a number of blocks no longer
  repeats the value.

- `require` now has type declarations of its own, for `@cerebral/sdk` as for
  `@cerebral/sdk/devnet`, so a CommonJS file under `node16` or `nodenext` compiles.
  An ES module file that hands a `GatewayClient`, or another object of a class, to a
  CommonJS file now gets a type error. The two files hold two copies of the package,
  and TypeScript now sees that: a `Network` or a reference of one copy is refused by
  the other. Take the package in both by the same kind of import.

### Upgrading from 0.1.0-pre

- An app that holds 64-character addresses puts `00` in front of each, and the
  enclave returns the signer in the same form. A `SignedTransaction` stored by
  0.1.0-pre holds the old form and is refused; its `raw` still submits.
- An app that passed a scheme to `checkReceivingAddress` leaves it out.
- An app that passed a reference of its own takes one from `randomReference()`,
  or from `saltedReference(text)` and keeps the text and its salt.
- An app that had other bytes than a transaction's signed can no longer do so
  through `sign`.
- For a scheme 0 sender and receiver, and a reference the SDK made or none,
  `signTransfer` signs the same bytes as before.

## 0.1.0-pre (unreleased)

The first version: the client with its transports, its handshake with the
enclave and its events, the errors, and the codec of transactions.
