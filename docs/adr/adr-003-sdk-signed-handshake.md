# adr-003-sdk-signed-handshake: Enclave verifies calling-app signature before granting capabilities

**Status**: Accepted (2026-04-16)
**Authors**: Juan Venter (Dassie)

## Context

Loopback TLS (ADR-002) proves the enclave is who it says it is, and keeps off-device attackers out. It does not answer a different question: *which app is calling*.

On a device with multiple installed apps, any of them can open a connection to `127.0.0.1:<port>`. TLS client certs are awkward on mobile (no natural keystore for app-scoped certs). Capability grants cannot be based on "whoever reaches the port first".

Both Android and iOS expose signed identity metadata per installed app:

- **Android**: the package signature (the key the APK was signed with, exposed via `PackageManager.getPackageInfo(..., GET_SIGNING_CERTIFICATES)`).
- **iOS**: the code-signing identity and team ID (exposed via `SecCodeCopyGuestWithAttributes` for the connecting process).

The enclave can read these attributes for the calling process and verify that the app is on an allow-list of registered fintech apps (registration happens out-of-band; not covered by this ADR). A signed handshake combines these attributes with a fresh challenge to prevent replay.

## Decision

On every new SDK connection (HTTPS or WSS), the enclave performs a signed handshake before accepting any application-level request:

1. **Enclave issues a challenge**: 32 random bytes, timestamped, signed with the enclave's identity key.
2. **SDK attaches app identity**: the calling app includes its platform-signed identity attestation. On Android, the Package Manager signature plus the Play Integrity token. On iOS, the code-signing identity plus the App Attest assertion.
3. **Enclave verifies**:
   - Challenge freshness (rejected if older than 30s).
   - Platform attestation chain (Google Play Integrity root for Android; Apple App Attest root for iOS).
   - App identity matches a registered entry in the enclave's capability table.
4. **Enclave issues capability scopes**: a short-lived token (TTL 1 hour, re-handshake to refresh) carrying the scopes the app is permitted to request (`sign`, `submitTx`, `getBalance`, `subscribe:<event>`).

The SDK stores the capability token in memory (never persisted) and attaches it to every subsequent request. The enclave validates scope per call. Scope-violating calls return `CapabilityDenied` (see `errors.ts`).

## Consequences

- Apps not registered with the enclave cannot request signed operations, even if they reach the loopback port. This is the real trust gate.
- Registration is an operational concern, not a protocol concern. The first-run UX (how a fintech app gets itself registered with the enclave) is covered in a separate design doc.
- Capability tokens are short-lived. Re-handshakes happen transparently inside the SDK when a call returns "token expired". Callers do not see this.
- Platform attestation roots (Google, Apple) are trusted transitively. If either vendor's root rotates or is compromised, the enclave's trust-root config needs updating; this is a release-scale concern, not a per-app one.
- Tampered apps fail platform attestation and therefore fail the handshake. This includes rooted / jailbroken devices where Play Integrity or App Attest refuses to issue a valid assertion. That is the intended posture.

## References

- Plan file: `/home/dassie/.claude/plans/frolicking-juggling-giraffe.md`.
- ADR-001: Public distribution (why registry gating is not the trust gate).
- ADR-002: Dual-protocol client (TLS pinning that the handshake sits on top of).
- `cerebral-node/docs/adr/adr-009-fintech-ipc-dual-protocol.md` (enclave-side counterpart).
