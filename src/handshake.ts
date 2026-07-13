/**
 * Signed-handshake capability-token manager (ADR-003).
 *
 * Before the enclave will sign, it verifies the calling app's platform
 * attestation against a fresh challenge, then issues a short-lived capability
 * token. This module drives that exchange and caches the token in memory only.
 *
 * The exact `/rpc` method names and envelope shapes are provisional: the
 * enclave IPC protocol is specified in cerebral-node ADR-009, which is not yet
 * ratified. They are marked below so the wire framing can be aligned once the
 * enclave lands. The trust boundary is not provisional: the SDK never holds or
 * fabricates key material or an attestation. It only relays what the injected
 * {@link AttestationProvider} returns.
 */

import { CerebralError, CerebralErrorCode } from './errors.js';
import type { RpcTransport } from './rpc.js';
import type { AttestationProvider, CapabilityScope, CapabilityToken, Hex } from './types.js';

// PROVISIONAL (enclave-specific, pending cerebral-node ADR-009): method names.
const CHALLENGE_METHOD = 'enclave.handshake.challenge';
const COMPLETE_METHOD = 'enclave.handshake.complete';

/** Refresh a token this many milliseconds before it actually expires. */
const TOKEN_REFRESH_SKEW_MS = 5_000;

/**
 * The default attestation provider, used when the host app configures none.
 *
 * It fails every request with an actionable message, because a signed handshake
 * cannot proceed without a real platform attestation.
 */
export class UnconfiguredAttestationProvider implements AttestationProvider {
  /** Always throws {@link CerebralErrorCode.PlatformUnsupported}. */
  async getAttestation(_challenge: Hex): Promise<never> {
    throw new CerebralError(
      CerebralErrorCode.PlatformUnsupported,
      'No attestation provider configured. The signed handshake (ADR-003) requires a platform attestation before the enclave will sign. Pass `attestation` in CerebralClientOptions with an implementation that returns a Play Integrity token (Android) or an App Attest assertion (iOS).',
    );
  }
}

/** Shape of the enclave challenge response. PROVISIONAL pending ADR-009. */
interface ChallengeResponse {
  challenge: Hex;
}

/** Shape of the enclave handshake-complete response. PROVISIONAL pending ADR-009. */
interface CompleteResponse {
  token: string;
  scopes?: CapabilityScope[];
  expiresAt?: number;
  /** Time-to-live in seconds, used when the enclave returns a relative expiry. */
  ttlSeconds?: number;
}

/**
 * Obtains and caches a capability token for enclave requests.
 *
 * A single instance is shared across the transports so one handshake authorises
 * every call until the token nears expiry.
 */
export class HandshakeManager {
  private readonly rpc: RpcTransport;
  private readonly attestation: AttestationProvider;
  private token: CapabilityToken | undefined;
  private inFlight: Promise<CapabilityToken> | undefined;

  /**
   * @param rpc         Transport used to run the handshake `/rpc` calls.
   * @param attestation Provider of the platform attestation.
   */
  constructor(rpc: RpcTransport, attestation: AttestationProvider) {
    this.rpc = rpc;
    this.attestation = attestation;
  }

  /** The cached token, if one is currently held. Exposed for diagnostics and tests. */
  get current(): CapabilityToken | undefined {
    return this.token;
  }

  /** Discard the cached token so the next {@link ensureToken} runs a fresh handshake. */
  invalidate(): void {
    this.token = undefined;
  }

  /**
   * Return a valid capability token, running a handshake if none is cached or
   * the current one is near expiry. Concurrent callers share one handshake.
   *
   * @param now Current epoch milliseconds. Injectable for tests.
   * @returns A capability token valid at `now`.
   * @throws {CerebralError} `handshake_rejected` if the enclave rejects the attestation,
   *   or `platform_unsupported` if no attestation provider is configured.
   */
  async ensureToken(now: number = Date.now()): Promise<CapabilityToken> {
    if (this.token && this.token.expiresAt - TOKEN_REFRESH_SKEW_MS > now) {
      return this.token;
    }
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.runHandshake(now).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  /** Execute the challenge, attestation, and completion steps. */
  private async runHandshake(now: number): Promise<CapabilityToken> {
    const challenge = await this.requestChallenge();
    const attestation = await this.attestation.getAttestation(challenge);
    const completion = await this.completeHandshake(challenge, attestation.platform, attestation.payload);

    const expiresAt = resolveExpiry(completion, now);
    const token: CapabilityToken = {
      token: completion.token,
      scopes: completion.scopes ?? [],
      expiresAt,
    };
    this.token = token;
    return token;
  }

  /** Fetch a fresh challenge from the enclave. */
  private async requestChallenge(): Promise<Hex> {
    let response: ChallengeResponse;
    try {
      response = await this.rpc.call<ChallengeResponse>(CHALLENGE_METHOD, {});
    } catch (cause) {
      throw handshakeRejected('requesting a challenge', cause);
    }
    if (!response || typeof response.challenge !== 'string') {
      throw handshakeRejected('requesting a challenge', undefined, 'the enclave returned no challenge value');
    }
    return response.challenge;
  }

  /** Send the attested challenge back and receive a capability token. */
  private async completeHandshake(
    challenge: Hex,
    platform: string,
    payload: string,
  ): Promise<CompleteResponse> {
    let response: CompleteResponse;
    try {
      response = await this.rpc.call<CompleteResponse>(COMPLETE_METHOD, { challenge, platform, payload });
    } catch (cause) {
      throw handshakeRejected('completing the handshake', cause);
    }
    if (!response || typeof response.token !== 'string') {
      throw handshakeRejected('completing the handshake', undefined, 'the enclave returned no capability token');
    }
    return response;
  }
}

/** Resolve an absolute expiry from either an absolute or relative enclave field. */
function resolveExpiry(completion: CompleteResponse, now: number): number {
  if (typeof completion.expiresAt === 'number') {
    return completion.expiresAt;
  }
  if (typeof completion.ttlSeconds === 'number') {
    return now + completion.ttlSeconds * 1_000;
  }
  // PROVISIONAL default: ADR-003 sets a one-hour token TTL.
  return now + 60 * 60 * 1_000;
}

/** Build a {@link CerebralErrorCode.HandshakeRejected} error with context. */
function handshakeRejected(stage: string, cause?: unknown, detail?: string): CerebralError {
  if (CerebralError.is(cause) && cause.code === CerebralErrorCode.PlatformUnsupported) {
    return cause;
  }
  return new CerebralError(
    CerebralErrorCode.HandshakeRejected,
    `The signed handshake failed while ${stage}. Confirm the app is registered with the enclave and its platform attestation is valid.${detail ? ` Detail: ${detail}.` : ''}`,
    { cause, details: detail ? { detail } : undefined },
  );
}
