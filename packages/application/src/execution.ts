/**
 * Attempt-scoped execution controller and all-settled worker pool
 * (remediation directive §4).
 *
 * The pool replaces the fail-fast `Promise.all` worker pattern: a terminal
 * branch failure records the failure, aborts the attempt controller, stops
 * scheduling new branches, lets already-running branches observe the abort,
 * and waits until every started branch settles. Only after the barrier
 * finishes may the attempt be failed or cancelled.
 */

import { OpportunityDeadlineExceededError, abortReasonError } from '../../domain/src/cancellation.js';

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

export type ExecutionFailureKind =
  | 'activity_failure'
  | 'provider_timeout'
  | 'provider_transport'
  | 'provider_request_rejected'
  | 'provider_rate_limited'
  | 'provider_unavailable'
  | 'provider_configuration'
  | 'cancelled'
  | 'fenced'
  | 'hold_required'
  | 'lease_lost'
  | 'context_hard_stop'
  | 'validation_failure'
  | 'terminal_run_failure';

/** Structured HTTP context preserved from a provider failure (§17). */
export interface ExecutionHttpMetadata {
  status?: number;
  responseSnippet?: string;
  retryAfterSeconds?: number;
  providerRequestId?: string;
}

/** Typed execution failure carrying a classification for terminalization. */
export class ExecutionError extends Error {
  readonly kind: ExecutionFailureKind;
  /** Original harness error code (e.g. `context_hard_stop`), when present. */
  readonly code?: string;
  /** Delegate the failure belongs to, when the source error carried one. */
  readonly delegateId?: string;
  /** Structured HTTP metadata when the failure came from an HTTP response. */
  readonly http?: ExecutionHttpMetadata;
  constructor(kind: ExecutionFailureKind, message: string, options?: { cause?: unknown; code?: string; delegateId?: string; http?: ExecutionHttpMetadata }) {
    super(message, options);
    this.name = 'ExecutionError';
    this.kind = kind;
    if (options?.code !== undefined) this.code = options.code;
    if (options?.delegateId !== undefined) this.delegateId = options.delegateId;
    if (options?.http !== undefined) this.http = options.http;
  }
}

/** Error codes produced by the harness that map to a failure kind. */
const CODE_KINDS: Record<string, ExecutionFailureKind> = {
  // §hold: a step cannot run until the operator issues a Journey boundary
  // action — classified so advance() pauses instead of failing the run.
  HOLD_REQUIRED: 'hold_required',
  fencing: 'fenced',
  fence: 'fenced',
  worker_fenced: 'fenced',
  stale_execution: 'fenced',
  stale_attempt_state: 'fenced',
  context_hard_stop: 'context_hard_stop',
  lease_lost: 'lease_lost',
  // Phase B (§6): the durable commit fence rejected the commit because a
  // stop_now was durably accepted — terminalize like a local abort, never
  // like a worker takeover (the attempt is cancelled, not abandoned).
  stop_requested: 'cancelled',
  // Phase B (§11): attempt activation raced a control intent (pause or
  // stop) — the atomic gate refused to open; the coordinator re-reads the
  // control row and pauses. Fenced (the attempt never became active).
  attempt_opening_blocked: 'fenced',
  timeout: 'provider_timeout',
  provider_timeout: 'provider_timeout',
  transport: 'provider_transport',
  provider_transport: 'provider_transport',
  // §corrective S7: the provider rejected the request/capability (HTTP 4xx).
  provider_request_rejected: 'provider_request_rejected',
  // §17 structural: typed provider failure codes produced by the adapter.
  provider_rate_limited: 'provider_rate_limited',
  provider_unavailable: 'provider_unavailable',
  provider_configuration: 'provider_configuration',
  opportunity_deadline_exceeded: 'provider_timeout',
  tool_unavailable: 'validation_failure',
  duplicate_tool_call: 'validation_failure',
  duplicate_mutation: 'validation_failure',
  revision_conflict: 'validation_failure',
  content_too_large: 'validation_failure',
  budget_exhausted: 'validation_failure',
  invalid_arguments: 'validation_failure',
  tool_protocol_violation: 'validation_failure',
  provider_call_id_conflict: 'validation_failure',
};

const TRANSPORT_MARKERS = ['fetch failed', 'network', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'Unexpected token', 'socket hang up'];

/** Throw a typed cancellation error when the attempt signal has aborted. */
export function assertActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReasonError(signal.reason);
}

