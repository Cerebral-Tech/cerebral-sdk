# @cerebral/sdk

TypeScript SDK for fintech apps building on Cerebral. Sign transactions, submit them to the chain, and subscribe to chain events. All operations flow through a local enclave on the device; private keys never leave it.

> **Status:** pre-release (0.1.0-pre). The client, transports, transfer codec,
> handshake manager, and error model are implemented and tested against the
> node REST and JSON-RPC surface. The enclave-specific pieces (the signing and
> handshake `/rpc` methods, the `/events` framing, TLS certificate pinning, and
> the platform attestation) are wired through typed seams and marked provisional
> until the enclave IPC protocol is ratified. Not yet published to npm.

## Install

```bash
npm install @cerebral/sdk
# or
pnpm add @cerebral/sdk
# or
yarn add @cerebral/sdk
```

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
  console.warn('transfer rejected:', receipt.reason);
}

// Subscribe to chain events over the WebSocket push channel.
const sub = await cerebral.subscribe('block.committed', (event) => {
  console.log('new block at height', event.height);
});

// Later, unsubscribe.
await sub.close();
```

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
at commit. Pass `reference` (32 bytes, hex) to attach a payment reference:

```typescript
import { randomReference, saltedReference } from '@cerebral/sdk';

const reference = randomReference(); // 32 random bytes, tells payments apart
// Bind an invoice number without publishing it. Keep the salt with the text.
const { salt, reference: invoiceRef } = saltedReference('INV-2026-0042');
saltedReference(salt, 'INV-2026-0042') === invoiceRef; // true, proves it later
```

Both draw randomness from `crypto.getRandomValues`. On React Native, import a
polyfill such as `react-native-get-random-values` before the SDK.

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
// Read it from the node (fails if the node does not report it).
const chainId = await new CerebralClient().getChainId();

// Or build a client for the node's chain. With chainId configured, the
// node must report the same value, which catches a wrong endpoint.
const cerebral = await CerebralClient.fromNode({ chainId: configuredChainId, attestation });
```

Prefer a configured value in production: a client built from the node alone
signs for whatever network that endpoint reports.

### Enclave signing contract

The enclave signs `SHA-256(utf8(tag) || 0x00 || bytes)` with pure Ed25519
(RFC 8032), the 32-byte digest being the message. It does not use Ed25519ph and
does not sign `tag || bytes` directly. For a transaction the tag is
`cerebral:tx:v2` and the digest is the transaction id, the input the node
verifies.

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
version u16 = 2 | chain_id [32] | kind u8 | signer (scheme u8, key [32]) |
nonce u64 | body (fixed length per kind) | signature (scheme u8, 64 bytes)
```

Integers are little-endian. Scheme `0` is Ed25519; scheme `1` (P-256) is
assigned and refused until a genesis file enables it. The enclave signs
`SHA-256("cerebral:tx:v2" || 0x00 || bytes before the signature)`, and that
digest is the transaction id. Every kind encodes and decodes through
`encodeTransaction`, `encodeSignedTx` and `decodeSignedTx`; the node applies
every kind but the reserved `IdentityAttest` and `NameRegister`, once the
genesis file of its network enables it.
`decodeSignedTx` refuses what the node refuses before it checks the signature,
with the node's reason code (`bad_tx_encoding`, `unknown_kind`,
`kind_not_enabled`, `wrong_chain`, `signature_invalid`).

The golden vectors of cerebral-node are vendored in `vectors/node/`, pinned to
the commit in `vectors/SOURCE`, and `src/codec.test.ts` checks the encoder and
decoder against them. See [`vectors/README.md`](./vectors/README.md) to refresh
them.

## Examples

A React Native starter lives under [`examples/fintech-sample-app/`](./examples/fintech-sample-app/). It shows the client lifecycle end to end: construction, reading chain state, signing and submitting a transfer through the enclave, and subscribing to block events. Running it against a device needs a Cerebral enclave on that device plus an app-supplied platform attestation module.

## Development

```bash
npm run build        # dual CJS + ESM build via tsup
npm run typecheck    # tsc --noEmit
npm run test         # vitest, including the golden vectors
scripts/refresh-vectors.sh <cerebral-node checkout> [<commit>]   # re-vendor the vectors
scripts/refresh-vectors.sh --check <cerebral-node checkout>      # compare with the commit in vectors/SOURCE
```

## License

Apache-2.0. See [LICENSE](./LICENSE) once added.
