# Examples

Reference apps demonstrating how to consume `@cerebral/sdk`.

## Available examples

### [`fintech-sample-app/`](./fintech-sample-app/)

A minimal React Native starter showing SDK setup, chain-state reads, the sign and submit flow, and event subscription. It is illustrative code: running it against a device needs a Cerebral enclave on that device plus an app-supplied platform attestation module. See the app's own README for the specifics.

### [`debit-orders/`](./debit-orders/)

A shop that collects from its customers in every period under their mandates: on time, once for each instalment, also when the program is killed in the middle, and again when a customer had no funds. A command line for Node, with a list of what is owed and paid. It needs a test network and no enclave.

### [`savings-pot/`](./savings-pot/)

A group that saves in rounds: every member pays in, and one is paid out in turn. The chain has no shared account, so an organiser holds the money and the members have to trust them. The app shows what each member can check alone: who has paid, who is late, and whether the money is still there. A command line for Node.

## Running an example

Each example has its own `README.md` with prerequisites and run instructions. `debit-orders/` and `savings-pot/` need Node 22.18 or later, the built SDK and the gateway of a test network.

`fintech-sample-app/` needs:

- Node 20+.
- A working React Native toolchain (Xcode for iOS, Android SDK + Studio for Android).
- A device (physical or emulator) with a Cerebral enclave installed. During development, a simulated enclave runs alongside the sample app; production use requires a real Cerebral-enrolled device.

## Take an example out

`debit-orders/` and `savings-pot/` run outside this repository too. `take-out.sh` copies the one that you name into a new folder, with `shared/` beside it, a `.gitignore` that keeps the keys in `data/` out of your commits, and the SDK and Vitest installed above both. The folder must not exist yet, and the script deletes nothing. From this folder, with the SDK built:

```bash
NEW=$(mktemp -d)/my-shop  # or a path of your own
./take-out.sh debit-orders "$NEW"
```

<!-- prints nothing -->

The app then starts as its README says, without the `npm install` there:

```bash
cd "$NEW/debit-orders"
export NODE_OPTIONS=--disable-warning=ExperimentalWarning
SHOP=$(node merchant.ts start)
node merchant.ts collect
```

```text
nothing more to collect now
```

`npm install` links the SDK's folder, so keep it. Once the SDK is on npm, `npm install @cerebral/sdk` takes the place of the path. In the new folder `npm run test:offline` runs the tests that need no network, and `npm test` the README against a devnet. [`templates/`](../templates/) has a workflow that does both on GitHub.

## Adding an example

Examples live in a folder next to this README and are not part of the SDK build. `shared/` holds what several of them use: a file for an app's records, test keys, a chain in memory for tests, and `readme-steps.ts`, which runs the commands of an example's README. They reference `@cerebral/sdk` via a relative path or workspace link for local development and via the published package name when standalone.

An example that runs against a network has two kinds of test:

- `*.test.ts` needs no network. The SDK's `npm test` runs it, and `npm run typecheck` checks its types.
- `readme.live.ts` runs the commands of the example's README against a devnet and looks at the chain after each part. `npm run test:examples -- <cerebral-node checkout>` runs that of every example.