/** Classify any thrown value into an `ExecutionError`. */
export function toExecutionError(error: unknown): ExecutionError {
  if (error instanceof ExecutionError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as Error & { code?: string }).code;
  const delegateId = (err as Error & { delegateId?: string }).delegateId;
  // §17: structured HTTP metadata travels with the typed error — the
  // settlement policy keys on `http.status`, never on message text.
  const http = (err as Error & { http?: ExecutionHttpMetadata }).http;
  // §15.3: a provider-class error (ProviderHttpError and its duck-typed
  // equivalents) carries the metadata as FIELDS, not under `.http` —
  // bridge them so status/Retry-After/request-id survive the conversion
  // into the execution layer (the transient-400 settlement policy and the
  // incident recorder consume them).
  let providerHttp: ExecutionHttpMetadata | undefined;
  if ((err as { status?: number }).status !== undefined) {
    providerHttp = {
      status: (err as { status?: number }).status as number,
      ...((err as { responseSnippet?: string }).responseSnippet !== undefined ? { responseSnippet: (err as { responseSnippet?: string }).responseSnippet } : {}),
      ...((err as { retryAfterSeconds?: number }).retryAfterSeconds !== undefined ? { retryAfterSeconds: (err as { retryAfterSeconds?: number }).retryAfterSeconds } : {}),
      ...((err as { providerRequestId?: string }).providerRequestId !== undefined ? { providerRequestId: (err as { providerRequestId?: string }).providerRequestId } : {}),
    };
  }
  const options = { cause: err, ...(code !== undefined ? { code } : {}), ...(delegateId !== undefined ? { delegateId } : {}), ...(http !== undefined && Object.keys(http).length > 0 ? { http } : providerHttp !== undefined ? { http: providerHttp } : {}) };
  if (err instanceof OpportunityDeadlineExceededError || err.name === 'OpportunityDeadlineExceededError') {
    return new ExecutionError('provider_timeout', err.message, options);
  }
  // §audit EXEC-01: per-request AbortSignal.timeout() surfaces a DOMException
  // named TimeoutError — a provider timeout, not a cancellation. Parent
  // attempt cancellation surfaces as AbortError (abortReasonError) and is
  // classified cancelled.
  if (err.name === 'TimeoutError') {
    return new ExecutionError('provider_timeout', err.message, options);
  }
  if (err.name === 'AbortError' || code === 'ABORT_ERR') {
    return new ExecutionError('cancelled', err.message, options);
  }
  if (code && CODE_KINDS[code]) return new ExecutionError(CODE_KINDS[code], err.message, options);
  if (TRANSPORT_MARKERS.some((marker) => err.message.includes(marker))) {
    return new ExecutionError('provider_transport', err.message, options);
  }
  return new ExecutionError('activity_failure', err.message, options);
}

// ---------------------------------------------------------------------------
// Attempt-scoped execution context
// ---------------------------------------------------------------------------

/** The execution controller shared by every activity in one step attempt. */
export interface AttemptExecutionContext {
  attemptId: string;
  signal: AbortSignal;
  abort(reason?: unknown): void;
  deadlineAt: number;
}

/** Sentinel abort reason used when `stop_now` is requested. */
export const STOP_NOW_REASON = 'stop_now_requested';

/** §10.1: sentinel abort reason for a heartbeat CAS failure — the local
 * worker lost the lease to another process; abort the attempt with this
 * stable reason so the lifecycle classifies it as fenced/lease-lost. */
export const LEASE_LOST_REASON = 'lease_lost';

// ---------------------------------------------------------------------------
// All-settled worker pool
// ---------------------------------------------------------------------------

export type ActivitySettlement<T> =
  | { status: 'fulfilled'; index: number; value: T }
  | { status: 'rejected'; index: number; error: Error }
  | { status: 'cancelled'; index: number; reason: string };

/**
 * Deterministic all-settled worker pool (§4.3).
 *
 * - preserves the original item order in the returned array;
 * - starts at most `concurrency` branches simultaneously;
 * - a terminal (non-cancelled) branch failure aborts `controller`, stops
 *   scheduling new branches, and waits for every started branch to settle;
 * - never-started scheduled branches settle as `cancelled`;
 * - branches that observe the abort and reject with a cancelled error also
 *   settle as `cancelled`.
 */
export async function settleActivities<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  controller: AttemptExecutionContext,
  execute: (item: TInput, index: number) => Promise<TOutput>,
): Promise<ActivitySettlement<TOutput>[]> {
  const results: ActivitySettlement<TOutput>[] = items.map((_, index) => ({ status: 'cancelled', index, reason: 'never_started' }));
  if (items.length === 0) return results;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  let terminal: ExecutionError | undefined;
  const worker = async (): Promise<void> => {
    while (true) {
      if (terminal || controller.signal.aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        const value = await execute(items[index]!, index);
        results[index] = { status: 'fulfilled', index, value };
      } catch (error) {
        const failure = toExecutionError(error);
        if (failure.kind === 'cancelled') {
          results[index] = { status: 'cancelled', index, reason: failure.message };
          continue;
        }
        results[index] = { status: 'rejected', index, error: failure };
        if (!terminal) {
          terminal = failure;
          controller.abort(failure);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
