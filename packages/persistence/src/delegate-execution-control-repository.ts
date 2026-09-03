/**
 * §6 / 081: durable execution control — the AUTHORITATIVE pause mechanism
 * (replaces the process-local preparationPauseRegistry AND the legacy
 * preparation_delegate_states.paused flag).
 *
 * 081 unified this into execution_control(run_id, delegate_id NULLABLE): a
 * NULL delegate_id is the run-level hold; per-delegate rows govern
 * preparation/conference pauses. Same durable pattern as 058: the
 * executing worker may keep a local AbortController, but it must observe
 * THIS table — a pause command bumps state_revision; the worker aborts
 * only when it sees a pause at a revision NEWER than the one it captured
 * when its opportunity started. Continue bumps the revision with
 * desired_state 'running', so a stale pause can never cancel a later
 * opportunity.
 */
import type { Database } from 'better-sqlite3';
import { now } from './database.js';

export type DelegateDesiredState = 'running' | 'paused';

export interface DelegateExecutionControlView {
  runId: string;
  /** NULL = the run-level hold row. */
  delegateId: string | null;
  desiredState: DelegateDesiredState;
  controlRevision: number;
  reason: string | null;
  updatedAt: string;
}

export interface DelegateExecutionObservation {
  desiredState: DelegateDesiredState;
  controlRevision: number;
}

export class DelegateExecutionControlRepository {
  constructor(private readonly db: Database) {}

  /** Apply a durable command (pause/resume). Runs inside the caller's
   * transaction; bumps the row's state_revision. A NULL delegateId
   * addresses the run-level hold row. */
  command(runId: string, delegateId: string | null, desiredState: DelegateDesiredState, reason: string | null): number {
    if (delegateId === null) {
      // ON CONFLICT never matches NULLs, so the run-level row upserts via
      // UPDATE-then-INSERT (the partial unique index keeps it to one row).
      const updated = this.db.prepare(
        'UPDATE execution_control SET desired_state=?,state_revision=state_revision+1,reason=?,updated_at=? WHERE run_id=? AND delegate_id IS NULL',
      ).run(desiredState, reason, now(), runId);
      if (updated.changes === 0) {
        this.db.prepare(
          'INSERT INTO execution_control(run_id,delegate_id,desired_state,state_revision,reason,updated_at) VALUES(?,NULL,?,1,?,?)',
        ).run(runId, desiredState, reason, now());
      }
    } else {
      this.db.prepare(
        'INSERT INTO execution_control(run_id,delegate_id,desired_state,state_revision,reason,updated_at) VALUES(?,?,?,1,?,?) ' +
        'ON CONFLICT(run_id,delegate_id) DO UPDATE SET desired_state=excluded.desired_state,state_revision=execution_control.state_revision+1,reason=excluded.reason,updated_at=excluded.updated_at',
      ).run(runId, delegateId, desiredState, reason, now());
    }
    return this.observe(runId, delegateId).controlRevision;
  }

  /** Worker-side observation. Missing row = 'running' at revision 0. */
  observe(runId: string, delegateId: string | null): DelegateExecutionObservation {
    const row = (delegateId === null
      ? this.db.prepare('SELECT desired_state AS desiredState,state_revision AS controlRevision FROM execution_control WHERE run_id=? AND delegate_id IS NULL').get(runId)
      : this.db.prepare('SELECT desired_state AS desiredState,state_revision AS controlRevision FROM execution_control WHERE run_id=? AND delegate_id=?').get(runId, delegateId)
    ) as { desiredState: DelegateDesiredState; controlRevision: number } | undefined;
    if (!row) return { desiredState: 'running', controlRevision: 0 };
    return { desiredState: row.desiredState, controlRevision: row.controlRevision };
  }

  /** Diagnostics: all control rows for a run (run-level row sorts first). */
  list(runId: string): DelegateExecutionControlView[] {
    const rows = this.db.prepare('SELECT run_id AS runId,delegate_id AS delegateId,desired_state AS desiredState,state_revision AS controlRevision,reason,updated_at AS updatedAt FROM execution_control WHERE run_id=? ORDER BY delegate_id').all(runId) as DelegateExecutionControlView[];
    return rows;
  }
}
