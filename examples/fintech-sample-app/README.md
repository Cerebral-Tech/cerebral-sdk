# fintech-sample-app

Placeholder React Native starter for the Cerebral SDK.

> **Status:** placeholder only. The working end-to-end demo (sign-in, balance, signed transfer, block-event subscription) ships at milestone M19. The current app is a trivial stub that logs a message confirming the SDK import path resolves.

## What it will do (at M19)

- Sign-in flow backed by the device-local enclave.
- Display the user's Cerebral account balance.
- Send a test transfer against the CER-pBFT devnet.
- Subscribe to block-committed events and render a simple feed.

## Running now

This placeholder does not run as an app. It exists to:

- Reserve the directory structure and `package.json` shape.
- Document the intended dependency graph (React Native + `@cerebral/sdk`).
- Let downstream milestones wire real UI against a known layout.

Once M19 lands, this README is replaced with install + run instructions (emulator, physical device, devnet wiring).

## Dependencies (planned)

- `react` and `react-native`: listed as peer dependencies of the working app.
- `@cerebral/sdk`: the SDK under test. In this monorepo, it resolves via file path; when distributed standalone, it resolves via npm.
