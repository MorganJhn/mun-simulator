import { describe, expect, it } from 'vitest';
import { ExecutionError } from '../../packages/application/src/execution.js';
import { preparationFailureDisposition, settlementPolicy } from '../../packages/application/src/execution/settlement-policy.js';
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
