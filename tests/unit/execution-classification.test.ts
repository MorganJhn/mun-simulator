/**
 * §audit EXEC-01: provider failure classification must distinguish:
 * - parent attempt cancellation -> cancelled;
 * - absolute opportunity deadline -> provider_timeout;
 * - per-request AbortSignal.timeout() (TimeoutError) -> provider_timeout;
 * - transport/network failure -> provider_transport.
 */
import { describe, expect, it } from 'vitest';
import { toExecutionError } from '../../packages/application/src/execution.js';
import { OpportunityDeadlineExceededError, abortReasonError } from '../../packages/domain/src/cancellation.js';

describe('provider failure classification (EXEC-01)', () => {
  it('classifies a parent attempt cancellation as cancelled', async () => {
    // Production: coordinator aborts with STOP_NOW_REASON (a string); the
    // provider converts it to a DOMException AbortError via abortReasonError.
    const parentAbort = abortReasonError('stop_now_requested');
    expect(parentAbort.name).toBe('AbortError');
    const classified = toExecutionError(parentAbort);
    expect(classified.kind).toBe('cancelled');
    // A raw AbortError (e.g. DOMException from an external abort) is also a cancellation.
    expect(toExecutionError(new DOMException('The step attempt was aborted.', 'AbortError')).kind).toBe('cancelled');
  });

  it('classifies an absolute opportunity deadline as provider_timeout', () => {
    const classified = toExecutionError(new OpportunityDeadlineExceededError());
    expect(classified.kind).toBe('provider_timeout');
  });

  it('classifies a per-request AbortSignal.timeout() as provider_timeout, not cancellation', async () => {
    // AbortSignal.timeout() aborts with a DOMException named TimeoutError —
    // exactly what OpenCodeGoAdapter.complete surfaces after retries.
    const signal = AbortSignal.timeout(1);
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    expect(signal.aborted).toBe(true);
    const reason = signal.reason as Error;
    expect(reason.name).toBe('TimeoutError');
    const classified = toExecutionError(reason);
    expect(classified.kind).toBe('provider_timeout');
    // A caller-built TimeoutError by name maps the same way.
    const manual = new Error('The operation was aborted due to timeout');
    manual.name = 'TimeoutError';
    expect(toExecutionError(manual).kind).toBe('provider_timeout');
  });

  it('classifies transport/network failures as provider_transport', () => {
    for (const message of ['fetch failed', 'ECONNREFUSED', 'socket hang up', 'Unexpected token < in JSON']) {
      expect(toExecutionError(new Error(message)).kind).toBe('provider_transport');
    }
  });

  it('preserves explicit codes already known to the classifier', () => {
    const coded = Object.assign(new Error('x'), { code: 'provider_timeout' });
    expect(toExecutionError(coded).kind).toBe('provider_timeout');
  });

  it('classifies an HTTP request rejection (4xx) as provider_request_rejected', () => {
    const rejected = Object.assign(new Error('Provider request rejected: 401'), { code: 'provider_request_rejected' });
    expect(toExecutionError(rejected).kind).toBe('provider_request_rejected');
    // The explicit code wins over the transport-marker heuristic.
    const both = Object.assign(new Error('Provider request rejected: 403 fetch failed'), { code: 'provider_request_rejected' });
    expect(toExecutionError(both).kind).toBe('provider_request_rejected');
  });

  it('§15.3: bridges provider-style error fields into execution http metadata (status, Retry-After, request id)', () => {
    // ProviderHttpError carries the metadata as FIELDS, not under `.http`;
    // the conversion must preserve it for the settlement policy and the
    // incident recorder (transient-400 eligibility keys on http.status).
    const providerError = Object.assign(new Error('Provider request failed: 429'), {
      code: 'provider_rate_limited', status: 429, retryAfterSeconds: 7, providerRequestId: 'req_abc123',
    });
    const classified = toExecutionError(providerError);
    expect(classified.kind).toBe('provider_rate_limited');
    expect(classified.http).toMatchObject({ status: 429, retryAfterSeconds: 7, providerRequestId: 'req_abc123' });
    // A plain error carries no http metadata.
    expect(toExecutionError(new Error('plain')).http).toBeUndefined();
    // An explicit `.http` object still wins over bridged fields.
    const explicit = toExecutionError(Object.assign(new Error('already structured'), { code: 'provider_unavailable', status: 500, http: { status: 503, providerRequestId: 'req_explicit' } }));
    expect(explicit.http).toMatchObject({ status: 503, providerRequestId: 'req_explicit' });
  });
});
