import { describe, expect, it } from 'vitest';
import { ExecutionError } from '../../packages/application/src/execution.js';
import { preparationCircuitDecision, preparationFailureDisposition, preparationParkDecision, settlementPolicy } from '../../packages/application/src/execution/settlement-policy.js';
import { ProviderHttpError, providerFailureCodeForStatus } from '../../packages/providers/src/http-error.js';
import { toExecutionError } from '../../packages/application/src/execution.js';

const conference = { phase: 'conference' as const, reason: 'motion_intent' as const };
const prep = { phase: 'preparation' as const, reason: 'preparation_research' as const };

function failure(kind: Parameters<typeof settlementPolicy>[0]['kind'] extends infer K ? (K & string) : never, message = 'boom', http?: { status?: number }): ExecutionError {
  return new ExecutionError(kind as never, message, { http: http as never });
}

describe('settlement policy (§4): conference fallback eligibility', () => {
  it('provider transport failure → fallback', () => {
    const d = settlementPolicy(failure('provider_transport'), conference);
    expect(d).toMatchObject({ action: 'fallback', incidentKind: 'provider_transport', retryable: true });
  });
  it('provider timeout → fallback', () => {
    expect(settlementPolicy(failure('provider_timeout'), conference)).toMatchObject({ action: 'fallback', incidentKind: 'provider_timeout' });
  });
  it('provider rate limit → fallback', () => {
    expect(settlementPolicy(failure('provider_rate_limited'), conference)).toMatchObject({ action: 'fallback', incidentKind: 'provider_rate_limited' });
  });
  it('provider unavailable → fallback', () => {
    expect(settlementPolicy(failure('provider_unavailable'), conference)).toMatchObject({ action: 'fallback', incidentKind: 'provider_unavailable' });
  });
  it('transient-gateway 400 rejection → fallback (structured status only)', () => {
    const d = settlementPolicy(failure('provider_request_rejected', 'Provider request failed: 400', { status: 400 }), conference);
    expect(d).toMatchObject({ action: 'fallback', incidentKind: 'provider_request_rejected', retryable: true });
  });
  it('deterministic 4xx rejection (422) → propagates', () => {
    expect(settlementPolicy(failure('provider_request_rejected', 'Provider request rejected: 422', { status: 422 }), conference).action).toBe('propagate');
  });
  it('rejection without structured status → propagates (never guessed from text)', () => {
    expect(settlementPolicy(failure('provider_request_rejected', 'Provider request failed: 400'), conference).action).toBe('propagate');
  });
  it('cancellation → propagates', () => {
    expect(settlementPolicy(failure('cancelled'), conference).action).toBe('propagate');
  });
  it('validation failure → propagates', () => {
    expect(settlementPolicy(failure('validation_failure'), conference).action).toBe('propagate');
  });
  it('fenced/stale execution → propagates', () => {
    expect(settlementPolicy(failure('fenced'), conference).action).toBe('propagate');
  });
  it('hold required → propagates', () => {
    expect(settlementPolicy(failure('hold_required'), conference).action).toBe('propagate');
  });
  it('context hard stop → propagates', () => {
    expect(settlementPolicy(failure('context_hard_stop'), conference).action).toBe('propagate');
  });
  it('terminal run failure → propagates', () => {
    expect(settlementPolicy(failure('terminal_run_failure'), conference).action).toBe('propagate');
  });
  it('arbitrary internal activity failure → propagates (never transport noise)', () => {
    expect(settlementPolicy(failure('activity_failure', 'programming error'), conference).action).toBe('propagate');
  });
  it('lease lost → propagates', () => {
    expect(settlementPolicy(failure('lease_lost'), conference).action).toBe('propagate');
  });
  it('preparation phase never settles with a synthetic fallback', () => {
    expect(settlementPolicy(failure('provider_transport'), prep).action).toBe('propagate');
  });
});

