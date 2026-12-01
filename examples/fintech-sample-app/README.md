# fintech-sample-app

React Native starter that demonstrates `@cerebral/sdk`.

`App.tsx` shows the client lifecycle end to end:

- Construct a `CerebralClient` with a platform attestation provider and the
  network's chain identifier, taken from `config.ts` or, when that is unset,
  read from the node with `CerebralClient.fromNode`. With neither, the app shows
  the error and never signs.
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

`config.ts` ships with no chain identifier and no accounts. Set
`CEREBRAL_CHAIN_ID` to the value the operator of your network publishes, or
leave it unset to read it from a node that reports `chain_id`. Set
`CEREBRAL_SENDER_ADDRESS` and `CEREBRAL_RECIPIENT_ADDRESS` to enrolled account
addresses; a real app takes the sender from enrollment and the recipient from
the user. While either is unset or fails `checkReceivingAddress` (an address
nobody can sign for, such as all zeros), the app shows the error and keeps the
send button disabled.

## Dependencies

- `react` and `react-native`: peer dependencies of the app.
- `@cerebral/sdk`: the SDK under test. In this repository it resolves via file
  path; when distributed standalone it resolves via npm.
