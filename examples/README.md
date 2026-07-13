# Examples

Reference apps demonstrating how to consume `@cerebral/sdk`.

## Available examples

### [`fintech-sample-app/`](./fintech-sample-app/)

A minimal React Native starter showing SDK setup, chain-state reads, the sign and submit flow, and event subscription. It is illustrative code: running it against a device needs a Cerebral enclave on that device plus an app-supplied platform attestation module. See the app's own README for the specifics.

## Running an example

Each example has its own `README.md` with prerequisites and run instructions. Most require:

- Node 20+.
- A working React Native toolchain (Xcode for iOS, Android SDK + Studio for Android).
- A device (physical or emulator) with a Cerebral enclave installed. During development, a simulated enclave runs alongside the sample app; production use requires a real Cerebral-enrolled device.

## Adding an example

Examples live in a folder next to this README and are not part of the SDK build. They reference `@cerebral/sdk` via a relative path or workspace link for local development and via the published package name when standalone.
