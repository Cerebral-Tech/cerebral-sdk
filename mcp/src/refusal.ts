/** Why a call is refused, in words of this server alone. */
export class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly more: { reason?: string; retryAfterSeconds?: number } = {},
  ) {
    super(message);
  }
}
