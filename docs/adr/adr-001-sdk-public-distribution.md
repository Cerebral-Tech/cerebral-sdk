# adr-001-sdk-public-distribution: Cerebral SDK ships to public npm as `@cerebral/sdk`

**Status**: Accepted (2026-04-16)
**Authors**: Juan Venter (Dassie)

## Context

Third-party fintech apps need a dependency that gives them a typed API for signing, submitting, and subscribing. That dependency has to sit in their `package.json` and install via their normal package manager. The choice is between:

1. **Public npm**, scoped as `@cerebral/sdk`.
2. **Private registry** (npm Enterprise, GitHub Packages with token-gated access, self-hosted Verdaccio).
3. **Direct git install** from the repository.

Private and git-install paths make third-party onboarding high-friction: every developer needs a token, every CI pipeline needs the token provisioned, every integration question on Stack Overflow hits a wall. Public npm is the default path for a library of this shape; the question is whether gating is worth the friction.

It is not. Trust for this SDK does not come from registry access control. Anyone can read the npm tarball, anyone can copy the wire format, anyone can reimplement the client. What they cannot do is force the enclave to sign on their behalf. That gate is enforced at the enclave's handshake layer (see ADR-003), which checks the calling app's platform signature and the enclave's own pinned TLS identity. The SDK being public changes nothing about that gate.

## Decision

Publish `@cerebral/sdk` to the public npm registry under the `cerebral` scope.

- Package name: `@cerebral/sdk`.
- Access: `public` (via `publishConfig.access` in `package.json`).
- License: Apache-2.0.
- Versioning: semver. Pre-1.0 versions may break API between minors; the handshake protocol version is tracked separately and is additive.

## Consequences

- Any developer can `npm install @cerebral/sdk` and read the surface. This is the design intent.
- Trust enforcement lives in the enclave, not in registry access control. If the handshake design in ADR-003 changes, publication policy does not need to change with it.
- Reverse-engineering of the wire format is trivial and expected. The wire format is documented in `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md` and treated as public.
- Publication requires an npm account with `cerebral` scope ownership. Organisation setup and publish credentials are handled separately from this ADR.

## References

- Plan file: `/home/dassie/.claude/plans/frolicking-juggling-giraffe.md` (milestones M1d, M19).
- ADR-002: Dual-protocol client.
- ADR-003: Signed handshake.
- `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md`.
