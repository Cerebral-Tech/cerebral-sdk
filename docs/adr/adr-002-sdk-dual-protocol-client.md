# adr-002-sdk-dual-protocol-client: SDK uses HTTPS + WSS on loopback with pinned TLS

**Status**: Accepted (2026-04-16)
**Authors**: Juan Venter (Dassie)

## Context

The SDK connects to a device-local enclave. Two shapes of interaction exist:

- **Request/response**: sign a payload, submit a transaction, read a balance. Caller sends, caller waits, caller receives. Natural fit for HTTP.
- **Push/subscribe**: chain events, block finalisation, balance updates from other participants. Enclave initiates, SDK receives. Natural fit for WebSocket.

Forcing both shapes into a single protocol pulls one of them into a bad posture. HTTP-only subscriptions (long-polling, SSE with reconnect plumbing) duplicate what WebSocket already solves. WebSocket-only requests serialise a stream of correlated request/response pairs over a single channel with bespoke framing. Neither collapse is worth the gain.

The alternative is to run both, on the same loopback endpoint, with the same pinned TLS identity. The enclave already owns a TLS cert for its identity binding (ADR-003). Mounting an HTTPS surface at `/` (with `/rpc` for JSON-RPC) and a WebSocket surface at `/events` on the same port sidesteps port-allocation questions and keeps the trust anchor single-sourced.

This decision mirrors the enclave-side design captured in `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md`.

## Decision

The SDK connects to the enclave via two transports on the same loopback endpoint:

- **HTTPS** for request/response: `https://127.0.0.1:<port>/rpc` (JSON-RPC).
- **WSS** for push: `wss://127.0.0.1:<port>/events`.

Both transports share:

- The same TLS certificate. The SDK pins the cert by SHA-256 fingerprint to the enclave's identity.
- The same signed-handshake layer (ADR-003) running on top of TLS before any application-level request is dispatched.

The SDK exposes `RpcTransport` and `EventsTransport` as separate internal modules; consumers use the unified `CerebralClient` facade.

## Consequences

- Two transports means two failure modes. The SDK surfaces both via typed `CerebralError` variants: `EnclaveUnreachable`, `SubscriptionLost`, etc.
- TLS pinning requires a pinned fingerprint at construction time. Before the enclave provisions its cert (which happens during onboarding, out of scope here), callers may pass `enclaveCertFingerprint: undefined` for unit tests; production callers must provide it.
- Loopback-only binding means the enclave never accepts off-device connections. Attackers who reach `localhost` have already compromised the device at a level below anything the SDK can defend.
- Changing the port or scheme requires coordination with the enclave and is a protocol change, not a library change. The SDK treats its defaults as platform-scoped constants, not as user-overridable config in typical use.

## References

- `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md` (enclave-side counterpart).
- ADR-001: Public distribution.
- ADR-003: Signed handshake.
- Plan file: `/home/dassie/.claude/plans/frolicking-juggling-giraffe.md`.
