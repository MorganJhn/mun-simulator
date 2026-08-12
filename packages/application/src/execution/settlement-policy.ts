/**
 * Typed failure settlement policy (§4 structural remediation).
 *
 * One place decides whether a delegate failure may be settled with a
 * synthetic fallback (conference answers), must propagate, or counts as
 * preparation noise. Unknown failures, validation bugs, fencing, holds,
 * context hard stops, and internal invariant violations always propagate:
 * a broken conference must fail loudly, never silently abstain.
 */
import type { InvocationReason } from '../../../contracts/src/index.js';
import { ExecutionError, type ExecutionFailureKind } from '../execution.js';

/** Failure kinds the provider adapter classifies (incident taxonomy). */
export type ProviderIncidentKind =
  | 'provider_transport'
  | 'provider_timeout'
  | 'provider_rate_limited'
  | 'provider_unavailable'
  | 'provider_configuration'
  | 'provider_request_rejected';

export type FailureSettlementDecision =
  | {
      action: 'propagate';
      failure: ExecutionError;
    }
  | {
      action: 'fallback';
      failure: ExecutionError;
      incidentKind: ProviderIncidentKind;
      retryable: boolean;
    };

export interface SettlementContext {
  phase: 'preparation' | 'conference';
  reason: InvocationReason;
}

/** Provider-side availability failures eligible for conference fallback. */
const FALLBACK_ELIGIBLE_KINDS: ReadonlySet<ExecutionFailureKind> = new Set<ExecutionFailureKind>([
  'provider_transport',
  'provider_timeout',
  'provider_rate_limited',
  'provider_unavailable',
]);

/**
 * Decide how a delegate failure settles during a conference opportunity.
 *
 * Fallback eligibility is limited to the provider-availability class. A
 * `provider_request_rejected` failure is eligible ONLY when the structured
 * HTTP metadata identifies the gateway's classified transient 400 (the
 * same policy the retry engine implements: bounded retries, then settle).
 * Any other rejection, and every non-provider failure, propagates.
 */
export function settlementPolicy(failure: ExecutionError, context: SettlementContext): FailureSettlementDecision {
  if (failure.kind === 'cancelled') return { action: 'propagate', failure };
  if (context.phase === 'conference') {
    if (FALLBACK_ELIGIBLE_KINDS.has(failure.kind)) {
      return { action: 'fallback', failure, incidentKind: failure.kind as ProviderIncidentKind, retryable: true };
    }
    if (failure.kind === 'provider_request_rejected') {
      // §transient-400: only a structured 400 is gateway-transient noise.
      // Other 4xx are deterministic rejections and must propagate.
      const status = failure.http?.status;
      if (status === 400) return { action: 'fallback', failure, incidentKind: 'provider_request_rejected', retryable: true };
      return { action: 'propagate', failure };
    }
    return { action: 'propagate', failure };
  }
  // Preparation has no synthetic fallback settlement — the round handler
  // classifies via preparationFailureDisposition. Non-provider failures
  // propagate so bugs stay visible.
  if (failure.kind === 'provider_transport' || failure.kind === 'provider_timeout' || failure.kind === 'provider_rate_limited' || failure.kind === 'provider_unavailable' || failure.kind === 'provider_configuration' || failure.kind === 'provider_request_rejected') {
    return { action: 'propagate', failure };
  }
  return { action: 'propagate', failure };
}

/** How a preparation-round failure affects the delegate and the circuit. */
export type PreparationFailureDisposition = {
  /** Recorded incident kind (null when the failure is not provider-side). */
  incidentKind: ProviderIncidentKind | null;
  /** Transient provider noise: increments the consecutive-failure count. */
  transient: boolean;
  /** Configuration/capability rejection: parks the delegate immediately. */
  config: boolean;
  /** Deterministic rejection: parks (retrying cannot fix a refused request). */
  deterministicRejection: boolean;
  /** Non-provider failure: must never become transport noise. */
  nonProvider: boolean;
  /** Never affects the circuit (non-provider classes). */
  affectsCircuit: boolean;
};

/** Classify a preparation failure from the typed error + structured HTTP
 * metadata. Auth rejections (401/403) are configuration; 400 follows the
 * explicit gateway-transient policy; every other kind is typed, never
 * regex-matched from message text. */
export function preparationFailureDisposition(failure: ExecutionError): PreparationFailureDisposition {
  switch (failure.kind) {
    case 'provider_configuration':
      return { incidentKind: 'provider_configuration', transient: false, config: true, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
    case 'provider_timeout':
      return { incidentKind: 'provider_timeout', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
    case 'provider_rate_limited':
      return { incidentKind: 'provider_rate_limited', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
    case 'provider_unavailable':
      return { incidentKind: 'provider_unavailable', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
    case 'provider_transport':
      return { incidentKind: 'provider_transport', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
    case 'provider_request_rejected': {
      const status = failure.http?.status;
      if (status === 401 || status === 403) return { incidentKind: 'provider_configuration', transient: false, config: true, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
      if (status === 400) return { incidentKind: 'provider_request_rejected', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true };
      return { incidentKind: 'provider_request_rejected', transient: false, config: false, deterministicRejection: true, nonProvider: false, affectsCircuit: true };
    }
    default:
      return { incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false };
  }
}

// ---------------------------------------------------------------------------
// §20 engine thresholds — pure, table-testable decision helpers.
// ---------------------------------------------------------------------------

/** Whether a delegate is parked after this round's failure: an auth/config
 * rejection or deterministic 4xx parks immediately; transient noise parks
 * only after 3 CONSECUTIVE failures — a single transient failure must never
 * permanently block a delegate. */
export function preparationParkDecision(disposition: PreparationFailureDisposition, consecutiveFailures: number): boolean {
  if (disposition.nonProvider) throw new Error('Non-provider failures must propagate, never park.');
  return disposition.config || disposition.deterministicRejection || consecutiveFailures >= 3;
}

/** Round-local circuit decision. The circuit is round-scoped: a clean round
 * re-arms it, and only THIS round's failures can open it. Opens on:
 *  - any provider_configuration failure (retrying cannot fix auth/capability
 *    mismatches — the operator must intervene);
 *  - ≥3 failures spread across ≥2 delegates (infrastructure meltdown);
 *  - majority failure when delegates are still pending (threshold scales
 *    with the remaining work so a small roster cannot be silently throttled). */
export function preparationCircuitDecision(roundFailures: Array<{ kind: string; delegateId: string }>, pendingCount: number): boolean {
  if (roundFailures.length === 0) return false;
  const configFailure = roundFailures.some((f) => f.kind === 'provider_configuration');
  const affected = new Set(roundFailures.map((f) => f.delegateId)).size;
  return configFailure || (roundFailures.length >= 3 && affected >= 2) || (roundFailures.length >= 2 && pendingCount > 0 && roundFailures.length >= Math.ceil(pendingCount / 2));
}
