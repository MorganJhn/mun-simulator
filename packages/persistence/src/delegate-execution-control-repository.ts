/**
 * §6: durable per-delegate execution control — the AUTHORITATIVE pause
 * mechanism (replaces the process-local preparationPauseRegistry).
 *
 * The executing worker may keep a local AbortController, but it must
 * observe THIS table: a pause command bumps control_revision; the worker
 * aborts only when it sees a pause at a revision NEWER than the one it
 * captured when its opportunity started. Continue bumps the revision with
 * desired_state 'running', so a stale pause can never cancel a later
 * opportunity.
 */
import type { Database } from 'better-sqlite3';
import { now } from './database.js';

export type DelegateDesiredState = 'running' | 'paused';

export interface DelegateExecutionControlView {
  runId: string;
  delegateId: string;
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
   * transaction; bumps the per-delegate revision. */
  command(runId: string, delegateId: string, desiredState: DelegateDesiredState, reason: string | null): number {
    this.db.prepare(
      'INSERT INTO delegate_execution_control(run_id,delegate_id,desired_state,control_revision,reason,updated_at) VALUES(?,?,?,1,?,?) ' +
      'ON CONFLICT(run_id,delegate_id) DO UPDATE SET desired_state=excluded.desired_state,control_revision=delegate_execution_control.control_revision+1,reason=excluded.reason,updated_at=excluded.updated_at',
    ).run(runId, delegateId, desiredState, reason, now());
    const row = this.db.prepare('SELECT control_revision AS controlRevision FROM delegate_execution_control WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as { controlRevision: number } | undefined;
    return row?.controlRevision ?? 1;
  }

  /** Worker-side observation. Missing row = 'running' at revision 0. */
  observe(runId: string, delegateId: string): DelegateExecutionObservation {
    const row = this.db.prepare('SELECT desired_state AS desiredState,control_revision AS controlRevision FROM delegate_execution_control WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as { desiredState: DelegateDesiredState; controlRevision: number } | undefined;
    if (!row) return { desiredState: 'running', controlRevision: 0 };
    return { desiredState: row.desiredState, controlRevision: row.controlRevision };
  }

  /** Diagnostics: all control rows for a run. */
  list(runId: string): DelegateExecutionControlView[] {
    const rows = this.db.prepare('SELECT run_id AS runId,delegate_id AS delegateId,desired_state AS desiredState,control_revision AS controlRevision,reason,updated_at AS updatedAt FROM delegate_execution_control WHERE run_id=? ORDER BY delegate_id').all(runId) as DelegateExecutionControlView[];
    return rows;
  }
}
