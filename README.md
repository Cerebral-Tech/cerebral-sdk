# @cerebral/sdk

TypeScript SDK for fintech apps building on Cerebral. Sign transactions, submit them to the chain, and subscribe to chain events. All operations flow through a local enclave on the device; private keys never leave it.

> **Status:** pre-release (0.1.0-pre). Surface area is drafted for milestone M1d. Functional implementation lands at milestone M19. Not yet published to npm.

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

const cerebral = new CerebralClient({
  // Defaults point at the standard loopback enclave endpoints.
  // Supply enclaveCertFingerprint in production to pin the enclave identity.
  enclaveCertFingerprint: 'abcdef0123...'
});

// Ask the enclave to sign a prepared transfer.
const signed = await cerebral.sign({
  domain: 0x01,
  bytes: '...hex-encoded payload...'
});

// Submit a signed transaction.
const receipt = await cerebral.submitTx({
  from: '...senderAddress',
  to: '...recipientAddress',
  amount: '1000000',
  nonce: 42,
  signature: signed.signature
});

// Subscribe to chain events.
const sub = await cerebral.subscribe('block.committed', (event) => {
  console.log('new block at height', event.height);
});

// Later, unsubscribe.
await sub.close();
```

## Architecture

The SDK talks to a device-local enclave over two channels, both on loopback with pinned TLS:

- **HTTPS** for request/response (signing, submission, reads).
- **WSS** for server-push (chain events, balance updates, finality).

See [docs/adr/adr-002-sdk-dual-protocol-client.md](./docs/adr/adr-002-sdk-dual-protocol-client.md) for the full rationale. The enclave-side IPC design lives in the `cerebral-node` repository as `adr-009-fintech-ipc-dual-protocol.md`.

### Trust model

The SDK does not hold private keys. The enclave verifies the calling app's platform signature (Android package signature or iOS code-signing identity) before granting capability scopes. See [docs/adr/adr-003-sdk-signed-handshake.md](./docs/adr/adr-003-sdk-signed-handshake.md).

## Examples

A React Native starter lives under [`examples/fintech-sample-app/`](./examples/fintech-sample-app/). It is a placeholder for now; the full working demo ships with M19.

## Development

```bash
npm run build        # dual CJS + ESM build via tsup
npm run typecheck    # tsc --noEmit
npm run test         # vitest
```

## License

Apache-2.0. See [LICENSE](./LICENSE) once added.
