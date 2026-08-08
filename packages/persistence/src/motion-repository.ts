/**
 * MotionRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: motion-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { canonicalJson } from '../../domain/src/canonical-json.js';
import { now } from './database.js';
import type { MotionView } from '../../contracts/src/index.js';
import type { Sqlite } from './repositories.js';

function rowToMotionView(row: Record<string, unknown>): MotionView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    proposerDelegateId: String(row.proposer_delegate_id),
    motionType: String(row.motion_type) as MotionView['motionType'],
    payload: JSON.parse(String(row.payload_json)) as MotionView['payload'],
    payloadHash: String(row.payload_hash),
    validity: String(row.validity) as MotionView['validity'],
    rulingCode: row.ruling_code === null ? null : String(row.ruling_code),
    rulingSummary: row.ruling_summary === null ? null : String(row.ruling_summary),
    createdStepSeq: Number(row.created_step_seq),
    createdAt: String(row.created_at),
  };
}

export class MotionRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  /** §Phase-2: generic motion repository (motions_v2). */
  insertMany(runId: string, stepSeq: number, motions: Array<{ id: string; proposerDelegateId: string; motionType: string; payload: Record<string, unknown>; payloadHash: string; validity: 'valid' | 'invalid' | 'withdrawn'; rulingCode: string | null; rulingSummary: string | null }>): void {
    const insert = this.db.prepare('INSERT INTO motions_v2(id,run_id,step_attempt_id,activity_id,proposer_delegate_id,motion_type,payload_json,payload_hash,validity,ruling_code,ruling_summary,created_step_seq,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const timestamp = now();
    for (const motion of motions) insert.run(motion.id, runId, null, null, motion.proposerDelegateId, motion.motionType, canonicalJson(motion.payload), motion.payloadHash, motion.validity, motion.rulingCode, motion.rulingSummary, stepSeq, timestamp);
  }

  get(runId: string, motionId: string): MotionView | undefined {
    const row = this.db.prepare('SELECT * FROM motions_v2 WHERE run_id=? AND id=?').get(runId, motionId) as Record<string, unknown> | undefined;
    return row ? rowToMotionView(row) : undefined;
  }

  listValidForWindow(runId: string, motionIds: string[]): MotionView[] {
    if (!motionIds.length) return [];
    const placeholders = motionIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM motions_v2 WHERE run_id=? AND id IN (${placeholders}) AND validity='valid' ORDER BY created_step_seq, id`).all(runId, ...motionIds) as Array<Record<string, unknown>>;
    return rows.map(rowToMotionView);
  }

  listMotions(runId: string): MotionView[] {
    const rows = this.db.prepare('SELECT * FROM motions_v2 WHERE run_id=? ORDER BY created_step_seq, id').all(runId) as Array<Record<string, unknown>>;
    return rows.map(rowToMotionView);
  }

  randomDraws(runId: string, stepSeq: number): unknown[] { return this.db.prepare('SELECT id,purpose,algorithm,seed,candidates_json AS candidatesJson,result_json AS resultJson FROM random_draws WHERE run_id=? AND step_seq=? ORDER BY id').all(runId, stepSeq); }

  votesForRun(runId: string): unknown[] { return this.db.prepare('SELECT votes.* FROM votes JOIN ballots ON ballots.id=votes.ballot_id WHERE ballots.run_id=? ORDER BY ballots.created_step_seq,ballots.id,votes.delegate_id,votes.id').all(runId); }

  /** §corrective S14: votes stream in the same deterministic order the
   * materializing variant used (ballot step/id, then delegate/id). */
  iterateVotesForRun(runId: string): IterableIterator<Record<string, unknown>> {
    return this.db.prepare('SELECT votes.* FROM votes JOIN ballots ON ballots.id=votes.ballot_id WHERE ballots.run_id=? ORDER BY ballots.created_step_seq,ballots.id,votes.delegate_id,votes.id').iterate(runId) as IterableIterator<Record<string, unknown>>;
  }
}
