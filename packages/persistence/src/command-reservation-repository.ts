/**
 * CommandReservationRepository — generic durable command reservation
 * (v2 §11 Workstream H). Generalizes the create-run reservation
 * (create_run_requests, §corrective F0) into the canonical command record
 * of §11.2: one table for every idempotent command surface.
 *
 * Every reservation is owned by a random holder token + monotonic lease
 * generation; every ownership mutation (complete, fail, renew, takeover)
 * is a CAS keyed on that pair, so a stale holder can never terminalize or
 * renew a reservation that a new holder has taken over. `reserveCommand`
 * is the single entry point: it returns the caller's lease when acquired,
 * a replay of a terminal outcome, a conflict for a different request under
 * the same key, or owned_elsewhere for a live foreign lease (the caller
 * then polls the durable row with bounded backoff — never a busy spin).
 */
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

export interface CommandReservationLease {
  commandId: string;
  requestHash: string;
  holderToken: string;
  generation: number;
  leaseExpiresAt: string;
}

export interface CommandReservationRecord {
  runId: string | null;
  commandType: string;
  requestHash: string;
  status: 'reserved' | 'completed' | 'failed';
  result: unknown | null;
  failure: unknown | null;
  leaseExpiresAt: string | null;
  holderToken: string | null;
  generation: number;
}

export interface ReserveCommandInput {
  commandId: string;
  runId: string | null;
  commandType: string;
  requestHash: string;
  holderToken: string;
  nowIso: string;
  ttlMs: number;
}

export type ReserveCommandResult =
  | { kind: 'acquired'; lease: CommandReservationLease }
  | { kind: 'replay_completed'; result: unknown }
  | { kind: 'replay_failed'; failure: unknown }
  | { kind: 'conflict' }
  | { kind: 'owned_elsewhere'; record: CommandReservationRecord };

export class CommandReservationRepository {
  constructor(private readonly db: Sqlite) {}

  /** §11.3: reserve-or-replay one command idempotently. The INSERT wins →
   * acquired; otherwise the durable record decides: same-request terminal
   * outcome replays, a different request under the same key conflicts, an
   * expired lease may be taken over by CAS (generation bump), and a live
   * foreign lease is owned_elsewhere. */
  reserve(input: ReserveCommandInput): ReserveCommandResult {
    const expires = new Date(Date.parse(input.nowIso) + input.ttlMs).toISOString();
    const changes = this.db
      .prepare('INSERT OR IGNORE INTO command_reservations(command_id,run_id,command_type,request_hash,status,holder_token,lease_generation,lease_expires_at,result_json,failure_json,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?,NULL)')
      .run(input.commandId, input.runId, input.commandType, input.requestHash, 'reserved', input.holderToken, 0, expires, input.nowIso).changes;
    if (changes > 0) {
      return { kind: 'acquired', lease: { commandId: input.commandId, requestHash: input.requestHash, holderToken: input.holderToken, generation: 0, leaseExpiresAt: expires } };
    }
    const record = this.get(input.commandId);
    if (!record) return { kind: 'conflict' };
    if (record.runId !== input.runId || record.commandType !== input.commandType) return { kind: 'conflict' };
    if (record.requestHash !== input.requestHash) return { kind: 'conflict' };
    if (record.status === 'completed') return { kind: 'replay_completed', result: record.result };
    if (record.status === 'failed') return { kind: 'replay_failed', failure: record.failure };
    if (record.leaseExpiresAt !== null && record.leaseExpiresAt <= input.nowIso) {
      const lease = this.takeOver(input.commandId, input.requestHash, record.holderToken, record.generation, input.holderToken, input.nowIso, input.ttlMs);
      if (lease !== null) return { kind: 'acquired', lease };
      return { kind: 'owned_elsewhere', record };
    }
    return { kind: 'owned_elsewhere', record };
  }

