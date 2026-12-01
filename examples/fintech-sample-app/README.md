# fintech-sample-app

React Native starter that demonstrates `@cerebral/sdk`.

`App.tsx` shows the client lifecycle end to end:

- Construct a `CerebralClient` with the network's chain identifier and a
  platform attestation provider.
- Read chain status and account balance (reads need no signing capability).
- Sign and submit a transfer through the device-local enclave.
- Subscribe to `block.committed` events and refresh the height as blocks arrive.

## What it demonstrates versus what it needs to run

`App.tsx` is illustrative code, not a self-contained runnable build. To run it on
a device you need two pieces that are specific to your app and platform:

- **A Cerebral enclave on the device**, listening on the loopback endpoint the
  client points at. During development a simulated enclave runs alongside the
  app; production use requires a real Cerebral-enrolled device.
- **A platform attestation module.** The `attestationProvider` in `App.tsx`
  throws on purpose. Replace it with a native module that returns a Play
  Integrity token (Android) or an App Attest assertion (iOS) bound to the
  enclave challenge. Without it, reads work but signing fails with a
  `platform_unsupported` error.

The account addresses and the chain identifier in `App.tsx` are placeholders. A
real app obtains the addresses during enrollment and the chain identifier from
the operator of the network it transacts on.

## Dependencies

- `react` and `react-native`: peer dependencies of the app.
- `@cerebral/sdk`: the SDK under test. In this repository it resolves via file
  path; when distributed standalone it resolves via npm.
