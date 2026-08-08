/**
 * ChairRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: chair-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

export class ChairRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  /** §Phase-6: draft-resolution questions for a run (or one session). */
  // §Phase-7: chair commands, controller assignments, participation
  // windows, and delegate action submissions.
  insertChairCommand(record: { id: string; runId: string; commandType: string; payload: unknown; requestHash: string; expectedStepSeq: number; expectedPhase: string; expectedControlRevision: number; expectedActiveSessionId: string | null; status: 'accepted' }): void {
    this.db.prepare('INSERT INTO chair_commands(id,run_id,command_type,payload_json,request_hash,expected_step_seq,expected_phase,expected_control_revision,expected_active_session_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.commandType, JSON.stringify(record.payload), record.requestHash, record.expectedStepSeq, record.expectedPhase, record.expectedControlRevision, record.expectedActiveSessionId, record.status, now());
  }

  /** Claim the earliest accepted command whose expectations match the
   * CURRENT committed state. Atomic: a concurrent claim cannot double-book. */
  /** Claim the earliest accepted command whose expectations still match
   * committed state. `expected_control_revision` is intentionally NOT part
   * of the claim predicate: it is a worker-coordination counter bumped by
   * lease acquire/release, so it always differs inside an advance. The
   * stepSeq/phase/activeSessionId triple is the real staleness guard. */
  claimChairCommand(runId: string, expectations: { stepSeq: number; phase: string; activeSessionId: string | null }): Record<string, unknown> | undefined {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id FROM chair_commands WHERE run_id=? AND status=? AND expected_step_seq=? AND expected_phase=? AND (expected_active_session_id IS ?) ORDER BY created_at,id LIMIT 1')
        .get(runId, 'accepted', expectations.stepSeq, expectations.phase, expectations.activeSessionId) as { id: string } | undefined;
      if (!row) return undefined;
      this.db.prepare("UPDATE chair_commands SET status='running' WHERE id=? AND status='accepted'").run(row.id);
      return this.chairCommandRow(row.id);
    });
  }

  /** Reject accepted commands whose expectation window passed (the state
   * moved on without them). Transactional; only 'accepted' rows are
   * touched. */
  rejectStaleChairCommands(runId: string, currentStepSeq: number): number {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT id FROM chair_commands WHERE run_id=? AND status='accepted' AND expected_step_seq < ?").all(runId, currentStepSeq) as { id: string }[];
      for (const row of rows) {
        this.db.prepare("UPDATE chair_commands SET status='rejected',rejection_code='stale_expectations',rejection_summary='The committee state advanced past the command expectations.',completed_at=? WHERE id=? AND status='accepted'").run(now(), row.id);
      }
      return rows.length;
    });
  }

  releaseRunningChairCommand(runId: string): void {
    this.db.prepare("UPDATE chair_commands SET status='accepted',accepted_step_id=NULL WHERE run_id=? AND status='running'").run(runId);
  }

  chairCommandRow(id: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT id,run_id AS runId,command_type AS commandType,payload_json AS payloadJson,request_hash AS requestHash,expected_step_seq AS expectedStepSeq,expected_phase AS expectedPhase,expected_control_revision AS expectedControlRevision,expected_active_session_id AS expectedActiveSessionId,status,accepted_step_id AS acceptedStepId,rejection_code AS rejectionCode,rejection_summary AS rejectionSummary,created_at AS createdAt,completed_at AS completedAt FROM chair_commands WHERE id=?").get(id) as Record<string, unknown> | undefined;
  }

  listChairCommands(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT id,command_type AS commandType,payload_json AS payloadJson,expected_step_seq AS expectedStepSeq,expected_phase AS expectedPhase,status,created_at AS createdAt,completed_at AS completedAt FROM chair_commands WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>;
  }

  draftQuestionRows(runId: string, sessionId?: string): Array<Record<string, unknown>> {
    if (sessionId) return this.db.prepare('SELECT * FROM draft_resolution_questions WHERE run_id=? AND session_id=? ORDER BY created_at,id').all(runId, sessionId) as Array<Record<string, unknown>>;
    return this.db.prepare('SELECT * FROM draft_resolution_questions WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>;
  }
}
