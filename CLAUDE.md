# cerebral-sdk: project instructions

## What this repo is

The public-facing SDK surface of the Cerebral project. Published to npm as `@cerebral/sdk`. Third-party fintech React Native apps consume it to talk to a device-local Cerebral enclave.

Because this is the public surface, extra care on:

- Documentation (README, ADRs, JSDoc on exported types).
- Examples (they are how most developers will learn the API).
- Error messages (they end up in third-party logs; make them specific and actionable).

## Target consumers

Third-party fintech apps written in React Native, installed on Android and iOS. They install `@cerebral/sdk` via npm and connect to a local Cerebral enclave on the same device.

## Transport

Dual HTTP + WebSocket on loopback with TLS. See `docs/adr/adr-002-sdk-dual-protocol-client.md`. The enclave-side counterpart is `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md`.

## Trust boundary

The SDK never extracts keys. It only requests signed operations from the enclave. The enclave verifies the calling app's signature (Android package signature, iOS code-signing identity) before granting capability scopes. See `docs/adr/adr-003-sdk-signed-handshake.md`.

## Stack

- TypeScript 5.x in strict mode.
- Dual CJS + ESM build via `tsup`.
- Tests: `vitest`.
- Type-check: `tsc --noEmit`.

## GitHub

- **Account**: `juan-cerebral` (org owner of `Cerebral-Tech`)
- **Remote**: `https://github.com/Cerebral-Tech/cerebral-sdk.git` (public; third parties consume the SDK; transferred to Cerebral-Tech org on 2026-05-07).
- Before any `git push` / `gh pr create` / `gh issue` operation, switch: `gh auth switch --user juan-cerebral`, perform the operation, then switch back to the previous account.
- `zendassie` and `enterstrat` remain org admins (legacy) but the active account for Cerebral repo operations is `juan-cerebral`.

## Writing style

- Direct, peer-to-peer tone. No marketing voice.
- No em-dashes (U+2014) anywhere in source, docs, commits, or PR descriptions.
- Banned filler: crucial, ideal, key, robust, enhance, leverage, seamless, cutting-edge. Replace with concrete language.

## Plan reference

Plan file: `/home/dassie/.claude/plans/frolicking-juggling-giraffe.md`.

Relevant milestones:

- **M1d**: this repo's scaffolding.
- **M19**: full SDK implementation and working sample app.
