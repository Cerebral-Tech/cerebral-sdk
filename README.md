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
// signed.raw is the hex-encoded canonical transaction the node accepts.
const receipt = await cerebral.submitTx(signed);
```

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

## Examples

A React Native starter lives under [`examples/fintech-sample-app/`](./examples/fintech-sample-app/). It shows the client lifecycle end to end: construction, reading chain state, signing and submitting a transfer through the enclave, and subscribing to block events. Running it against a device needs a Cerebral enclave on that device plus an app-supplied platform attestation module.

## Development

```bash
npm run build        # dual CJS + ESM build via tsup
npm run typecheck    # tsc --noEmit
npm run test         # vitest
```

## License

Apache-2.0. See [LICENSE](./LICENSE) once added.
