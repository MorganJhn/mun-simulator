/**
 * Structured provider HTTP failures (§17 structural remediation).
 *
 * Provider errors must never be classified by regex against their message.
 * Every HTTP-derived failure carries structured metadata: status, a short
 * redacted response snippet, Retry-After, and the provider request id when
 * the gateway supplied one. The retry engine and the failure settlement
 * policy consume these fields directly.
 */

export interface ProviderHttpFailureMetadata {
  /** HTTP status that produced the failure. */
  status?: number;
  /** Short (≤200 chars), redacted gateway response snippet for diagnostics. */
  responseSnippet?: string;
  /** Retry-After seconds, when the response carried a valid value. */
  retryAfterSeconds?: number;
  /** Gateway request id (x-request-id / request-id) when supplied. */
  providerRequestId?: string;
}

/** Stable provider-side failure codes. The application's `CODE_KINDS` map
 * translates them into `ExecutionFailureKind`. */
export const PROVIDER_FAILURE_CODES = {
  /** 401/403 — credential/config rejection; never retryable. */
  configuration: 'provider_configuration',
  /** 408 — timeout-like; retryable. */
  timeout: 'provider_timeout',
  /** 429 — rate limited; retryable. */
  rateLimited: 'provider_rate_limited',
  /** 5xx — provider unavailable; retryable. */
  unavailable: 'provider_unavailable',
  /** deterministic 4xx (non-400) — the request itself was refused. */
  rejected: 'provider_request_rejected',
  /** transport/network failures (fetch level). */
  transport: 'provider_transport',
} as const;

export type ProviderFailureCode = (typeof PROVIDER_FAILURE_CODES)[keyof typeof PROVIDER_FAILURE_CODES];

/** Classify an HTTP status into a provider failure code.
 * 400 is classified `provider_request_rejected` with the metadata status
 * preserved — the gateway-transient-400 policy (retry budget + settlement
 * eligibility) is keyed on the structured status, never on message text. */
export function providerFailureCodeForStatus(status: number): ProviderFailureCode {
  if (status === 401 || status === 403) return PROVIDER_FAILURE_CODES.configuration;
  if (status === 408) return PROVIDER_FAILURE_CODES.timeout;
  if (status === 429) return PROVIDER_FAILURE_CODES.rateLimited;
  if (status >= 500) return PROVIDER_FAILURE_CODES.unavailable;
  return PROVIDER_FAILURE_CODES.rejected;
}

export class ProviderHttpError extends Error {
  readonly status?: number;
  readonly responseSnippet?: string;
  readonly retryAfterSeconds?: number;
  readonly providerRequestId?: string;
  readonly code: ProviderFailureCode;

  constructor(
    code: ProviderFailureCode,
    message: string,
    metadata: ProviderHttpFailureMetadata = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ProviderHttpError';
    this.code = code;
    if (metadata.status !== undefined) this.status = metadata.status;
    if (metadata.responseSnippet !== undefined) this.responseSnippet = metadata.responseSnippet;
    if (metadata.retryAfterSeconds !== undefined) this.retryAfterSeconds = metadata.retryAfterSeconds;
    if (metadata.providerRequestId !== undefined) this.providerRequestId = metadata.providerRequestId;
  }

  get http(): ProviderHttpFailureMetadata {
    return {
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.responseSnippet !== undefined ? { responseSnippet: this.responseSnippet } : {}),
      ...(this.retryAfterSeconds !== undefined ? { retryAfterSeconds: this.retryAfterSeconds } : {}),
      ...(this.providerRequestId !== undefined ? { providerRequestId: this.providerRequestId } : {}),
    };
  }
}
