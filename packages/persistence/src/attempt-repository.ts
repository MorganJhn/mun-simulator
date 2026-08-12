/**
 * AttemptRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: attempt-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import type { Sqlite } from './repositories.js';

export class AttemptRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  insertAttempt(id: string, runId: string, retryOfAttemptId: string | null, intendedStepSeq: number, phaseBefore: string, resolutionType: string, status: string, workerOwner: string, workerEpoch: number, firstStreamSeq: number, lastStreamSeq: number | null, startedAt: string, finishedAt: string | null, failureJson: string | null, stateBeforeHash: string | null = null, retryOrdinal: number = 1): void {
    // §timeline-064 Task 4 (§6.1): attempts open on the run's ACTIVE branch —
    // new attempts must never carry a null branch. The branch id resolves
    // inside the same insert so every caller (engine + test seams) is covered.
    const branch = this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string | null } | undefined;
    const branchId = branch?.branchId ?? null;
    this.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json,state_before_hash,retry_ordinal,branch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,runId,retryOfAttemptId,intendedStepSeq,phaseBefore,resolutionType,status,workerOwner,workerEpoch,firstStreamSeq,lastStreamSeq,startedAt,finishedAt,failureJson,stateBeforeHash,retryOrdinal,branchId);
  }

  attemptRow(runId: string, attemptId: string): Record<string, unknown> | undefined { return this.db.prepare('SELECT * FROM step_attempts WHERE run_id=? AND id=?').get(runId, attemptId) as Record<string, unknown> | undefined; }

  attemptStatus(attemptId: string): { status: string; worker_owner: string; worker_epoch: number } | undefined { return this.db.prepare('SELECT status,worker_owner,worker_epoch FROM step_attempts WHERE id=?').get(attemptId) as { status: string; worker_owner: string; worker_epoch: number } | undefined; }

  attemptStepSeq(attemptId: string, runId: string): number | undefined { return (this.db.prepare('SELECT intended_step_seq FROM step_attempts WHERE id=? AND run_id=?').get(attemptId, runId) as { intended_step_seq: number } | undefined)?.intended_step_seq; }

  priorAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | undefined { return (this.db.prepare('SELECT id FROM step_attempts WHERE run_id=? AND intended_step_seq=? AND worker_epoch<=? ORDER BY worker_epoch DESC, retry_ordinal DESC, started_at DESC LIMIT 1').get(runId, intendedStepSeq, workerEpoch) as { id: string } | undefined)?.id; }

  /** §5.3: 1-based retry ordinal within (run, step, fencing epoch). */
  nextAttemptOrdinal(runId: string, intendedStepSeq: number, workerEpoch: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(retry_ordinal),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=? AND worker_epoch=?').get(runId, intendedStepSeq, workerEpoch) as { n: number };
    return row.n + 1;
  }

  /** §16.2: advance the fencing token to the committing attempt's epoch. */
  /** Next attempt epoch for a step: MAX(worker_epoch)+1 over prior attempts. */
  nextAttemptEpoch(runId: string, intendedStepSeq: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(worker_epoch),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number };
    return row.n + 1;
  }

  abandonAttempt(attemptId: string, finishedAt: string): void { this.db.prepare("UPDATE step_attempts SET status='abandoned',finished_at=? WHERE id=?").run(finishedAt, attemptId); }

  cancelAttempt(attemptId: string, finishedAt: string): void { this.db.prepare("UPDATE step_attempts SET status='cancelled',finished_at=? WHERE id=?").run(finishedAt, attemptId); }

  failAttempt(attemptId: string, finishedAt: string, failureJson: string): void { this.db.prepare('UPDATE step_attempts SET status=?,finished_at=?,failure_json=? WHERE id=?').run('failed', finishedAt, failureJson, attemptId); }

  latestAbandonedAttempt(runId: string, intendedStepSeq: number): { id: string } | undefined {
    return this.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='abandoned' AND intended_step_seq=? ORDER BY started_at DESC LIMIT 1").get(runId, intendedStepSeq) as { id: string } | undefined;
  }

  attemptCountForStep(runId: string, intendedStepSeq: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number }).n;
  }
}
