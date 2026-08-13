/**
 * §11 Workstream H: cross-process create-run idempotency built on the
 * GENERIC durable command reservation (command_reservations). Migrated
 * from the bespoke create_run_requests implementation (§corrective F0):
 * reserveCommand is now the single entry point — acquired / replay /
 * conflict / owned_elsewhere — and every ownership mutation stays a CAS
 * keyed on (holder_token, lease_generation).
 *
 * A process that successfully reserves a command ID owns it and may create
 * the in-process waiter that duplicates on the SAME process await (§5.3
 * ownership rule). A duplicate that finds no local owner must NEVER
 * manufacture a waiter — nobody in this process could resolve it — so it
 * polls the durable reservation with a bounded backoff and terminates
 * within a defined deadline. No busy-spin polling of SQLite.
 *
 * While the holder bootstraps, it renews the lease on a timer (fenced by
 * token+generation) so a healthy but slow bootstrap is never taken over;
 * the run creation transaction itself re-validates the lease and aborts the
 * whole create (rolling back the run) if the holder was fenced mid-flight.
 */
import { randomUUID } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import type { CommandReservationLease, HarnessDatabase } from '../../persistence/src/index.js';
import type { RunView } from '../../contracts/src/index.js';
import { ConflictError } from './errors.js';

export interface CreateIdempotencyOptions {
  /** Base durable-poll interval in ms (default 100). */
  pollBaseIntervalMs?: number;
  /** Poll backoff ceiling in ms (default 1000). */
  pollMaxIntervalMs?: number;
  /** Hard deadline for waiting on a foreign reservation in ms (default 15000). */
  pollDeadlineMs?: number;
  /** Reservation lease TTL in ms (default 60000). The holder renews every
   * TTL/3 while bootstrapping, so a healthy bootstrap never loses the lease. */
  leaseTtlMs?: number;
}

const DEFAULT_POLL_BASE_INTERVAL_MS = 100;
const DEFAULT_POLL_MAX_INTERVAL_MS = 1_000;
const DEFAULT_POLL_DEADLINE_MS = 15_000;
const DEFAULT_LEASE_TTL_MS = 60_000;