  get(commandId: string): CommandReservationRecord | undefined {
    const row = this.db.prepare('SELECT run_id,command_type,request_hash,status,result_json,failure_json,lease_expires_at,holder_token,lease_generation FROM command_reservations WHERE command_id=?').get(commandId) as { run_id: string | null; command_type: string; request_hash: string; status: 'reserved' | 'completed' | 'failed'; result_json: string | null; failure_json: string | null; lease_expires_at: string | null; holder_token: string | null; lease_generation: number } | undefined;
    if (!row) return undefined;
    return {
      runId: row.run_id,
      commandType: row.command_type,
      requestHash: row.request_hash,
      status: row.status,
      result: row.result_json === null ? null : JSON.parse(row.result_json),
      failure: row.failure_json === null ? null : JSON.parse(row.failure_json),
      leaseExpiresAt: row.lease_expires_at,
      holderToken: row.holder_token,
      generation: row.lease_generation,
    };
  }

  /** §corrective F0: CAS takeover of an expired reservation. The observed
   * (holder_token, generation) must match AND the lease must already be
   * expired; the generation bumps on success. Null when the takeover lost
   * the race. */
  takeOver(commandId: string, requestHash: string, observedHolderToken: string | null, observedGeneration: number, newHolderToken: string, nowIso: string, ttlMs: number): CommandReservationLease | null {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare("UPDATE command_reservations SET holder_token=?,lease_generation=lease_generation+1,lease_expires_at=? WHERE command_id=? AND request_hash=? AND status='reserved' AND holder_token IS ? AND lease_generation=? AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").run(newHolderToken, expires, commandId, requestHash, observedHolderToken, observedGeneration, nowIso).changes;
    if (changes !== 1) return null;
    const record = this.get(commandId)!;
    return { commandId, requestHash, holderToken: record.holderToken!, generation: record.generation, leaseExpiresAt: record.leaseExpiresAt! };
  }

  /** §corrective F0: CAS completion. Only the current holder may terminalize
   * the reservation; a stale holder gets false and must not publish. */
  complete(lease: CommandReservationLease, result: unknown): boolean {
    return this.db.prepare("UPDATE command_reservations SET status='completed',result_json=?,completed_at=?,lease_expires_at=NULL WHERE command_id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(JSON.stringify(result), now(), lease.commandId, lease.holderToken, lease.generation).changes > 0;
  }

  /** §corrective F0: CAS failure recording. A fenced holder's failure is
   * discarded — the new holder owns the outcome. */
  fail(lease: CommandReservationLease, failure: unknown): boolean {
    return this.db.prepare("UPDATE command_reservations SET status='failed',failure_json=?,completed_at=?,lease_expires_at=NULL WHERE command_id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(JSON.stringify(failure), now(), lease.commandId, lease.holderToken, lease.generation).changes > 0;
  }

  /** §corrective F0: fenced lease renewal — same token/generation, later
   * expiry; null when the holder was fenced. */
  renew(lease: CommandReservationLease, nowIso: string, ttlMs: number): CommandReservationLease | null {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare("UPDATE command_reservations SET lease_expires_at=? WHERE command_id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(expires, lease.commandId, lease.holderToken, lease.generation).changes;
    if (changes !== 1) return null;
    return { ...lease, leaseExpiresAt: expires };
  }

  /** Legacy non-lease path: callers must still persist the immutable request
   * identity that makes a later replay safe. */
  recordCompleted(commandId: string, runId: string | null, commandType: string, requestHash: string, result: unknown): void {
    if (requestHash.trim() === '') throw new Error('A command reservation requires a non-empty request hash.');
    this.db.prepare('INSERT OR IGNORE INTO command_reservations(command_id,run_id,command_type,request_hash,status,holder_token,lease_generation,lease_expires_at,result_json,failure_json,created_at,completed_at) VALUES(?,?,?,?,?,NULL,0,NULL,?,NULL,?,?)').run(commandId, runId, commandType, requestHash, 'completed', JSON.stringify(result), now(), now());
  }
}
