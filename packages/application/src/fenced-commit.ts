/**
 * §audit DOC-02 (§16): the ONE reusable fenced system commit primitive.
 *
 * Every direct document/seed commit goes through this function — no
 * application feature manufactures a half-version of the fencing protocol.
 * It owns:
 *   - worker lease acquisition;
 *   - the ACTUAL epoch (the deterministic attempt id embeds the epoch the
 *     lease actually returned, never a hard-coded `_e1_`);
 *   - the retry ordinal (deterministic from prior attempts);
 *   - the deterministic attempt id;
 *   - the active-attempt lifecycle;
 *   - the commit;
 *   - failure terminalization (the attempt is marked failed);
 *   - release in `finally` (a throw can never leak the lease).
 */
import { createHash } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import type { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../persistence/src/index.js';
import type { CommitEffects, ProposedTraceEvent } from '../../domain/src/resolution-outcome.js';

export interface FencedSystemCommitInput {
  runId: string;
  resolutionType: string;
  summary: string;
  events: ProposedTraceEvent[];
  effects: CommitEffects;
  now?: string;
}

export function fencedCommitId(runId: string, runHash: string, stepSeq: number, epoch: number, retryOrdinal: number): string {
  return `sat_${runHash}_${String(stepSeq).padStart(10, '0')}_e${epoch}_r${retryOrdinal}`;
}

export function executeFencedSystemCommit(store: HarnessDatabase, leases: SqliteWorkerLeaseRepository, input: FencedSystemCommitInput): void {
  const now = input.now ?? new Date().toISOString();
  const run = store.getRun(input.runId);
  if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
  const runHash = createHash('sha256').update(input.runId).digest('hex').slice(0, 24);
  const owner = `worker-${runHash}`;
  const acquired = leases.acquire({ runId: input.runId, owner, ttlMs: 30_000, now });
  if (!acquired.ok) throw new Error('Run lease unavailable');
  // The retry ordinal is deterministic: one plus the number of attempts
  // already started for this step.
  const prior = store.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(input.runId, run.stepSeq + 1) as { n: number };
  const attemptId = fencedCommitId(input.runId, runHash, run.stepSeq + 1, acquired.epoch, (prior?.n ?? 0) + 1);
  try {
    const state = store.state(input.runId);
    store.insertAttempt(attemptId, input.runId, null, run.stepSeq + 1, run.phase, input.resolutionType, 'running', owner, acquired.epoch, 0, null, now, null, null, sha256Canonical(state), (prior?.n ?? 0) + 1);
    store.setActiveAttempt(input.runId, attemptId, owner);
    store.commitStep(input.runId, input.resolutionType, input.summary, { phase: run.phase, state, events: input.events, effects: input.effects, attempt: { id: attemptId } });
  } catch (error) {
    // Failure terminalization: the attempt must never outlive its commit.
    store.failAttempt(attemptId, now, JSON.stringify({ message: error instanceof Error ? error.message : String(error) }));
    throw error;
  } finally {
    leases.release(input.runId, owner, acquired.epoch);
  }
}
