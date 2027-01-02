# @cerebral/sdk

TypeScript SDK for fintech apps building on Cerebral. Sign transactions, submit them to the chain, and follow it. Signing goes through a local enclave on the device, and private keys never leave it. Reads and payments go through the enclave or through [a public gateway](#a-public-gateway), which needs no enclave for reads.

> **Status:** pre-release (0.2.0-pre). The client, transports, transaction
> codec, builders, block readers, handshake manager, and error model are
> implemented and tested, the formats against the golden vectors of
> cerebral-node. The enclave-specific pieces (the signing and handshake `/rpc`
> methods, the `/events` framing, TLS certificate pinning, and the platform
> attestation) are wired through typed seams and marked provisional until the
> enclave IPC protocol is ratified. The gateway client is tested against a devnet
> and against recorded answers of one. Not yet published to npm. [CHANGELOG.md](./CHANGELOG.md) says
> what each version changes.

## Install

The SDK is not on npm yet. Install a commit of this repository, which npm fetches
and builds:

```bash
npm install --allow-git=root github:Cerebral-Tech/cerebral-sdk#<commit>
```

- Give the full id of a commit. A branch moves, and your lock file keeps the commit
  that it was at.
- From version 12 on npm installs nothing from git unless `allow-git` says so. Put
  `allow-git=root` into the `.npmrc` of your app, so that `npm ci` of a colleague or
  of your CI works too. Version 10 needs neither.
- npm 12 with `ignore-scripts=true` installs the SDK without its build and reports no
  error, and the first import then fails. Add `--ignore-scripts=false` to the command.
- To work on the SDK beside your app, clone this repository, run `npm ci` in it, which
  builds it, and `npm install <its folder>` in your app. That links the folder. After a
  change run `npm run build` in it.
- This was tried with npm 10, 11 and 12, and not with pnpm or yarn.

Once the SDK is on npm, `npm install @cerebral/sdk` takes the place of the command. It
comes built then and needs neither git nor `allow-git`. Your imports stay as they are.

## Usage

```typescript
import { CerebralClient } from '@cerebral/sdk';
import { myPlatformAttestation } from './attestation'; // app-supplied, see below

const cerebral = new CerebralClient({
  // The chain identifier of the network (see "Chain identifier" below).
  // Required before any transfer is signed. This value is the chain
  // identifier of the cerebral-node golden vectors' test genesis file, shown
  // for its shape only; use your network's value.
  chainId: 'd2ba91eb136386826bd87d67b8acda46ae051bd7970e007f367cc90dcd70c351',
  // Defaults point at the standard loopback enclave endpoints.
  // Supply enclaveCertFingerprint in production to pin the enclave identity.
  enclaveCertFingerprint: 'abcdef0123...',
  // Required before any signing call. Returns the platform attestation the
  // enclave verifies during the signed handshake (ADR-003).
  attestation: myPlatformAttestation,
});

// Read chain state. Reads do not need a signing capability.
const status = await cerebral.getChainStatus();
const account = await cerebral.getAccount(myAddress);
console.log('balance', account.balance, 'nonce', account.nonce);

// Sign and submit a transfer in one step. The enclave signs; the SDK never
// sees, holds, or derives the private key.
const receipt = await cerebral.transfer({
  from: myAddress,
  to: recipientAddress,
  amount: '1000000',      // smallest unit, decimal string
  nonce: account.nonce,   // must equal the sender's current nonce
});
if (!receipt.accepted) {
  // Of this copy alone. After a retry, `nonce_too_low` can mean that an earlier
  // copy went through: see "When the answer to a payment is lost".
  console.warn('not accepted:', receipt.reason);
}

// Subscribe to chain events over the WebSocket push channel.
const sub = await cerebral.subscribe('block.committed', (event) => {
  console.log('new block at height', event.height);
});

// Later, unsubscribe.
await sub.close();
```

### Addresses

An address is the encoded account in hex: a scheme byte, then the public key of
that scheme. This is what the node's interface version 5 takes and returns.

| Scheme | Key | Address |
| --- | --- | --- |
| `0`, Ed25519 | 32 bytes | 66 characters, `00` first |
| `1`, ECDSA P-256, the key a phone keystore holds | 33 bytes, compressed | 68 characters, `01` first |

A bare 64-character key is refused: put `00` in front of it. The signer, the
receiver, the payee and the subject of a transaction may each be of either
scheme. A network takes scheme 1 accounts only where its genesis file enables
scheme 1. Validator ids in a `Network` are bare 32-byte Ed25519 keys.

If you need the signed transaction before submitting it (for inspection or
batching), split the step:

```typescript
const signed = await cerebral.signTransfer({ from, to, amount: '1000000', nonce });
// signed.raw is the hex-encoded signed transaction the node accepts.
// signed.txId is its transaction id, the digest the enclave signed.
const receipt = await cerebral.submitTx(signed);
```

`signTransfer` verifies the enclave's signature for `from` over the
transaction id before it returns, and throws `signature_invalid` if it fails,
so a transaction from a misbehaving enclave is never submitted.

`raw` alone is enough to resubmit a transaction: post `{ "tx": raw }` to the
node, or pass any object with that `raw` to `submitTx`. `SignedTransaction`
holds a bigint `nonce`, which `JSON.stringify` cannot write, so store it with
`serialiseSignedTransaction` and read it back with
`deserialiseSignedTransaction`, which rebuilds every field from `raw` and
verifies its signature.

A transfer is an `InstantPayment` (kind `0x01` of cerebral-node ADR-011), final
at commit. Pass `reference` to attach a payment reference that one of these two
functions made:

```typescript
import { randomReference, saltedReference } from '@cerebral/sdk';

const reference = randomReference(); // 32 random bytes, tells payments apart
// Bind an invoice number without publishing it. Keep the salt with the text.
const { salt, reference: invoiceRef } = saltedReference('INV-2026-0042');
saltedReference(salt, 'INV-2026-0042') === invoiceRef; // true, proves it later
```

Both draw randomness from `crypto.getRandomValues`. On React Native, import a
polyfill such as `react-native-get-random-values` before the SDK.

All zero counts as no reference. Any other 32 bytes are refused, as `not_opaque`
when they read as text or as a padded value and as `reference_not_made`
otherwise. A block is public and permanent, and 32 bytes made elsewhere may be
the hash of something personal, which no check can tell from a salted one. The
SDK knows the last 65,536 references it made, until the process ends. One that you
stored is refused after a restart, so draw a new one for a transfer that was not
signed before it. A `SafeSender` keeps the reference of a payment for you:
[see there](#a-reference-for-a-payment). To let the payee match the payment, send them
the text and its salt outside the chain.

### Other kinds of transaction

A builder checks an app's values and returns the unsigned transaction of its
kind. The enclave signs its bytes, and `submitTx` takes the signed ones:

```typescript
import {
  DomainTag,
  buildMandateCreate,
  bytesToHex,
  encodeSignedTx,
  encodeTransaction,
  transactionId,
  verifySignedTx,
} from '@cerebral/sdk';

const tx = buildMandateCreate(chainId, {
  from: payer,
  payee,
  capPerPeriod: '500000', // the most the payee may collect in one period
  periodBlocks: 1000,
  termBlocks: 12000, // the mandate expires this many blocks after it commits
  nonce,
});
const { signature } = await cerebral.sign({
  domain: DomainTag.Transaction,
  bytes: bytesToHex(encodeTransaction(tx)),
});
const signed = { tx, signature };
if (!verifySignedTx(signed)) {
  throw new Error('The enclave holds another key than the payer.');
}
const receipt = await cerebral.submitTx({ raw: bytesToHex(encodeSignedTx(signed)) });
const mandateId = transactionId(tx); // what the payee collects under
```

Every intent holds the account that signs and its nonce (`SignerIntent`), and
what the kind needs:

| Builder | Takes | What it makes | Signed by |
| --- | --- | --- | --- |
| `buildInstantPayment` | `TransferIntent` | a payment, final at commit; `signTransfer` uses it | the payer |
| `buildRefund` | `RefundIntent` | a payment back to an earlier payer | who received that payment |
| `buildProtectedPayment` | `ProtectedPaymentIntent` | a payment held for `windowBlocks` blocks, which the payer can ask back | the payer |
| `buildReversalRequest` | `ReversalRequestIntent` | asks a held payment back | its payer |
| `buildReversalAccept` | `ReversalAcceptIntent` | gives a held payment back | its receiver |
| `buildReversalRefuse` | `ReversalRefuseIntent` | refuses to, which leaves the payment to the arbiter | its receiver |
| `buildDisputeResolve` | `DisputeResolveIntent` | shares out a disputed payment | the network's arbiter |
| `buildMandateCreate` | `MandateCreateIntent` | a debit order: lets `payee` collect up to a cap in each period | the payer |
| `buildMandateCollect` | `MandateCollectIntent` | collects under a mandate | the payee |
| `buildMandateCancel` | `MandateCancelIntent` | ends a mandate | the payer |
| `buildNameRegister` | `NameRegisterIntent` | gives the account a public and permanent [name](#names-in-place-of-hexadecimal-addresses) | the account |
| `buildIdentityAttest` | `IdentityAttestIntent` | nothing yet: the kind is reserved, and the builder refuses every call (`kind_not_enabled`) | |

A builder refuses what the node refuses without reading the chain, with the
node's reason code in `details.reason` (`BuilderRefusalReason`): an amount or a
cap of 0 (`zero_amount`), a payment or a mandate to its own signer
(`self_payment`, `self_mandate`), a window, a period or a term of 0 blocks
(`window_out_of_range`, `period_out_of_range`, `term_out_of_range`), and a
`reference` other than all zero on a kind that takes none (`reference_not_zero`,
for each `NoReferenceIntent`): only `buildInstantPayment` and `buildRefund` take
one. What depends on the chain, such as a balance, a held payment or a limit of
the network, stays the node's to refuse.

Four checks are the SDK's own: the one on references above, two on
[names](#names-in-place-of-hexadecimal-addresses), and one that refuses
a receiver no key can sign for, since funds paid there are lost. It is the check
of `checkReceivingAddress`, which reads the scheme from the address: a scheme 0
key is refused as `not_a_point`, `non_canonical` or `small_order`, and a scheme 1
key that is no point of P-256 as `not_a_p256_point`.

`sign` checks a transaction written by hand too, before the enclave sees it. It
refuses bytes that are no transaction, a reserved kind, a name that no account can take, a receiver no key can
sign for, and a reference that reads as text or as a padded value or that the
kind must leave all zero. It signs under no domain but `DomainTag.Transaction`
(`unknown_domain`).

### Chain identifier

Every transaction binds the chain identifier of the network it is for, so a
transaction signed for one network is refused on another with `wrong_chain`.
The chain identifier is the hash of the network's genesis file under
`cerebral:genesis:v1`, 32 bytes. `cerebral-validator genesis build` prints it
when the operator builds the file, and the node prints it at start. Reads work
without it; `signTransfer` and `transfer` fail with `invalid_argument` until it
is set, and an all-zero value is refused as a placeholder.

Configure the value the network operator publishes. Nodes that report
`chain_id` in `GET /v1/chain/status` also let the client read it:

```typescript
import { CerebralClient } from '@cerebral/sdk';

// Read it from the node (fails if the node does not report it).
const chainId = await new CerebralClient().getChainId();

// Or build a client for the node's chain. With chainId configured, the
// node must report the same value, which catches a wrong endpoint.
const cerebral = await CerebralClient.fromNode({ chainId: configuredChainId, attestation });
```

Prefer a configured value in production: a client built from the node alone
signs for whatever network that endpoint reports.

### Enclave signing contract

The enclave signs the digest `SHA-256(utf8(tag) || 0x00 || bytes)` under the
scheme of the signing account, and does not sign `tag || bytes` directly. For a
transaction the tag is `cerebral:tx:v2` and the digest is the transaction id,
the input the node verifies. Either signature is 64 bytes.

| Account | Signature over the 32-byte digest |
| --- | --- |
| Scheme 0 | pure Ed25519 (RFC 8032), the digest being the message. Not Ed25519ph |
| Scheme 1 | ECDSA P-256 with SHA-256, the digest being the message: `SHA256withECDSA` on Android, `.ecdsaSignatureMessageX962SHA256` on iOS. `r` then `s`, each 32 bytes big-endian, with `s` at most half the group order |

A keystore returns a DER signature with either `s`, so the enclave converts it
and replaces a high `s` with the group order less `s`.

### Platform attestation

The enclave verifies the calling app's platform identity before it will sign
(see the trust model below). The host app supplies that attestation through an
`AttestationProvider`:

```typescript
import type { AttestationProvider, AppAttestation } from '@cerebral/sdk';

export const myPlatformAttestation: AttestationProvider = {
  async getAttestation(challenge): Promise<AppAttestation> {
    // Android: request a Play Integrity token bound to `challenge`.
    // iOS: produce an App Attest assertion bound to `challenge`.
    return { platform: 'android', payload: await requestPlayIntegrityToken(challenge) };
  },
};
```

Without a provider, reads still work, but any signing call fails with a
`platform_unsupported` error that names the missing piece.

### Errors

Every failure is a `CerebralError` carrying a stable `code`. Branch on the code
rather than the message:

```typescript
import { CerebralError, CerebralErrorCode } from '@cerebral/sdk';

try {
  await cerebral.getChainStatus();
} catch (error) {
  if (CerebralError.is(error) && error.code === CerebralErrorCode.EnclaveUnreachable) {
    // prompt the user to confirm the Cerebral enclave is installed and running
  }
}
```

`signature_invalid` means the enclave broke its signing contract (the SDK
refused its signature) or the node refused a submitted signature. Retrying
with the same enclave does not help.

Messages reach logs. One that refuses an amount, a nonce, a number of blocks or
a reference names the field and its rule, and never the value.

### When the answer to a payment is lost

`SafeSender` ([below](#pay-through-it-and-never-twice)) does all of this for an
app that pays through a gateway. This section is for one that sends in another way.

A payment can reach the network although `submitTx` or `transfer` threw. A
timeout, a broken connection or an error of a server on the way says nothing
about the payment, and a payment signed anew at the next nonce would be a
second one. Sign first, keep what was signed, and look before you act:

```typescript
const signed = await cerebral.signTransfer({ from, to, amount: '1000000', nonce });
await keep(signed.txId, signed.raw); // your own storage, before it is sent
try {
  const receipt = await cerebral.submitTx(signed);
  // accepted: true means that the node holds it, not that a block does.
} catch {
  // Not known. Ask the node for GET /v1/tx/<txId>, and send signed.raw again
  // while it is not found.
}
```

- `GET /v1/tx/<txId>` answers 200 once a block holds the payment, and 404
  `tx_not_found` until then. Any other answer, such as a 429 or a 503, says
  nothing about it.
- To try again, send the same `raw`. A nonce is used once, so the network takes
  that payment one time at most. A refusal of a copy sent again, such as
  `insufficient_balance`, does not mean that the payment failed, since an
  earlier copy can still go through.
- A node drops a payment that no block took after about 5 minutes. Another node
  may hold it for longer, so it can still go through after that.
- To replace a payment, sign the new one at the same nonce. Only one of the two
  can go through, and it may be the first. So keep the `txId` and the `raw` of
  every payment you signed at that nonce.
- The reason `nonce_too_low` means that the nonce is used, perhaps by one of
  yours. After that answer, and not before it, read the account at the same
  node, and then look up every `txId` that you keep for the nonce. Sign the
  payment at a later nonce only when the account's nonce is above the old one
  and each `txId` answers `tx_not_found`. While the account's nonce is not above
  it, the node that answers is behind the network, and nothing is known yet.

### Blocks from a peer

A block that a peer sends counts for nothing until the network's validators
vouch for it. The SDK reads a network's validators from its genesis file and
returns a block only once validators with more than two thirds of the trust have
signed for it, or more than two thirds of the validators where none holds any
trust. A node makes the same check before it takes a block from a peer:

```typescript
import { decodeBlockResponse, encodeBlockRequest, networkFromGenesis } from '@cerebral/sdk';

// The network's genesis.bin. Its genesis must hash to chainId, or this throws.
const network = networkFromGenesis(genesisBin, chainId);
const request = { fromHeight: 1n, toHeight: 64n };
const answer = await askPeer(encodeBlockRequest(request)); // app-supplied, see below
const { blocks } = decodeBlockResponse(answer, network, request);
for (const { block, payload } of blocks) {
  console.log('block', block.height, 'holds', payload.transactions.length, 'transactions');
}
```

A `Network` holds the chain identifier, the validators (each a `Validator`), and
the kinds and the key schemes that the genesis file enables. A `BlockRequest` asks for a range of
heights, both ends included. In the `VerifiedBlockResponse`, each `VerifiedBlock`
is a `CommittedBlock` (the `Block`, and its `CommitCertificate` with a
`CertificateSigner` for each signature it holds) and its decoded `BlockPayload`.

One block that fails refuses the whole answer. `decodeCommittedBlock` reads a
single block the same way, and `verifyCommittedBlock` checks the certificate of
one that is decoded already, not its payload. All three take a network from
`networkFromGenesis` alone (`network_not_from_genesis`).

| `details.reason` | What is wrong |
| --- | --- |
| `bad_genesis_encoding`, `unsupported_network`, `wrong_chain` | the genesis file: its bytes, a version or key scheme this SDK does not read, or the chain it is for |
| `bad_block_encoding` | the bytes, by the rules of the node's own decoder |
| `response_mismatch`, `parent_mismatch` | a block at a height that its place in the answer does not have, or one that does not follow the block before it |
| `wrong_chain`, `wrong_height`, `wrong_digest`, `unknown_signer`, `bad_signature`, `no_quorum` | the certificate (`CertificateRefusalReason`) |
| `payload_mismatch` | the payload names another height or parent than its block |
| a transaction's own reason, with its place in `details.index` | a transaction in the payload |

What the transactions do and the state they lead to stay the node's to judge.
An answer with fewer blocks than asked for, or none, is no error: a node at the
head of its chain gives one, and so does a peer that is behind. Compare the last
block with the `height` that `getChainStatus` reads from your own node.

cerebral-node gives these bytes to the peers it has verified, over its
peer-to-peer protocol `/cer/block-sync/1`. No HTTP route gives them, nor
`genesis.bin`: `GET /v1/blocks/:height` answers a summary. So an app reads
blocks through a peer that its operator runs, and takes the genesis file from
the network's operator. `MAX_BLOCKS_PER_RESPONSE`, `MAX_BLOCK_RESPONSE_BYTES`
and `MAX_FRAME_BYTES` (one block) bound what such a peer passes on, and
`decodeBlockRequest` reads what it is asked. `blockHash` gives the hash by which
the next block names a block as its parent.

### Counts

`measurements` returns how often each of the checks below passed, and how often
it refused and why, since the package was loaded or `resetMeasurements` was called:

```typescript
import { measurements, resetMeasurements } from '@cerebral/sdk';

console.log(measurements()); // { 'builder:ok': 12, 'node:accepted': 11, 'node:nonce_too_low': 1, 'signing:ok': 12 }
resetMeasurements();
```

A count's key is its source (`MeasuredSource`) and its outcome. The sources are
the builders (`builder`), the check in `sign` (`signing`), the node's answer to
`submitTx` or `submitTransaction` (`node`), what a call of `SafeSender` ended
with (`send`), and `networkFromGenesis`, the block readers and the certificate
check (`genesis`, `block`, `certificate`). A rise in a refusal can
show a fault in operation, such as a genesis file of another network. A reason
that the node's interface does not define is counted as `unknown_reason`.

A count holds no address, amount or other value. In an app on a phone the counts
still describe one user's activity, so send them only where the app may send
that, and as totals over its users where it can.

## A public gateway

A gateway serves the chain to anyone over HTTPS. `GatewayClient` speaks to it,
and holds no key and signs nothing.

| | Reads the chain | Signs | Sends |
| --- | --- | --- | --- |
| `GatewayClient` | yes, with no enclave | no | bytes that were signed elsewhere |
| `CerebralClient` | through the enclave | asks the enclave | through the enclave |
| `SafeSender` | through a `GatewayClient` | asks its `signer`, such as a `CerebralClient` | through the `GatewayClient`, never twice |

```typescript
import { CerebralError, GatewayClient, isKnownReason } from '@cerebral/sdk';

const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', chainId });
const { balance, nonce } = await gateway.getAccount(myAddress); // balance is a decimal string
for await (const { items } of gateway.pages((cursor) => gateway.getAccountHistory(myAddress, { cursor }))) {
  console.log(items.length, 'entries of the history');
}
try {
  await gateway.getMandate('ab'.repeat(32));
} catch (error) {
  if (CerebralError.is(error) && error.details?.reason === 'mandate_not_found') {
    // The reasons an app can meet are of the type KnownReason. isKnownReason tells a new one.
    console.log(isKnownReason(error.details.reason), 'no such mandate');
  }
}
```

- The methods have the names of the operations in the gateway's OpenAPI document,
  a copy of which is in [`contract/`](./contract/). The types of the answers stand
  under `Gateway`, for example `Gateway.AccountState`. Amounts are decimal strings.
- A new kind of transaction or event comes as `unknown`, with what was `sent`. A
  new state or reason comes as its text.
- A read is tried again after a fault that may pass, and waits as long as the
  gateway asks. A submit and `fundAccount`, the faucet of a test network, are not.
- Every call takes a `signal` (`CallOptions`), and a list a `limit` and a `cursor`
  (`PageOptions`).
- `GatewayClientOptions` also takes a `network` of `networkFromGenesis`, to which
  the chain's parameters are then held, and a `fetch` of your own: a
  `GatewayFetch`, which takes a `GatewayRequest` and gives a `GatewayResponse`.
  It must not repeat a POST by itself.

An error has the code `gateway_unreachable` or `timeout` when no answer came,
`gateway_error` for a refusal, `bad_answer` for an answer that is not of the
contract or fails a check, and `aborted` when the app ended the call.

### Pay through it, and never twice

An answer can get lost although the payment went through. An app that takes that
for a failure and signs again pays twice. `SafeSender` stores what was signed
before it is sent, looks a payment up when in doubt, and sends the same bytes
again:

```typescript
import { SafeSender, buildInstantPayment } from '@cerebral/sdk';

const sender = new SafeSender({
  gateway,
  chainId, // from the network's operator
  from: myAddress,
  signer: cerebral, // the enclave signs
  store: storage, // localStorage, React Native's AsyncStorage, or your own
});

const outcome = await sender.send('order-42', (slot) =>
  buildInstantPayment(chainId, { ...slot, to: recipientAddress, amount: '1000000' }),
);
outcome.match({
  committed: ({ txId, height }) => show(`paid by ${txId} in block ${height}`),
  unknown: ({ reason }) => show(`pending ${reason ?? ''}`), // it may still be paid: call resume, and pay in no other way
  refused: ({ reason }) => show(`this payment is not possible: ${reason}`), // correct it: forget the name, then send
  cannotCommit: () => show('not paid: pay again?'), // yes: send with the same name
  replaced: ({ paid }) => show(`not paid as ordered: a ${paid.type} was made in its place`), // see what is still owed
});
```

An outcome (`SendOutcome`) opens only through `match`, with a function for each
case (`OutcomeCases`). Leaving one out does not compile.

| Case | What it means | What to do |
| --- | --- | --- |
| `committed` (`CommittedPayment`) | A block holds the payment as the name was first asked to make it. Final | Deliver |
| `unknown` (`UnknownPayment`) | It may be paid now or later | Show it as pending, with its `reason`, and call `resume` |
| `refused` (`RefusedPayment`) | No node of the network can ever take it as it is, for example an amount of zero, a payment to oneself, or a name that another account took first (`name_taken`). Nothing was paid, and no fee | Leave it, or correct it: `forget` the name, then `send` the corrected payment with it |
| `cannotCommit` (`SentPayment`) | Another transaction used its nonce, and no copy is on the chain. Nothing was paid | Call `send` with the same name, which signs it at a new nonce. To pay something else instead, `forget` the name first. If that fails as `not_over`, the payment may have gone through after all: `resume` it |
| `replaced` (`ReplacedPayment`) | A block holds what you signed with `replace`, and `paid` says what that was. The payment itself can no longer be made | The order is not paid as it was asked. Compare the receiver, the amount and the reference of `paid` with the order. The receiver has that amount and no more. If something is still owed, pay at most the difference, under a new name |

What depends on the state of a node, such as `insufficient_balance` or a limit of
a mandate, is `unknown` with that `reason`. One node judged by what it knew then,
and another may hold a copy that still goes through. Show the reason, and when it
is mended call `resume`.

A payment that stays `unknown` has one way out, and `replace` is for that alone. It
signs another payment at the same nonce, one that goes through, such as a small
one to another account of your own. Then wait until one of the two is in a block,
which gives `replaced` or `committed`. Until then the first may still be paid, so
do not tell the customer that it failed, and do not take the money in another way. For a payment of which nothing is out,
`replace` fails with the reason `nothing_to_replace`, and its message names the way on.

- The replacement needs balance too, for its amount and its fee. If the account
  holds less than that, fund it first. Then `resume` may already be enough.
- A payment waits for the one at the nonce before it. If that one is `unknown`,
  `resume` it or `replace` it. If nothing is left at that nonce, make any new
  payment: it takes the free nonce, and the ones behind it go on. That is so after
  a `refused` payment, and after one that was stored and never sent, which you can
  also `send` again.

When the app starts, go on with what was sent and is in doubt. An order for which
you have no outcome at all may have been stored and not sent: call `send` for it
again. If any of these calls fails as `store_lost`, `store_unreadable` or
`history_not_read`, stop there and go to [the steps for a lost
store](#when-the-store-is-lost).

```typescript
for (const name of await sender.unfinished()) {
  const outcome = await sender.resume(name); // signs nothing
  console.log(name, JSON.stringify(outcome));
}
```

- The name stands for one payment. `send` with the same name never makes a
  second one, however often it is called. Take an order number, and store it
  before you pay.
- `send` fails with an error only while nothing new has been sent. After that it
  always gives an outcome. Six errors do not tell what became of a payment that was
  sent before, and say so. Never take one for a failed payment:
  - `name_in_use`: the name stands for another payment. `resume` tells what became of
    that one.
  - the code `aborted`: your `signal` ended the call before it had looked. `resume`.
  - `lock_refused`: the browser gave no lock, or its database no answer. `resume` fails
    in the same way until it does. Try again later, and see the browser tabs below.
  - `store_unreadable` and `store_lost`: the record is damaged, or it is gone or old.
    Every call fails until you [recover the store](#when-the-store-is-lost).
  - `history_not_read`: the store was recovered, and the app has not yet
    [looked for each order in the history](#when-the-store-is-lost).
- The reason `time_up` in an unknown outcome means that the call ran out of `waitMs`
  before it had learned more, and `aborted` that your `signal` ended it. `resume` in
  both cases.
- What was not stored for certain (`not_stored`) is not sent later by itself.
- Pass a `signal`, and end the call when the person walks away. A signer that never
  answers holds up every other payment of the account until then. A store that never
  answers does so until the app is closed.
- The builder (`TransactionBuilder`) may make any kind of transaction, for the
  account and the nonce it is given. It must make the same payment each time.
- Give no `reference` unless you need one of your own. See
  [below](#a-reference-for-a-payment).
- What a builder throws, `send` throws, while nothing of the payment may have left.
  Once something may have, `send` goes on with what is stored.
- When the gateway serves another network than `chainId`, for example a test network
  that was started afresh, a payment stays `unknown` with the reason `wrong_chain`.
  Nothing is sent or signed there. That network can tell nothing of the payment.
- One transaction belongs to one name. Two orders of one amount to one receiver
  would be the same transaction, so the reference sets them apart. A kind that takes
  none is signed at the next nonce when another name has that very transaction.
- The same payment means the same kind, receiver, amount and reference, and for a
  mandate the same terms. What `replace` signs is `replaced` when any of them differs.
- Once a payment may have left, `replace` answers `unknown` with the reason when the
  store fails or a person does not approve (`not_signed`).
- `replace` signs another transaction at the same nonce. Only one of the two can
  commit, and it may be the first: `txId` says which. While a node holds the first
  it refuses the second as `duplicate_slot`, and it drops the first after some minutes.
- When a user signs out, spare the entries of the store whose names begin with
  `cerebral-sends:`. They hold what may still commit.
- The payment can stay `unknown` for some minutes, although nothing is wrong.
- `SafeSenderOptions` and `SendOptions` set how long a call waits. A `signer` is
  anything with the `sign` of a `CerebralClient` (`TransactionSigner`).

That no payment is made twice rests on three things which the SDK cannot check:

- **The gateway is one honest node, and always the same one.** This is a promise of
  the gateway's operator. An address that leads each request to another node at
  random is not supported. The proof that a payment cannot commit takes two answers
  of one node: that the nonce is used, and that it knows none of the copies. From two
  nodes, one of them behind, the two answers prove nothing. An app that cannot rely
  on that promise shows `cannotCommit` to a person before it pays again.
- **The store keeps what it has read back.** `SendStore` is `localStorage`,
  `AsyncStorage` or your own. One that can lose a confirmed write, for example in a
  power cut, can forget that a payment was sent.
- **One running app uses the store at a time.** Browser tabs may share a
  `localStorage`: they wait for each other by `navigator.locks`, and tell each other
  what was written last through the browser's `indexedDB`, since a tab can read an old
  `localStorage` even when its turn has come. Two tabs of Chromium 145 were tested, and
  no other browser. Of 900 orders each was paid once there, and without the locks 21
  of 90 were paid twice. The old read is rare, and no order met one. It was counted
  apart from any payment, in four runs of 50,000 steps. Without the number in the
  database a count in the store lost 2, 10, 34 and 36. With it none was lost: an old
  read came up 3 times, never, 57 and 20 times, and was caught each time.
  Where a browser refuses either, as on a page in a sandbox,
  or has locks and no database, the call fails with `lock_refused`. With
  `withoutLocks` you see to it yourself that one tab pays. A browser that has no
  `navigator.locks` at all gives no error, and there, as for two programs over one
  store, each can overwrite the other.

#### A reference for a payment

Give an instant payment or a refund no `reference`. The sender then draws a random one,
keeps it with the payment and uses it each time the payment is signed again, also after
a restart. `getTransaction` shows it once a block holds the payment.

You need one of your own only where the payee is to match the payment by a text, such as
an invoice number:

1. Call `saltedReference(text)` once for the order, before the first `send`. Store the
   salt and the reference with the order, and send the payee the text and the salt.
2. Have the builder give that reference each time. One that draws a new one each time
   makes another payment each time: `send` then fails with `name_in_use`, and `replace`
   ends as `replaced`.
3. After a restart `send` takes the stored reference where the sender's store holds the
   payment of that name. Where it does not, because the app ended before the payment was
   signed or because you called `forget`, `send` fails with `reference_not_made`. Then
   call `saltedReference(text)` anew, store the new salt and reference in place of the old,
   and call `send` again. If the store itself may have been lost, do
   [what follows from that](#when-the-store-is-lost) first.

#### When the store is lost

A store that was cleared, that lost its last writes or that is damaged no longer says
what was sent. A lost payment may wait in a node and still commit. The sender can
tell in two cases only:

- The record does not read: every call fails with `store_unreadable`.
- The browser's database outlived the record: every call fails with `store_lost`.

In every other case the account looks like one that has never paid, or has not paid
since, and **the sender pays without a warning**. "Clear site data", and a browser that makes room, remove
`localStorage` and the database together. Node and React Native have no such database.
So an app that knows or suspects that its store was cleared calls `recover` before it
sends anything, for example when it holds no order of an account whose nonce
(`getAccount`) is above 0.

```typescript
import { buildInstantPayment, CerebralError } from '@cerebral/sdk';

const { settledBelow, lost } = await sender.recover().catch(async (error: unknown) => {
  // Without settle it spends nothing. Where payments are needed it fails as not_settled and says how many.
  if (!CerebralError.is(error) || error.details?.unsettled === undefined) throw error;
  await askToSpend(error.details.unsettled);
  return sender.recover({
    // A small payment to another account of your own, never one that somebody is owed.
    settle: (slot) => buildInstantPayment(chainId, { ...slot, to: ownOtherAddress, amount: '1' }),
  });
});
await lookForEveryOrder(lost); // in the history, and note in your own records which are paid
await sender.confirmHistoryRead(settledBelow);
```

1. Send nothing yet. Where the sender cannot tell that the store is lost, **stop
   whatever sends by itself**, above all your start-up routine. The history does not
   help yet: it shows what has committed, and not what still may.
2. Call `recover`. A lost copy can commit only while its nonce is unused, so this uses
   up every nonce at which one may have left. At each, either the lost payment commits
   or that of `settle`. In a browser its database knows how many there are, often
   none. Elsewhere it takes 16, one for each nonce that a node may hold ahead, also
   for an account that has never paid. Each needs a signature, a fee and a block. If
   it fails as `not_settled` or is ended, call it again: it goes on to the same nonce.
   An account that cannot pay for these payments can send nothing until it is funded.
3. Read `getAccountHistory` of the account, with `pages`, from the same gateway, back
   to the last order you are sure of. Look for **every** order since then. `lost` names
   those that the old record still told of, and there may have been more. An order
   that is there is paid. One that is not can never be paid by a lost copy any more.
   Tell them apart by receiver, amount and the `reference` you
   gave. Where two orders are alike and had none, count them. A name proves nothing:
   an order that was refused, forgotten and corrected may be there with another amount.
4. Look for mandates and protected payments in the same way. A lost one may be the
   copy that committed, and it is then in force: the payee can debit you, or the amount
   is held. Cancel or reverse the ones you do not want.
5. Note in your own records which orders are paid. From the next step on the sender
   takes every name as a new one, and only those records keep a paid order from being
   paid again. In a browser keep them on your server or in `indexedDB`: another tab may
   not see yet what one wrote to `localStorage`.
6. Call `confirmHistoryRead(settledBelow)`. With it you declare that you have done
   steps 3 to 5. Now pay what is missing, and start your routine again.

The app may be ended at any of these steps. What it finds at its next start:

| Ended | Every other call fails with | Go on with |
|---|---|---|
| Before `recover` has begun to pay | `store_lost` or `store_unreadable`, where the sender can tell. Elsewhere nothing fails, so note your suspicion in your own records until then | Step 1 |
| While `recover` pays | `store_lost` | Step 2, to the same nonce |
| After `recover`, before `confirmHistoryRead` | `history_not_read`, in every tab | Step 2. It gives the same answer and spends nothing. Then step 3 |
| After `confirmHistoryRead` | Nothing | Your start-up routine, for the orders that you have not noted as paid |

`recover` fails as `nothing_lost` for a record that reads and is the last one that the
sender knows of, and never touches it. **That is no proof that nothing was lost.** A new
record counts as the last one too, so call `recover` before the first payment after a
clear: later it can no longer tell that something was lost. And so does [a record that
was put back from an old copy](#when-the-store-was-put-back-from-a-backup). A damaged record is kept aside under a name
with `:lost:` if the store has room, for whoever looks into it. The sender never reads
it, so you may remove it. The same
`store_lost` comes when a second tab uses a store of its own, such as
`sessionStorage`: give it the store that the first one has, and recover nothing.
A call that still runs when the record goes sends nothing more, and only looks.
`RecoverOptions` and `RecoveredStore` are the types of `recover`.

#### When the store was put back from a backup

A backup that is restored, a new phone set up from the old one's backup, a virtual
machine set back to a snapshot, a data folder copied from elsewhere: each puts back a
record that reads well and knows nothing of the payments made after the copy. The
sender cannot see that. It pays such an order again, and `recover` alone fails as
`nothing_lost`. Your own records are often as old, so they give no warning either. If
you know or suspect that this has happened, say so before anything is sent:

```typescript
import { buildInstantPayment } from '@cerebral/sdk';

const { settledBelow, lost } = await sender.recover({
  restored: 'the backup of 30 December, put back on 31 December at 14:05',
  settle: (slot) => buildInstantPayment(chainId, { ...slot, to: ownOtherAddress, amount: '1' }),
});
await lookForEveryOrder(lost); // in the history, and note in your own records which are paid
await sender.confirmHistoryRead(settledBelow);
```

The record is then recovered like a lost one, by the six steps above. It takes 16
payments, or more where the record or the browser's database knows of a higher nonce.
Without `settle` it says how many, and changes nothing.

- `restored` is a text of your own for this one time that the store was put back. Note
  it before you begin, and send nothing while the note stands. Pass the same text until
  `confirmHistoryRead` has ended, also after a restart of the program: the recovery then
  goes on and does not begin again. Then remove the note.
- **Take a new text after every restore, also when a note still stands.** A note that
  came back with the copy belongs to an earlier restore. With its text, `recover` can
  give the old answer and settle nothing, and an order can then be paid twice. Keep the
  note where a restore does not bring it back, if you can.
- Stop every program and close every tab that pays from the account before you begin,
  and start them again afterwards. After a virtual machine was set back, restart the
  program too: calls that were in its memory go on, and can send before you have said
  anything.
- Never write it into your start-up routine as a fixed text. Each start would make the
  payments again.
- `recovery_begun` means that the record holds a recovery that began without this text,
  and nothing was changed. The copy may have been made in the middle of one. End that
  one with `recover` without `restored` and `confirmHistoryRead`, send nothing, and then
  call `recover` with `restored` again.
- For a record that was up to date after all, this costs the payments and nothing else.

**Two devices that pay from one account** are another matter, and no recovery makes them
safe. When a second phone is set up from the backup of the first and both stay in use,
each has a record that lacks what the other sends, from then on. Each can pay an order
that the other has paid, also right after a recovery. Use one of them: stop the first for
good, and then call `recover` with `restored` on the second. Or give each an account of
its own.

Bytes that another program signed and keeps go through
`gateway.submitTransaction(raw)`, whose `SubmitAnswer` speaks of that one copy
alone. Its reasons are of the type `KnownSubmitReason`.

### Names in place of hexadecimal addresses

An account can take a name, such as `corner-shop`, and a payer can look it up. The
network decides whether it takes names: 64 is then in `enabledKinds` of
`getChainParams`. A devnet does. The rules are proposed, and no testnet takes names yet.

**A name is public and permanent, and it leads to every payment of the account, past
and future.** Nobody can change or remove it. It must never be a legal name, a birth
date, a phone number or an identity number, nor the name or brand of someone else. No check can tell a person's name from a handle, so the person must
read the rule before they choose. The builder asks for the rule. A registration that
you write by hand is signed with no word of it.

```typescript
import { HANDLE_RULE, buildNameRegister, checkName } from '@cerebral/sdk';

show(HANDLE_RULE); // in the person's own language, before the button
checkName(handle); // throws with a reason (NameRefusalReason) when no account can take it
const outcome = await sender.send('my handle', (slot) =>
  buildNameRegister(chainId, { ...slot, name: handle, shown: HANDLE_RULE }),
);
```

A name has 1 to 32 characters of `a` to `z`, `0` to `9` and the hyphen, a letter
first and at most four digits. Hyphens do not count, `0` reads as `o` and `1` as `l`,
so `c0rnershop` is taken once `corner-shop` is. The outcome is `refused` with
`name_taken` when another account was first, or `account_has_name` when this account
has one. No fee is paid. To try another handle after `name_taken`, `forget` the name
of the send and `send` again. Before you tell the person that they have no name, read
`name` of `getAccount` some blocks later: a gateway can be wrong, and a copy that waits
at another node can still commit. After `account_has_name`, read `name` of `getAccount` first.

A payer looks a name up and pays the account:

```typescript
const payee = await gateway.getName('corner-shop', storage);
const account = await payee.match<string | undefined | Promise<string | undefined>>({
  known: ({ account }) => account, // the person checked it before
  first: async ({ name, accountToCheck, warnings, confirm }) => {
    // Show each warning, and have the person compare the whole account with the payee.
    const comparedWithPayee = await personHasChecked(name, accountToCheck, warnings); // 'in_person', 'channel_known_before' or undefined
    return comparedWithPayee && confirm({ comparedWithPayee, warningsShown: warnings });
  },
  changed: () => show('This name leads to another account than before. Pay nobody.'),
  free: ({ lookAlike }) => show(lookAlike ? `Nobody has this name. Careful: ${lookAlike.registered} looks the same.` : 'Nobody has this name.'),
  noNames: () => show('This network has no names.'),
});
```

The result (`NameLookup`) opens only through `match`, with a function for each case
(`NameCases`). A builder refuses a name in place of an account
(`name_in_place_of_account`): a payment is signed for the account that the person saw.

- **`first` is the case that matters.** Anybody can take the name of a shop or a bank.
  `confirm` keeps the account with the name, so that the person is asked once. It takes
  what your app claims (`NameCheck`): how the account was compared, and which warnings
  were shown. A channel counts when the person had it before and it did not bring them
  the name. The e-mail with the name in it does not.
- **Compare the whole account**, best by a scan. Never ask for its last characters: a
  stranger can make an account that ends the same.
- **Show each warning** (`NameWarning`): `recent`, registered less than seven days ago;
  `seen_free`, this device saw the name free before, and whoever saw that lookup may
  have taken it; `looks_like_one_you_know`, such as `rnodern-bank` after `modern-bank`;
  `close_to_one_you_know`, such as `corner-shop-pay` after `corner-shop`. The last one
  compares names from six letters on.
- **`lookAlike` is a warning** and never "did you mean". It may be the stranger.
- **The store** is the second argument, `localStorage` or one like it. It keeps which
  names were confirmed and which were free, so it tells whom this person looked up.
  Without its record each name is a `first` again. A damaged record is an error
  (`names_unreadable`), since a changed account would else pass for a new one.
- **A confirmed name proves some lies.** No two names read the same and none is removed.
  An answer that says otherwise is `changed` for the name itself, and for another name
  the error `bad_answer` with the reason `contradicts_confirmed_name`.
- **No answer has a proof.** A gateway can give a false account at the first lookup, and
  only the payee can tell. Before a large payment ask a second gateway too.
- **A lookup tells the gateway** who is about to pay whom. An account that your app keeps
  from an earlier payment needs none.

Beside accounts, `getAccount`, `getTransaction` and `getAccountHistory` give the names
that they have now, in `name` and `names`. An older node gives neither. Show such a
name with a sign that no name can hold, such as `@`, beside the account and never in
place of it. `nameFromHex` reads the name in the bytes of a registration.

### Follow the chain

```typescript
for await (const block of gateway.followBlocks({ after: lastHeight, afterHash: lastHash, signal: leaving.signal })) {
  await dealWith(block.txIds, block.height); // and store block.height and block.hash
}
```

`followBlocks` gives each block after a height once and in order (`ChainBlock`).
It reads what the app missed, and then takes each new block from the stream. A block that does not follow the one before it ends the loop with
an error. Store the height and the hash with the work that the block led to, and
pass the last ones as `after` and `afterHash` at the next start. `FollowOptions`
takes `onTrouble`, which hears of each fault it goes on through, also when the
chain is below the height you saw (`node_behind`). `streamEvents` gives the events
of one connection as they come, with `StreamOptions`.

What following costs:

- A new block costs no request. It costs one where an older gateway does not name a
  block's parent in the stream.
- A block that the app missed costs one request. A gateway takes 10 requests a second
  from one address, and following keeps to half of them, over all the clients of that
  gateway in the app. So it catches up by at most 5 blocks a second: a day of blocks
  that come each second takes about 5 hours. For a longer absence, read what you
  need from `getAccountHistory` and start at the present height.
- Following gives way to the app's other requests, such as the lookups of a payment.
  While those are many it slows down to one request a second. Another app or device
  behind the same address is not seen. Set `requestsPerSecond` where a gateway takes
  another number.

React Native's own `fetch` gives no body that streams. There `followBlocks` asks
for the height every 2 seconds and reads each block, or streams when you pass a
`fetch` that does.

### What a gateway can lie about

The client checks what a transaction says against its id, the chain identifier,
that blocks follow one another, the validators against the genesis file, and an account
by its name against the one that was confirmed. No
route of the gateway proves that a block was committed, so it can claim a
payment that was never made, a wrong balance, another account for a name that is new to
the device, or that a payment is not found.
Before you hand over goods, read a gateway that you or somebody you trust runs.

## Test an app against a devnet

`@cerebral/sdk/devnet` starts a whole network on your machine for a test and
stops it again. It is an entry of its own, which runs in Node on Linux and macOS.
The main entry takes in nothing of it, so an app's bundle does not either.

```typescript
import { after, before, test } from 'node:test'; // or Vitest or Jest, with beforeAll and afterAll
import { SafeSender, buildInstantPayment } from '@cerebral/sdk';
import { startDevnet, type Devnet } from '@cerebral/sdk/devnet';

let devnet: Devnet;
before(async () => { devnet = await startDevnet({ checkout: '../cerebral-node' }); });
after(() => devnet?.stop());

test('pays the shop', async () => {
  const { gateway, chainId, accounts: [payer, shop] } = devnet;
  const kept = new Map<string, string>();
  const store = { getItem: (name: string) => kept.get(name), setItem: (name: string, value: string) => kept.set(name, value) };
  const sender = new SafeSender({ gateway, chainId, from: payer.address, signer: payer.signer, store });
  const outcome = await sender.send('order-42', (slot) => buildInstantPayment(chainId, { ...slot, to: shop.address, amount: '1000' }));
  console.log(JSON.stringify(outcome));
});
```

The devnet is that of cerebral-node, whose repository is not public. You need a
checkout of it, or its built programs with its `devnet.sh` beside them. It also
needs `bash`, `curl` and `ps`. Give the hook that starts it a time limit of two
minutes, and more when cargo has to build the programs first.

| Option (`DevnetOptions`) | In the environment | What it sets |
| --- | --- | --- |
| `checkout` | `CEREBRAL_NODE_CHECKOUT` | The checkout of cerebral-node |
| `bin` | `DEVNET_BIN` | A folder with the built programs. Without it cargo builds them. Without a checkout, `devnet.sh` is taken from here |
| `waitSeconds` | `DEVNET_WAIT` | How long the programs may take until they take payments, 90 when not set |
| `port` | | The first of its 80 ports. When not set, a free block between 27080 and 32759 is chosen |
| `identity` | | Enables identity attestations in its genesis file |
| `keepFolder` | | Leaves its folder, with the logs, when it stops |
| `signal` | | Ends a start that is under way |

What `startDevnet` gives (`Devnet`):

- `gatewayUrl`, `chainId` and `network`, for the app under test, and `gateway`, a
  `GatewayClient` for the test.
- `accounts`, two accounts (`DevnetAccount`) that the faucet has funded with
  1000000 each, and `newAccount({ scheme: 1 })` for more. The faucet pays once a
  second. A `signer` signs as a device's enclave would.
- `logs()`, the end of each program's log, `folder` and `processes` (each a
  `DevnetProcess`). A `RunningDevnet` is all this without the client and the accounts.
- `stop()`, which stops the devnet's process group and resolves once no process of it is left and its folder is deleted.

`withDevnet(options, async (devnet) => { ... })` starts one, does the work and
stops it, also when the work throws.

`DEVNET_PORT` and `DEVNET_DIR` of the environment are ignored. The folder is
deleted at the end, and one port for all would keep a second devnet from starting.

Several devnets run at once, in one test file or in many, each with ports, a folder
and a chain of its own. Each is seven programs, so start one for a file and not one
for a test.

A start that fails throws a `DevnetError` and leaves nothing. Its message has the
end of the devnet's log, and its `code` (`DevnetErrorCode`) is `no_checkout`,
`no_program`, `port_in_use`, `start_timeout`, `start_failed`, `aborted`,
`bad_option` or `unsupported_platform`. Two come from `stop`: `stop_failed` when
processes may still run, and `folder_left` when all have ended and the folder could
not be deleted. When a start fails and what it started does not stop, both are told
in one `AggregateError`.

**When the test process ends without `stop`**, by an error, by Ctrl-C or even by
SIGKILL, a small guard process stops the devnet and deletes its folder within a
second or so. Only when that guard is killed by SIGKILL too, as when a machine runs
out of memory, does the devnet stay. Then find it and end it by hand:

```bash
ps -A -ww -o pgid= -o args= | grep '[/]cerebral-harness\.'   # the first number is the process group
kill -KILL -- -<that number>
rm -rf "${TMPDIR:-/tmp}"/cerebral-harness.<its six letters>
```

A devnet of a test that still runs is in that list too, so go by the folder. The
harness itself never looks for a process by its name. It stops the one process group
that it made, so a program that leaves its group is not stopped. None of the node's
does. A SIGKILL in the instant between the making of the folder and the start of the
guard leaves an empty folder and no process.

## An MCP server for AI clients

[`mcp/`](./mcp/) holds a server of the Model Context Protocol, through which an AI client reads the chain and passes on transactions that a wallet has signed. It holds no key. It is a package of its own, so the SDK gains no dependency.

It can also observe the chain: plain rules name patterns such as a circle of payments, and the AI client can ask about them. That is centralised inference on a testnet, by one operator, and a pattern is no proof of a wrong. See [the observer](./mcp/README.md#the-observer).

## Architecture

The SDK talks to a device-local enclave over two channels, both on loopback with pinned TLS:

- **HTTPS** for request/response (signing, submission, reads).
- **WSS** for server-push (chain events, balance updates, finality).

See [docs/adr/adr-002-sdk-dual-protocol-client.md](./docs/adr/adr-002-sdk-dual-protocol-client.md) for the full rationale. The enclave-side IPC design lives in the `cerebral-node` repository as `adr-009-fintech-ipc-dual-protocol.md`.

The HTTP and WebSocket transports are injectable. Pass `fetch` and
`webSocketFactory` in the client options to supply certificate-pinning-capable
implementations on platforms where the portable defaults cannot pin (React
Native needs a native TLS module; Node needs a custom agent). The pinned
`enclaveCertFingerprint` is threaded to both transports for those adapters to
enforce.

### Trust model

The SDK does not hold private keys. The enclave verifies the calling app's platform signature (Android package signature or iOS code-signing identity) before granting capability scopes. See [docs/adr/adr-003-sdk-signed-handshake.md](./docs/adr/adr-003-sdk-signed-handshake.md).

## Transaction format

The SDK encodes the signed transaction layout of cerebral-node ADR-011 under
the format revision of ADR-010, byte for byte:

```text
version u16 = 2 | chain_id [32] | kind u8 | signer (account) |
nonce u64 | body (fixed length per kind) | signature (scheme u8, 64 bytes)
account = scheme u8 | key [32] at scheme 0, [33] at scheme 1
```

Integers are little-endian. Scheme `0` is Ed25519 and scheme `1` ECDSA P-256.
A transaction grows by one byte for each scheme 1 account:
`signedTxLength(kind, scheme1Accounts)` gives the length, from `MIN_TX_BYTES`
(173) to `MAX_TX_BYTES` (256). The signature's scheme byte is always the
signer's. The enclave signs
`SHA-256("cerebral:tx:v2" || 0x00 || bytes before the signature)`, and that
digest is the transaction id. Every kind encodes and decodes through
`encodeTransaction`, `encodeSignedTx` and `decodeSignedTx`; the node applies
every kind but the reserved `IdentityAttest`, once the
genesis file of its network enables it.
`decodeSignedTx` refuses what the node refuses before it checks the signature,
with the node's reason code (`bad_tx_encoding`, `unknown_kind`,
`kind_not_enabled`, `wrong_chain`, `signature_invalid`). It reads scheme 0
accounts alone unless `rules.enabledSchemes` holds 1, so pass the network's
list, as `networkFromGenesis` gives it.

The golden vectors of cerebral-node are vendored in `vectors/node/`, pinned to
the commit in `vectors/SOURCE`, and `src/codec.test.ts` holds the encoders and
decoders to every transaction and block among them. See
[`vectors/README.md`](./vectors/README.md) for what each one checks and to
refresh them.

## Examples

[`examples/debit-orders/`](./examples/debit-orders/) is a shop that collects debit orders, each instalment once. [`examples/savings-pot/`](./examples/savings-pot/) is a group that saves in rounds, whose organiser holds the money and whose members check it on the chain. Both run in Node against a test network, and a test runs the commands of each README.

[`templates/`](./templates/) has a workflow for GitHub Actions that tests an app of your own. It runs the tests that need no network today, and those against a devnet once you have the node's programs, which nobody publishes yet.

A React Native starter lives under [`examples/fintech-sample-app/`](./examples/fintech-sample-app/). It shows the client lifecycle end to end: construction, reading chain state, signing and submitting a transfer through the enclave, and subscribing to block events. Running it against a device needs a Cerebral enclave on that device plus an app-supplied platform attestation module.

## Development

```bash
npm run build        # dual CJS + ESM build via tsup
npm run typecheck    # tsc, over src/, scripts/ and examples/
npm run test         # vitest, including the golden vectors
npm run bench        # the time the checks take on this machine
npm run test:devnet -- <cerebral-node checkout>                  # the built package against a devnet
scripts/refresh-vectors.sh <cerebral-node checkout> [<commit>]   # re-vendor the vectors
scripts/refresh-vectors.sh --check <cerebral-node checkout>      # compare with the commit in vectors/SOURCE
scripts/refresh-contract.sh <cerebral-node checkout> [<commit>]  # copy the gateway's contract again, and generate its types
scripts/record-gateway.sh <cerebral-node checkout>               # record the gateway's answers again
scripts/devnet-test.sh <cerebral-node checkout> scripts/names-check.ts   # names on a devnet: a lost race, a lookup, a payment
npm run test:harness -- <cerebral-node checkout>                 # the devnet harness of the built package
npm run test:examples -- <cerebral-node checkout>                # the README of each example against a devnet
npm run test:template -- <folder with the node's programs>       # the steps of the CI template, for each example
CHROMIUM=<program> npm run test:tabs -- 300                      # two tabs of a real browser pay at once
```

`test:devnet` starts a devnet with the checkout's `scripts/devnet.sh`, on ports
of its own, and stops it again. Two scheme 0 accounts that its faucet funds send
a transaction of every kind but the arbiter's and the reserved ones through the
package, a scheme 1 account is paid by one of them and pays each scheme, and the
node's record of each is held to what was asked. Then a phone's account pays,
makes a mandate and reverses a protected payment through `GatewayClient` and
`SafeSender`, with answers lost on the way. The devnet's
programs are built with cargo, or taken from the folder that `DEVNET_BIN` names.
The test needs Node 22.18 or later (of version 23, 23.6 or later), which runs
its TypeScript as it is.
CI does not run it, nor `test:harness`, which starts devnets through
`@cerebral/sdk/devnet`, pays, stops them and looks for processes that are left.

## License

Apache-2.0. See [LICENSE](./LICENSE).