export class CreateRunIdempotency {
  /** In-process waiters for duplicates of a create owned by THIS process. */
  private readonly waiters = new Map<string, { promise: Promise<void>; resolveWaiter: () => void }>();
  private readonly pollBaseIntervalMs: number;
  private readonly pollMaxIntervalMs: number;
  private readonly pollDeadlineMs: number;
  private readonly leaseTtlMs: number;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly bootstrap: (input: unknown, lease: CommandReservationLease) => Promise<RunView>,
    options?: CreateIdempotencyOptions,
  ) {
    this.pollBaseIntervalMs = options?.pollBaseIntervalMs ?? DEFAULT_POLL_BASE_INTERVAL_MS;
    this.pollMaxIntervalMs = options?.pollMaxIntervalMs ?? DEFAULT_POLL_MAX_INTERVAL_MS;
    this.pollDeadlineMs = options?.pollDeadlineMs ?? DEFAULT_POLL_DEADLINE_MS;
    this.leaseTtlMs = options?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  /** Reserve-or-replay a create command idempotently across processes. */
  async create(commandId: string, input: unknown): Promise<RunView> {
    const requestHash = sha256Canonical(input);
    const reservation = this.store.commandReservations.reserve({
      commandId,
      runId: null,
      commandType: 'create_run',
      requestHash,
      holderToken: randomUUID(),
      nowIso: new Date().toISOString(),
      ttlMs: this.leaseTtlMs,
    });
    if (reservation.kind === 'acquired') return this.bootstrapAsHolder(reservation.lease, input);
    if (reservation.kind === 'replay_completed') return this.replayCompleted(reservation.result);
    if (reservation.kind === 'replay_failed') throw this.replayFailure(reservation.failure);
    if (reservation.kind === 'conflict') throw new ConflictError('The Idempotency-Key belongs to a different create request.', 'idempotency_conflict');
    return this.replayOrPoll(commandId, requestHash, input);
  }

  /** §5.3: only the reserving code path creates the local waiter. While the
   * bootstrap runs, the lease is renewed on a timer (fenced CAS); the create
   * transaction re-validates the lease, so a fenced holder cannot commit a
   * second run. The durable record is terminal BEFORE the waiter resolves,
   * so duplicates replay it. */
  private async bootstrapAsHolder(lease: CommandReservationLease, input: unknown): Promise<RunView> {
    const { promise, resolve: resolveWaiter } = Promise.withResolvers<void>();
    this.waiters.delete(lease.commandId);
    this.waiters.set(lease.commandId, { promise, resolveWaiter });
    let currentLease = lease;
    let fenced = false;
    const renewal = setInterval(() => {
      const renewed = this.store.commandReservations.renew(currentLease, new Date().toISOString(), this.leaseTtlMs);
      if (renewed === null) fenced = true;
      else currentLease = renewed;
    }, Math.max(10, Math.floor(this.leaseTtlMs / 3)));
    renewal.unref?.();
    try {
      const run = await this.bootstrap(input, currentLease);
      if (fenced) {
        // The renewal lost the CAS: a new holder owns the reservation. The
        // create transaction should already have aborted; fail closed.
        throw new ConflictError('The create reservation was taken over while bootstrapping.', 'create_reservation_fenced');
      }
      return run;
    } catch (error) {
      // §5.4: record the structured failure ONLY if we still own the
      // reservation (the CAS returns false for a fenced holder, whose
      // failure must not overwrite the new holder's outcome).
      this.store.commandReservations.fail(currentLease, structuredFailure(error));
      throw error;
    } finally {
      clearInterval(renewal);
      resolveWaiter();
      if (this.waiters.get(lease.commandId)?.resolveWaiter === resolveWaiter) this.waiters.delete(lease.commandId);
    }
  }

  /** Duplicate path. Re-read the durable reservation and either replay a
   * terminal result, await a LOCAL owner (bounded), or — for a foreign
   * holder — poll the durable row with bounded backoff. */
  private async replayOrPoll(commandId: string, requestHash: string, input: unknown): Promise<RunView> {
    const record = this.store.commandReservations.get(commandId);
    if (!record) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
    if (record.requestHash !== requestHash) throw new ConflictError('The Idempotency-Key belongs to a different create request.', 'idempotency_conflict');
    if (record.status === 'completed') return this.replayCompleted(record.result);
    if (record.status === 'failed') throw this.replayFailure(record.failure);
    if (this.leaseExpired(record.leaseExpiresAt)) {
      // §5.4/§corrective F0: an expired lease may be taken over by a CAS that
      // bumps the generation. Only one contender wins; losers keep polling.
      const takeover = this.store.commandReservations.takeOver(commandId, requestHash, record.holderToken, record.generation, randomUUID(), new Date().toISOString(), this.leaseTtlMs);
      if (takeover !== null) return this.bootstrapAsHolder(takeover, input);
      return this.poll(commandId, requestHash, input);
    }
    const waiter = this.waiters.get(commandId);
    if (waiter) {
      // Bounded await: even a local owner that died mid-bootstrap cannot
      // hang duplicates forever; after the deadline we re-read durable
      // state and fall into the bounded poll path.
      // §corrective S7: the deadline timer must not outlive the race —
      // when the real waiter wins, cancel it (and never hold the process
      // open with an unref'd pending timer).
      const { promise: timeout, resolve: resolveTimeout } = Promise.withResolvers<void>();
      const timer = setTimeout(resolveTimeout, this.pollDeadlineMs);
      timer.unref?.();
      try {
        await Promise.race([waiter.promise, timeout]);
      } finally {
        clearTimeout(timer);
        if (this.waiters.get(commandId) === waiter) this.waiters.delete(commandId);
      }
      // The local owner has finished (or the wait timed out); the durable
      // record is now the source of truth. Re-read it; if it is still
      // reserved (owner died), fall into the bounded poll.
      const current = this.store.commandReservations.get(commandId);
      if (!current) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
      if (current.requestHash !== requestHash) throw new ConflictError('The Idempotency-Key belongs to a different create request.', 'idempotency_conflict');
      if (current.status === 'completed') return this.replayCompleted(current.result);
      if (current.status === 'failed') throw this.replayFailure(current.failure);
      return this.poll(commandId, requestHash, input);
    }
    // Case B: no local owner. Never manufacture a waiter; poll the durable
    // reservation and terminate within a defined deadline.
    return this.poll(commandId, requestHash, input);
  }

  private async poll(commandId: string, requestHash: string, input: unknown): Promise<RunView> {
    let intervalMs = this.pollBaseIntervalMs;
    const deadline = Date.now() + this.pollDeadlineMs;
    while (Date.now() < deadline) {
      const { promise: tick, resolve: resolveTick } = Promise.withResolvers<void>();
      const tickTimer = setTimeout(resolveTick, intervalMs);
      tickTimer.unref?.();
      await tick;
      clearTimeout(tickTimer);
      intervalMs = Math.min(intervalMs * 2, this.pollMaxIntervalMs);
      const record = this.store.commandReservations.get(commandId);
      if (!record) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
      if (record.requestHash !== requestHash) throw new ConflictError('The Idempotency-Key belongs to a different create request.', 'idempotency_conflict');
      if (record.status === 'completed') return this.replayCompleted(record.result);
      if (record.status === 'failed') throw this.replayFailure(record.failure);
      if (this.leaseExpired(record.leaseExpiresAt)) {
        const takeover = this.store.commandReservations.takeOver(commandId, requestHash, record.holderToken, record.generation, randomUUID(), new Date().toISOString(), this.leaseTtlMs);
        if (takeover !== null) return this.bootstrapAsHolder(takeover, input);
      }
    }
    throw new ConflictError('The create request is still being bootstrapped.', 'idempotency_conflict');
  }

  private replayCompleted(result: unknown): RunView {
    if (result === null || typeof result !== 'object' || !('id' in result)) {
      throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
    }
    const run = this.store.getRun(String(result.id));
    if (!run) throw new ConflictError('The create reservation disappeared.', 'create_reservation_lost');
    return run;
  }

  private replayFailure(failure: unknown): ConflictError {
    const message = failure !== null && typeof failure === 'object' && 'message' in failure && typeof failure.message === 'string' && failure.message
      ? failure.message
      : 'The original create request failed.';
    const error = new ConflictError(message, 'create_failed');
    return Object.assign(error, { failure });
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
