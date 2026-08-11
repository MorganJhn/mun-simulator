/**
 * §audit API-02 (§7): one application error taxonomy. Every command/query
 * throws one of these typed errors; the API error handler maps them to
 * status codes by type, and any code string is preserved for protocol
 * fidelity. `appError(code, message, options?)` keeps legacy `{ code }`
 * throwing sites on the same taxonomy without rewriting every call.
 */

export class NotFoundError extends Error {
  readonly code: string;
  constructor(message: string, code = 'not_found') {
    super(message);
    this.name = 'NotFoundError';
    this.code = code;
  }
}

export class ForbiddenError extends Error {
  readonly code: string;
  constructor(message: string, code = 'forbidden') {
    super(message);
    this.name = 'ForbiddenError';
    this.code = code;
  }
}

export class ConflictError extends Error {
  readonly code: string;
  constructor(message: string, code = 'conflict') {
    super(message);
    this.name = 'ConflictError';
    this.code = code;
  }
}

export class ValidationError extends Error {
  readonly code: string;
  constructor(message: string, code = 'invalid_request') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

/** The caller's expectation (revision, step, attempt, window) is stale. */
export class StaleExpectationError extends ConflictError {
  constructor(message: string, code = 'stale_expectations') {
    super(message, code);
    this.name = 'StaleExpectationError';
  }
}

export class ProviderError extends Error {
  readonly code: string;
  constructor(message: string, code = 'provider_error') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
  }
}

export class InternalInvariantError extends Error {
  readonly code: string;
  constructor(message: string, code = 'internal_invariant') {
    super(message);
    this.name = 'InternalInvariantError';
    this.code = code;
  }
}

/** A read cannot safely continue until the durable projection recovers. */
export class ProjectionUnavailableError extends Error {
  readonly code = 'projection_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'ProjectionUnavailableError';
  }
}

export type AppError = NotFoundError | ForbiddenError | ConflictError | ValidationError | ProviderError | InternalInvariantError | ProjectionUnavailableError;

/** Build a typed error from a legacy `{ code }` convention (or classify a
 * plain Error), so existing throw sites land in the taxonomy. */
export function appError(message: string, code?: string): AppError {
  switch (code) {
    case undefined:
    case 'internal_invariant':
    case 'duplicate_tool_call':
      return new InternalInvariantError(message, code ?? 'internal_invariant');
    case 'not_found':
    case 'run_not_found':
      return new NotFoundError(message, code);
    case 'visibility_forbidden':
    case 'delegate_control_forbidden':
    case 'principal_required':
    case 'run_access_forbidden':
      return new ForbiddenError(message, code);
    case 'invalid_request':
    case 'invalid_submission':
    case 'content_hash_mismatch':
    case 'invalid_status_transition':
    case 'document_not_editable':
    case 'invalid_document_template':
    case 'document_template_missing':
    case 'document_template_type_mismatch':
    case 'provider_credential_origin_forbidden':
      return new ValidationError(message, code);
    case 'room_state_conflict':
    case 'opportunity_conflict':
    case 'revision_conflict':
    case 'idempotency_conflict':
    case 'create_reservation_lost':
    case 'create_reservation_fenced':
    case 'create_failed':
    case 'duplicate_resolved_proposal':
    case 'conflict_cycle_limit':
    case 'command_record_lost':
    case 'run_worker_alive':
    case 'run_busy':
    case 'run_completed':
    case 'recovery_conflict':
    case 'document_not_approved':
    case 'document_template_builtin':
    case 'stale_expectations':
    case 'stale_execution':
    case 'worker_fenced':
      return code === 'stale_expectations' || code === 'stale_execution' || code === 'worker_fenced'
        ? new StaleExpectationError(message, code)
        : new ConflictError(message, code);
    case 'provider_capability_error':
    case 'provider_transport':
    case 'provider_timeout':
    case 'provider_request_rejected':
    case 'provider_error':
      return new ProviderError(message, code);
    default:
      return new InternalInvariantError(message, code ?? 'internal_invariant');
  }
}

export interface HttpErrorView {
  status: number;
  code: string;
  message: string;
  details: Record<string, unknown>;
}

/** §corrective S12: ONE error→HTTP mapping for the whole API — no
 * route-local status ladders, no message sniffing. Typed application
 * errors decide the status by class; legacy `{ code }` errors classify
 * through the appError table; Fastify validation is 400; an explicit
 * statusCode (Fastify route 404s) passes through; everything else is a
 * redacted 500. */
export function toHttpError(error: unknown): HttpErrorView {
  const known = error as Error & { code?: string; validation?: unknown; statusCode?: unknown; details?: unknown };
  const message = known.message ?? String(error);
  if (known.validation !== undefined) return { status: 400, code: 'invalid_request', message, details: {} };
  const typed = (status: number, code: string, redact = false): HttpErrorView => ({
    status,
    code: known.code ?? code,
    message: redact ? 'The server could not complete the request.' : message,
    details: redact ? {} : ((known.details as Record<string, unknown> | null | undefined) ?? {}),
  });
  if (error instanceof NotFoundError) return typed(404, 'not_found');
  if (error instanceof ForbiddenError) return typed(403, 'forbidden');
  if (error instanceof StaleExpectationError) return typed(409, 'stale_expectations');
  if (error instanceof ConflictError) return typed(409, 'conflict');
  if (error instanceof ValidationError) return typed(400, 'invalid_request');
  // §corrective S7: provider failure taxonomy — transport → 502, timeout →
  // 504, request/capability rejection → 422 (the "appropriate 4xx").
  if (error instanceof ProviderError) {
    if (error.code === 'provider_transport') return typed(502, 'provider_transport');
    if (error.code === 'provider_timeout') return typed(504, 'provider_timeout');
    return typed(422, error.code ?? 'provider_error');
  }
  if (error instanceof ProjectionUnavailableError) return typed(503, 'projection_unavailable');
  if (error instanceof InternalInvariantError) return typed(500, 'internal_invariant', true);
  if (typeof known.statusCode === 'number' && known.statusCode >= 400 && known.statusCode < 600) return typed(known.statusCode, 'internal_error');
  if (typeof known.code === 'string') return toHttpError(appError(message, known.code));
  return typed(500, 'internal_error', true);
}
