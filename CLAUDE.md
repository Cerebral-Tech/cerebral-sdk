# cerebral-sdk: project instructions

## What this repo is

The public-facing SDK surface of the Cerebral project. Packaged for npm as `@cerebral/sdk`, version `0.2.0-pre`, not yet published (the npm registry returns 404 for the name). Third-party fintech React Native apps consume it to talk to a device-local Cerebral enclave.

Because this is the public surface, extra care on:

- Documentation (README, ADRs, JSDoc on exported types).
- Examples (they are how most developers will learn the API).
- Error messages (they end up in third-party logs; make them specific and actionable).

## Target consumers

Third-party fintech apps written in React Native, installed on Android and iOS. They install `@cerebral/sdk` via npm and connect to a local Cerebral enclave on the same device.

## Transport

Dual HTTP + WebSocket on loopback with TLS. See `docs/adr/adr-002-sdk-dual-protocol-client.md`. The enclave-side counterpart is `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md`.

`GatewayClient` speaks to a public gateway over HTTPS, needs no enclave and holds no key (`docs/plans/b10-gateway-transport.md`). `SafeSender` pays through it. The thirteen rules at the top of `src/send.ts` keep a payment from being made twice. Keep them in every change there, put a new submit reason into `src/verdicts.ts`, and give the random runs more room before you trust a change: `SEND_RUNS=2000 npx vitest run src/send.test.ts`.

## Trust boundary

The SDK never extracts keys. It only requests signed operations from the enclave. The enclave verifies the calling app's signature (Android package signature, iOS code-signing identity) before granting capability scopes. See `docs/adr/adr-003-sdk-signed-handshake.md`.

## Stack

- TypeScript 5.x in strict mode.
- Dual CJS + ESM build via `tsup`.
- Tests: `vitest`.
- Type-check: `tsc --noEmit`, for `src/`, `scripts/` and `examples/`.

## GitHub

- **Remote**: `https://github.com/Cerebral-Tech/cerebral-sdk.git` (public; third parties consume the SDK; transferred to Cerebral-Tech org on 2026-05-07).
- Atticus pushes branches and opens pull requests as the machine account `cer-atticus`. Pin the account per command with `GH_TOKEN=$(gh auth token --user cer-atticus)` instead of `gh auth switch`, which changes global state other sessions share.
- `juan-cerebral` is the human merge account. `zendassie` and `enterstrat` remain org admins (legacy).

## Writing style

- Direct, peer-to-peer tone. No marketing voice.
- No em-dashes (U+2014) anywhere in source, docs, commits, or PR descriptions.
- Banned filler: crucial, ideal, key, robust, enhance, leverage, seamless, cutting-edge. Replace with concrete language.

## Checks

Last run on 2026-12-30, and Types, Tests and Build on 2026-12-31 with all rows joined, for queue rows B10 (the gateway client, `docs/plans/b10-gateway-transport.md`) and C02 (the devnet harness, `docs/plans/c02-devnet-harness.md`). C02 did not run Vectors, Contract, Tabs and Measure again. C06 (the MCP server, `docs/plans/c06-mcp-server.md`) ran the first five rows and its own two. C03 and C04 (`examples/debit-orders/` and `examples/savings-pot/`, `docs/plans/c03-c04-sample-apps.md`) ran the first six rows and Examples. C05 (`templates/`, `docs/plans/c05-ci-template.md`) ran the first six, Template and Template lint. `.github/workflows/ci.yml` runs the first five rows and `lint.yml` shellcheck and actionlint. The rest run by hand.

