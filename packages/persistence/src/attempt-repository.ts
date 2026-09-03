/**
 * AttemptRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: attempt-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import type { Sqlite } from './repositories.js';
import { now } from './database.js';

/** Phase-4: the ONE canonical attempt-settlement outcome. No new status
 * value — fenced vs hold discards share 'abandoned' and stay
 * distinguishable via the persisted discard reason. */
export type AttemptSettlementOutcome = 'cancelled' | 'abandoned' | 'failed' | 'committed';

export interface AttemptSettlementCommit {
  stepId: string;
  stepSeq: number;
  lastStreamSeq: number;
  workerOwner: string;
  workerEpoch: number;
  leaseExpiresAt: string | null;
  committedAt: string;
}

export interface SettleAttemptOptions {
  /** fenced/hold discard reason, persisted alongside the status. */
  reason?: string | null;
  /** 'failed' only — JSON-encoded failure. */
  failureJson?: string | null;
  finishedAt?: string;
  /** 'committed' only — commit evidence for the attempt row. */
  commit?: AttemptSettlementCommit;
}

/** Phase-4 child-table registry: every staged record_state table an attempt
 * owns. Both settlement directions iterate this list — abandon flips
 * staged→abandoned, commit flips staged→committed. */
const STAGED_RECORD_TABLES = ['provider_messages', 'context_telemetry', 'tool_calls', 'source_accesses'] as const;

/** Settle the staged record_state children of one attempt (registry-driven). */
export function settleStagedRecordsTx(db: Sqlite, runId: string, attemptId: string, terminal: 'abandoned' | 'committed'): void {
  for (const table of STAGED_RECORD_TABLES) {
    db.prepare(`UPDATE ${table} SET record_state=? WHERE run_id=? AND step_attempt_id=? AND record_state='staged'`).run(terminal, runId, attemptId);
  }
}

/** Abandon-only: committee_document_operations flips status+record_state
 * together (the commit path settles operations via commit effects instead). */
export function abandonStagedOperationsTx(db: Sqlite, runId: string, attemptId: string): void {
  db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId, attemptId);
}

/**
 * §13.1/§13.2: a preparation-phase abandon restores preparation scheduler
 * state — 'working' statuses return to pre-round values and consumed
 * operator interventions return to 'queued'. One attempt per run is an
 * invariant (worker lease), so the restore is run-scoped; COMMITTED rounds
 * stay consumed (they were delivered).
 * ponytail: if parallel per-delegate attempts ever exist, tag interventions
 * with the attempt id and scope the restore to it.
 */
export function restorePreparationAfterAbandonTx(db: Sqlite, runId: string, updatedAt: string): void {
  const phase = (db.prepare('SELECT phase FROM runs WHERE id=?').get(runId) as { phase?: string } | undefined)?.phase;
  if (phase === 'preparation') {
    db.prepare("UPDATE preparation_delegate_states SET status='not_started',current_task=NULL,paused=0,updated_at=? WHERE run_id=? AND status='working'").run(updatedAt, runId);
    db.prepare("UPDATE preparation_task_states SET status='pending',updated_at=? WHERE run_id=? AND status='working'").run(updatedAt, runId);
    db.prepare("UPDATE preparation_interventions SET status='queued',consumed_at=NULL WHERE run_id=? AND status='consumed'").run(runId);
  }
}

/**
 * Phase-4: the ONE canonical attempt-settlement path. Writes the attempt row
 * (status + finished_at + failure_json + discard_reason, plus commit
 * evidence for 'committed'), settles every staged child row via the
 * registry, settles invocations, and clears the run_control active pointer
 * when it still targets this attempt. Activities/trace nodes keep their
 * per-outcome settlement with the callers (event emission lives there).
 * Safe inside a caller transaction (better-sqlite3 nests via savepoints).
 */
export function settleAttemptTx(db: Sqlite, runId: string, attemptId: string, outcome: AttemptSettlementOutcome, opts: SettleAttemptOptions = {}): void {
  const finishedAt = opts.finishedAt ?? now();
  const reason = opts.reason ?? null;
  if (outcome === 'committed') {
    const commit = opts.commit;
    if (!commit) throw new Error('Settling an attempt as committed requires commit evidence.');
    settleStagedRecordsTx(db, runId, attemptId, 'committed');
    db.prepare("UPDATE invocations SET status='committed', step_seq=? WHERE run_id=? AND status='validated' AND step_attempt_id=?").run(commit.stepSeq, runId, attemptId);
    db.prepare("UPDATE step_attempts SET status='committed',finished_at=?,last_stream_seq=?,commit_worker_owner=?,commit_worker_epoch=?,commit_lease_expires_at=?,committed_at=?,discard_reason=? WHERE id=?")
      .run(finishedAt, commit.lastStreamSeq, commit.workerOwner, commit.workerEpoch, commit.leaseExpiresAt, commit.committedAt, reason, attemptId);
    db.prepare("UPDATE activities SET committed_step_id=? WHERE step_attempt_id=? AND status IN ('completed','failed','skipped')").run(commit.stepId, attemptId);
  } else {
    settleStagedRecordsTx(db, runId, attemptId, 'abandoned');
    abandonStagedOperationsTx(db, runId, attemptId);
    db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND step_attempt_id=? AND status!='committed'").run(runId, attemptId);
    db.prepare('UPDATE step_attempts SET status=?,finished_at=?,failure_json=?,discard_reason=? WHERE id=?')
      .run(outcome, finishedAt, opts.failureJson ?? null, reason, attemptId);
    restorePreparationAfterAbandonTx(db, runId, finishedAt);
  }
  db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, attemptId);
}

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

  /** Retry ordinal for a step: MAX(retry_ordinal)+1 over ALL prior attempts
   * for (run_id, intended_step_seq), across worker epochs. The ordinal
   * counts attempts for the step — never restarts per epoch (the old
   * count-based fenced-commit formula agreed; per-epoch restart broke the
   * DOC-02 ordinal-2 contract). Uniqueness is safe: the deterministic id
   * also embeds the epoch. */
  nextAttemptOrdinal(runId: string, intendedStepSeq: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(retry_ordinal),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number };
    return row.n + 1;
  }

  /** §16.2: advance the fencing token to the committing attempt's epoch. */
  /** Next attempt epoch for a step: MAX(worker_epoch)+1 over prior attempts. */
  nextAttemptEpoch(runId: string, intendedStepSeq: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(worker_epoch),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number };
    return row.n + 1;
  }

  /** Phase-4: the ONE canonical attempt-settlement path (transactional). */
  settleAttempt(runId: string, attemptId: string, outcome: AttemptSettlementOutcome, opts: SettleAttemptOptions = {}): void {
    this.transaction(() => settleAttemptTx(this.db, runId, attemptId, outcome, opts));
  }

  latestAbandonedAttempt(runId: string, intendedStepSeq: number): { id: string } | undefined {
    return this.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='abandoned' AND intended_step_seq=? ORDER BY started_at DESC LIMIT 1").get(runId, intendedStepSeq) as { id: string } | undefined;
  }
}