describe('preparation failure disposition (§20)', () => {
  it('transport/timeout/rate-limit/unavailable increment the transient count', () => {
    for (const kind of ['provider_transport', 'provider_timeout', 'provider_rate_limited', 'provider_unavailable'] as const) {
      const d = preparationFailureDisposition(failure(kind));
      expect(d.transient).toBe(true);
      expect(d.config).toBe(false);
      expect(d.nonProvider).toBe(false);
      expect(d.affectsCircuit).toBe(true);
    }
  });
  it('provider_configuration parks immediately', () => {
    const d = preparationFailureDisposition(failure('provider_configuration'));
    expect(d).toMatchObject({ incidentKind: 'provider_configuration', config: true, transient: false });
  });
  it('401/403 rejections classify as configuration (structured status)', () => {
    expect(preparationFailureDisposition(failure('provider_request_rejected', 'x', { status: 401 })).config).toBe(true);
    expect(preparationFailureDisposition(failure('provider_request_rejected', 'x', { status: 403 })).config).toBe(true);
  });
  it('400 rejection follows the gateway-transient policy', () => {
    const d = preparationFailureDisposition(failure('provider_request_rejected', 'x', { status: 400 }));
    expect(d).toMatchObject({ incidentKind: 'provider_request_rejected', transient: true, config: false });
  });
  it('deterministic 4xx rejection parks (a refused request will not recover)', () => {
    const d = preparationFailureDisposition(failure('provider_request_rejected', 'x', { status: 422 }));
    expect(d).toMatchObject({ deterministicRejection: true, transient: false, config: false });
  });
  it('non-provider failures never become incidents and never affect the circuit', () => {
    for (const kind of ['validation_failure', 'fenced', 'hold_required', 'context_hard_stop', 'activity_failure', 'terminal_run_failure', 'cancelled'] as const) {
      const d = preparationFailureDisposition(failure(kind));
      expect(d.nonProvider).toBe(true);
      expect(d.incidentKind).toBeNull();
      expect(d.affectsCircuit).toBe(false);
    }
  });
  // §20 TABLE-DRIVEN policy matrix: every failure kind × its five effects
  // (increment transient count / park immediately / reset after success /
  // open a round-level circuit / never affect the circuit).
  const dispositionMatrix: Array<{ kind: string; status?: number; incidentKind: string | null; transient: boolean; config: boolean; deterministicRejection: boolean; nonProvider: boolean; affectsCircuit: boolean }> = [
    { kind: 'provider_transport', incidentKind: 'provider_transport', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_timeout', incidentKind: 'provider_timeout', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_rate_limited', incidentKind: 'provider_rate_limited', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_unavailable', incidentKind: 'provider_unavailable', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_configuration', incidentKind: 'provider_configuration', transient: false, config: true, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', status: 400, incidentKind: 'provider_request_rejected', transient: true, config: false, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', status: 401, incidentKind: 'provider_configuration', transient: false, config: true, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', status: 403, incidentKind: 'provider_configuration', transient: false, config: true, deterministicRejection: false, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', status: 408, incidentKind: 'provider_request_rejected', transient: false, config: false, deterministicRejection: true, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', status: 422, incidentKind: 'provider_request_rejected', transient: false, config: false, deterministicRejection: true, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', status: 500, incidentKind: 'provider_request_rejected', transient: false, config: false, deterministicRejection: true, nonProvider: false, affectsCircuit: true },
    { kind: 'provider_request_rejected', incidentKind: 'provider_request_rejected', transient: false, config: false, deterministicRejection: true, nonProvider: false, affectsCircuit: true },
    { kind: 'validation_failure', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'fenced', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'hold_required', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'context_hard_stop', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'activity_failure', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'terminal_run_failure', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'cancelled', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
    { kind: 'lease_lost', incidentKind: null, transient: false, config: false, deterministicRejection: false, nonProvider: true, affectsCircuit: false },
  ];
  it('policy matrix: every failure kind has exactly the documented effects', () => {
    for (const row of dispositionMatrix) {
      const d = preparationFailureDisposition(failure(row.kind as never, 'boom', row.status !== undefined ? { status: row.status } : undefined));
      expect(d, `${row.kind}${row.status !== undefined ? ` ${row.status}` : ''}`).toMatchObject({
        incidentKind: row.incidentKind, transient: row.transient, config: row.config, deterministicRejection: row.deterministicRejection, nonProvider: row.nonProvider, affectsCircuit: row.affectsCircuit,
      });
    }
  });
  it('park decision: config/deterministic park immediately; transients park only at 3 consecutive', () => {
    const config = preparationFailureDisposition(failure('provider_configuration'));
    const deterministic = preparationFailureDisposition(failure('provider_request_rejected', 'x', { status: 422 }));
    const transient = preparationFailureDisposition(failure('provider_transport'));
    expect(preparationParkDecision(config, 1)).toBe(true);
    expect(preparationParkDecision(deterministic, 1)).toBe(true);
    expect(preparationParkDecision(transient, 1)).toBe(false);
    expect(preparationParkDecision(transient, 2)).toBe(false);
    expect(preparationParkDecision(transient, 3)).toBe(true);
    expect(preparationParkDecision(transient, 4)).toBe(true);
    expect(() => preparationParkDecision(preparationFailureDisposition(failure('validation_failure')), 1)).toThrow();
  });
  it('circuit decision: config opens; meltdown opens; majority-of-pending opens; a clean round re-arms', () => {
    const t = (delegateId: string) => ({ kind: 'provider_transport', delegateId });
    const c = (delegateId: string) => ({ kind: 'provider_configuration', delegateId });
    // A clean round never opens the circuit.
    expect(preparationCircuitDecision([], 5)).toBe(false);
    // A single transient failure never opens it either.
    expect(preparationCircuitDecision([t('a')], 5)).toBe(false);
    // Any config failure opens immediately.
    expect(preparationCircuitDecision([c('a')], 5)).toBe(true);
    // ≥3 failures across ≥2 delegates (infrastructure meltdown) opens.
    expect(preparationCircuitDecision([t('a'), t('a'), t('b')], 5)).toBe(true);
    // A delegate fails at most once per round, so ≥3 failures always span
    // ≥3 distinct delegates — the "3 on one delegate" input is impossible.
    // Majority of still-pending delegates (ceil): 2 failures with 2 or 3
    // pending opens; 2 with 4 pending opens (half, rounding up); 2 with 5
    // pending stays below the majority.
    expect(preparationCircuitDecision([t('a'), t('b')], 2)).toBe(true);
    expect(preparationCircuitDecision([t('a'), t('b')], 3)).toBe(true);
    expect(preparationCircuitDecision([t('a'), t('b')], 4)).toBe(true);
    expect(preparationCircuitDecision([t('a'), t('b')], 5)).toBe(false);
    expect(preparationCircuitDecision([t('a'), t('b')], 0)).toBe(false);
  });
});

describe('provider HTTP error (§17)', () => {
  it('classifies status codes into typed failure codes', () => {
    expect(providerFailureCodeForStatus(400)).toBe('provider_request_rejected');
    expect(providerFailureCodeForStatus(401)).toBe('provider_configuration');
    expect(providerFailureCodeForStatus(403)).toBe('provider_configuration');
    expect(providerFailureCodeForStatus(408)).toBe('provider_timeout');
    expect(providerFailureCodeForStatus(429)).toBe('provider_rate_limited');
    expect(providerFailureCodeForStatus(500)).toBe('provider_unavailable');
    expect(providerFailureCodeForStatus(503)).toBe('provider_unavailable');
    expect(providerFailureCodeForStatus(422)).toBe('provider_request_rejected');
  });
  it('carries structured metadata (status, snippet, retry-after)', () => {
    const error = new ProviderHttpError('provider_rate_limited', 'Provider request failed: 429 (slow down)', { status: 429, responseSnippet: 'slow down', retryAfterSeconds: 12 });
    expect(error.status).toBe(429);
    expect(error.responseSnippet).toBe('slow down');
    expect(error.retryAfterSeconds).toBe(12);
    expect(error.http).toEqual({ status: 429, responseSnippet: 'slow down', retryAfterSeconds: 12 });
  });
  it('toExecutionError preserves the structured metadata', () => {
    const error = new ProviderHttpError('provider_request_rejected', 'Provider request failed: 400 (gateway)', { status: 400, responseSnippet: 'gateway' });
    const classified = toExecutionError(error);
    expect(classified.kind).toBe('provider_request_rejected');
    expect(classified.http?.status).toBe(400);
    expect(classified.http?.responseSnippet).toBe('gateway');
  });
  it('toExecutionError maps the new typed codes to kinds', () => {
    expect(toExecutionError(new ProviderHttpError('provider_rate_limited', 'x', { status: 429 })).kind).toBe('provider_rate_limited');
    expect(toExecutionError(new ProviderHttpError('provider_unavailable', 'x', { status: 503 })).kind).toBe('provider_unavailable');
    expect(toExecutionError(new ProviderHttpError('provider_configuration', 'x', { status: 401 })).kind).toBe('provider_configuration');
    expect(toExecutionError(new ProviderHttpError('provider_timeout', 'x', { status: 408 })).kind).toBe('provider_timeout');
  });
});
