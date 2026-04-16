# Examples

Reference apps demonstrating how to consume `@cerebral/sdk`.

## Available examples

### [`fintech-sample-app/`](./fintech-sample-app/)

A minimal React Native starter showing SDK setup, sign + submit flow, and event subscription. This is a placeholder at present; the full working demo arrives with milestone M19 (see the top-level plan for the schedule).

## Running an example

Each example has its own `README.md` with prerequisites and run instructions. Most require:

- Node 20+.
- A working React Native toolchain (Xcode for iOS, Android SDK + Studio for Android).
- A device (physical or emulator) with a Cerebral enclave installed. During development, a simulated enclave runs alongside the sample app; production use requires a real Cerebral-enrolled device.

## Adding an example

Examples live in a folder next to this README and are not part of the SDK build. They reference `@cerebral/sdk` via a relative path or workspace link for local development and via the published package name when standalone.
