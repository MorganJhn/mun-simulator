/**
 * §remediation S1: cross-process create-run idempotency.
 *
 * The durable `create_run_requests` reservation row is the single source of
 * truth. A process that successfully reserves a command ID owns it and may
 * create the in-process waiter that duplicates on the SAME process await
 * (§5.3 ownership rule). A duplicate that finds no local owner must NEVER
 * manufacture a waiter — nobody in this process could resolve it — so it
 * polls the durable reservation with a bounded backoff and terminates
 * within a defined deadline. No busy-spin polling of SQLite.
 */
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { RunView } from '../../contracts/src/index.js';
import { ConflictError } from './errors.js';

export interface CreateIdempotencyOptions {
  /** Base durable-poll interval in ms (default 100). */
  pollBaseIntervalMs?: number;
  /** Poll backoff ceiling in ms (default 1000). */
  pollMaxIntervalMs?: number;
  /** Hard deadline for waiting on a foreign reservation in ms (default 15000). */
  pollDeadlineMs?: number;
}

const DEFAULT_POLL_BASE_INTERVAL_MS = 100;
const DEFAULT_POLL_MAX_INTERVAL_MS = 1_000;
const DEFAULT_POLL_DEADLINE_MS = 15_000;

interface CreateRequestRecord {
  requestHash: string;
  status: 'reserved' | 'completed' | 'failed';
  result: unknown | null;
  failure: unknown | null;
  leaseExpiresAt: string | null;
}

export class CreateRunIdempotency {
  /** In-process waiters for duplicates of a create owned by THIS process. */
  private readonly waiters = new Map<string, { promise: Promise<void>; resolveWaiter: () => void }>();
  private readonly pollBaseIntervalMs: number;
  private readonly pollMaxIntervalMs: number;
  private readonly pollDeadlineMs: number;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly bootstrap: (input: unknown, commandId: string) => Promise<RunView>,
    options?: CreateIdempotencyOptions,
  ) {
    this.pollBaseIntervalMs = options?.pollBaseIntervalMs ?? DEFAULT_POLL_BASE_INTERVAL_MS;
    this.pollMaxIntervalMs = options?.pollMaxIntervalMs ?? DEFAULT_POLL_MAX_INTERVAL_MS;
    this.pollDeadlineMs = options?.pollDeadlineMs ?? DEFAULT_POLL_DEADLINE_MS;
  }

  /** Reserve-or-replay a create command idempotently across processes. */
  async create(commandId: string, input: unknown): Promise<RunView> {
    const requestHash = sha256Canonical(input);
    if (this.store.reserveCreateRequest(commandId, requestHash)) {
      return this.bootstrapAsHolder(commandId, input);
    }
    return this.replayOrPoll(commandId, requestHash, input);
  }

  /** §5.3: only the reserving code path creates the local waiter. The
   * durable record is terminal (completed in the bootstrap transaction, or
   * failed) BEFORE the waiter resolves, so duplicates replay it. */
  private async bootstrapAsHolder(commandId: string, input: unknown): Promise<RunView> {
    let resolveWaiter!: () => void;
    const promise = new Promise<void>((resolve) => { resolveWaiter = resolve; });
    this.waiters.set(commandId, { promise, resolveWaiter });
    try {
      return await this.bootstrap(input, commandId);
    } catch (error) {
      // §5.4: record the structured failure so duplicates replay it instead
      // of hanging or silently re-attempting a doomed create.
      this.store.failCreateRequest(commandId, structuredFailure(error));
      throw error;
    } finally {
      resolveWaiter();
      if (this.waiters.get(commandId)?.resolveWaiter === resolveWaiter) this.waiters.delete(commandId);
    }
  }

  /** Duplicate path. Re-read the durable reservation and either replay a
   * terminal result, await a LOCAL owner, or — for a foreign holder —
   * poll the durable row with bounded backoff. */
  private async replayOrPoll(commandId: string, requestHash: string, input: unknown): Promise<RunView> {
    const record = this.store.getCreateRequest(commandId);
    if (!record) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
    if (record.requestHash !== requestHash) throw new ConflictError('The Idempotency-Key belongs to a different create request.', 'idempotency_conflict');
    if (record.status === 'completed') return this.replayCompleted(record);
    if (record.status === 'failed') throw this.replayFailure(record);
    if (this.leaseExpired(record.leaseExpiresAt)) {
      // §5.4: an expired lease means the previous holder is presumed dead;
      // release and reacquire under the normal reservation rules.
      this.store.releaseCreateRequest(commandId);
      return this.create(commandId, input);
    }
    const waiter = this.waiters.get(commandId);
    if (waiter) {
      try {
        await waiter.promise;
      } finally {
        if (this.waiters.get(commandId) === waiter) this.waiters.delete(commandId);
      }
      // The local owner has finished; the durable record is now terminal.
      // Re-read it as the source of truth (defensively, poll if it is not).
      return this.replayOrPoll(commandId, requestHash, input);
    }
    // Case B: no local owner. Never manufacture a waiter; poll the durable
    // reservation and terminate within a defined deadline.
    return this.poll(commandId, requestHash, input);
  }

  private async poll(commandId: string, requestHash: string, input: unknown): Promise<RunView> {
    let intervalMs = this.pollBaseIntervalMs;
    const deadline = Date.now() + this.pollDeadlineMs;
    while (Date.now() < deadline) {
      await new Promise((resolveTick) => setTimeout(resolveTick, intervalMs));
      intervalMs = Math.min(intervalMs * 2, this.pollMaxIntervalMs);
      const record = this.store.getCreateRequest(commandId);
      if (!record) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
      if (record.requestHash !== requestHash) throw new ConflictError('The Idempotency-Key belongs to a different create request.', 'idempotency_conflict');
      if (record.status === 'completed') return this.replayCompleted(record);
      if (record.status === 'failed') throw this.replayFailure(record);
      if (this.leaseExpired(record.leaseExpiresAt)) {
        this.store.releaseCreateRequest(commandId);
        return this.create(commandId, input);
      }
    }
    throw new ConflictError('The create request is still being bootstrapped.', 'idempotency_conflict');
  }

  private replayCompleted(record: CreateRequestRecord): RunView {
    const result = record.result;
    if (result === null || typeof result !== 'object' || !('id' in result)) {
      throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
    }
    const run = this.store.getRun(String(result.id));
    if (!run) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
    return run;
  }

  private replayFailure(record: CreateRequestRecord): ConflictError {
    const failure = record.failure;
    const message = failure !== null && typeof failure === 'object' && 'message' in failure && typeof failure.message === 'string' && failure.message
      ? failure.message
      : 'The original create request failed.';
    const error = new ConflictError(message, 'create_failed');
    return Object.assign(error, { failure: record.failure });
  }

  private leaseExpired(leaseExpiresAt: string | null): boolean {
    return leaseExpiresAt !== null && Date.parse(leaseExpiresAt) <= Date.now();
  }
}

function structuredFailure(error: unknown): { code: string; message: string } {
  const known = error as { code?: unknown; message?: unknown };
  return {
    code: typeof known.code === 'string' && known.code ? known.code : 'create_failed',
    message: typeof known.message === 'string' && known.message ? known.message : String(error),
  };
}