| Check | Command | Result on 2026-12-30 |
|---|---|---|
| Install | `npm ci` | pass. Its `prepare` script builds `dist/` where a file of it is missing, and else leaves it as it is |
| Types | `npm run typecheck` | pass |
| Tests | `npm test` | pass, 1568 tests in 41 files, golden vectors, recorded gateway answers, the tools of `mcp/` and the examples' tests without a network included |
| Build | `npm run build` | pass, ESM, CJS and type declarations |
| Audit | `npm audit --audit-level=low` | pass, 0 vulnerabilities |
| Shell lint | `shellcheck -x scripts/*.sh examples/*.sh` | pass |
| Vectors | `scripts/refresh-vectors.sh --check <cerebral-node checkout>` | pass at the commit in `vectors/SOURCE` |
| Contract | `scripts/refresh-contract.sh --check <cerebral-node checkout>` | pass at the commit in `contract/SOURCE` |
| Devnet | `npm run test:devnet -- <cerebral-node checkout>` | pass at the same commit |
| Harness | `npm run test:harness -- <cerebral-node checkout>` | pass, 7 tests |
| MCP server | in `mcp/`, after the root's build: `npm ci`, `npm run typecheck`, `npm test`, `npm audit` | pass, 24 tests, 0 vulnerabilities. No CI job runs it. It needs `openssl` |
| Observer devnet | in `mcp/`: `npm run test:observer-devnet -- <cerebral-node checkout>` | pass, 12 findings, the same after a restart |
| Names devnet | `scripts/devnet-test.sh <cerebral-node checkout> scripts/names-check.ts` | pass on 2026-12-31 at the commit in `contract/SOURCE`. The devnet must take kind 64 |
| MCP devnet | in `mcp/`: `npm run test:devnet -- <cerebral-node checkout>` | pass, 4 tests |
| Install from git | `npm run test:install`, for another npm with `NPM_CLI=<its npm-cli.js>` | pass with npm 10.9.9, 11.21.3 and 12.2.3. It takes the last commit |
| Examples | `npm run test:examples -- <cerebral-node checkout>` | pass, 2 READMEs, and an example copied out of the repository |
| Template | `npm run test:template -- <folder with the node's programs>` | pass, both examples, without the programs, with them and with a test that fails |
| Template lint | `actionlint templates/app-tests.yml` | pass with actionlint 1.7.12, by hand: `lint.yml` looks at `.github/workflows/` alone |
| Tabs | `CHROMIUM=<program> npm run test:tabs -- 600` | pass with Chromium 145: 900 names paid once each, by the locks, and a count of 50,000 steps with none lost, by the number in the database. It downloads no browser and takes some 7 minutes |
| Measure | `npm run bench` | the time the checks take on the machine it runs on |

The SDK needs an enclave on the device, which is not built yet, and `examples/fintech-sample-app/` shows that use. `examples/debit-orders/` and `examples/savings-pot/` run without one, with test keys against a test network, and their READMEs are run by their tests (`docs/plans/c03-c04-sample-apps.md`). `scripts/devnet-test.sh <cerebral-node checkout>` plays the enclave's part and tests the built package against a devnet, which no CI job does. `@cerebral/sdk/devnet` (`src/devnet.ts`) starts one for an app's tests. `src/index.ts` must never lead to it, since it uses Node's modules.

## The MCP server

Names (`src/names.ts`, `src/lookup.ts`, `docs/plans/x6-names.md`): a payer signs an account and never a name, so no builder looks a name up. A lookup gives the account of a name that nobody confirmed only through `confirm`, and a registered look-alike is a warning and never an answer. The memory that does not read is an error and never empty.

`mcp/` is a private package that lets an AI client read the chain and pass on signed bytes. It must hold no key and repeat no input that it refuses, must answer `unknown` and never a failure once bytes may have left, must say in every error of a submit that an earlier call may have sent the payment, must ask the gateway through `direct.ts` alone, and must give text of strangers in hexadecimal or not at all. Its tools (`mcp/src/`, without `server.ts`, `run.ts` and `main.ts`) import nothing but the SDK and Node's modules, so that the root's `npm test` runs them.

Its observer (`mcp/src/observer/`, `docs/plans/x15-observer.md`) names patterns by rules that must stay plain code: the same blocks give the same findings, and a new rule must look back over no more than `LOOKBACK`. A finding never says what an account is, neither way. A language model writes no text: it chooses among sentences of code, out of a closed set, and gets stand-ins for ids. No provider's package and no key of one belongs here.

## Golden vectors

`vectors/node/` is a verbatim copy of cerebral-node's golden vectors, pinned in `vectors/SOURCE` and checksummed in `vectors/SHA256SUMS`. Never edit it by hand; refresh it with `scripts/refresh-vectors.sh` after a format change lands in cerebral-node (see `vectors/README.md`).

## The gateway's contract

`contract/openapi.json` is a verbatim copy of cerebral-node's OpenAPI document and `src/gateway.generated.ts` is generated from it. `recordings/gateway.json` holds what a devnet's gateway answered. Never edit the three by hand: run `scripts/refresh-contract.sh` and then `scripts/record-gateway.sh` after the interface changes (see `contract/README.md`).

## Milestones

- **M1d**: this repo's scaffolding.
- **M19**: full SDK implementation and working sample app.
