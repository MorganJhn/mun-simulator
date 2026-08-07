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

export type AppError = NotFoundError | ForbiddenError | ConflictError | ValidationError | ProviderError | InternalInvariantError;

/** Build a typed error from a legacy `{ code }` convention (or classify a
 * plain Error), so existing throw sites land in the taxonomy. */
export function appError(message: string, code?: string): AppError {
  switch (code) {
    case undefined:
    case 'internal_invariant':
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
    case 'document_not_approved':
      return new ValidationError(message, code);
    case 'room_state_conflict':
    case 'opportunity_conflict':
    case 'revision_conflict':
    case 'idempotency_conflict':
    case 'create_reservation_lost':
    case 'create_failed':
    case 'duplicate_resolved_proposal':
    case 'conflict_cycle_limit':
    case 'command_record_lost':
    case 'run_worker_alive':
    case 'run_busy':
    case 'stale_expectations':
    case 'stale_execution':
    case 'worker_fenced':
      return code === 'stale_expectations' || code === 'stale_execution' || code === 'worker_fenced'
        ? new StaleExpectationError(message, code)
        : new ConflictError(message, code);
    case 'provider_capability_error':
    case 'provider_transport':
    case 'provider_timeout':
      return new ProviderError(message, code);
    default:
      return new InternalInvariantError(message, code ?? 'internal_invariant');
  }
}
