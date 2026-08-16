/**
 * Remediation addendum §7: attempt and activity terminal-state guarantees.
 *
 * §7.1 committed attempts contain no scheduled/running/waiting activity;
 * §7.2 the planner resolves expired/disabled conditions into one chair
 * activity instead of scheduling work that never starts; §7.3 skipped is a
 * supported terminal status with a structured reason; §7.4 compaction is a
 * compact_delegate_session activity; §7.5 the three integrity checks.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult } from '../../packages/providers/src/index.js';
import type { RunConfig } from '../../packages/contracts/src/index.js';
import { randomUUID } from 'node:crypto';

const TERMINAL = ['completed', 'failed', 'cancelled', 'abandoned', 'skipped'];

/** §B2: direct engine advances acquire a real ephemeral lease (the 'engine'
 *  fencing bypass no longer exists). */
async function leasedAdvance(store: HarnessDatabase, engine: SimulationEngine, runId: string): Promise<{ outcome: string }> {
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const owner = `test-${randomUUID()}`;
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    return (await engine.advance(runId, { workerOwner: owner, workerEpoch: acquired.epoch }));
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

async function base(): Promise<{ store: HarnessDatabase; app: HarnessApplication; run: { id: string } }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-terminal-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'terminal' });
  return { store, app, run };
}

function activities(store: HarnessDatabase, runId: string): Array<{ status: string; activity_type: string; step_attempt_id: string }> {
  return store.db.prepare('SELECT status,activity_type,step_attempt_id FROM activities WHERE run_id=?').all(runId) as Array<{ status: string; activity_type: string; step_attempt_id: string }>;
}


/** §Phase-1: put the run into a session stage (session_execution + activeSession + row). */
function enterSessionStage(store: HarnessDatabase, runId: string, stage: string, overrides: { currentSpeakerId?: string | null; remainingSeconds?: number } = {}): void {
  const state = store.state(runId);
  const sessionId = `${runId}_ses_000001`;
  const remainingSeconds = overrides.remainingSeconds ?? 240;
  state.activeSession = { id: sessionId, kind: 'moderated_caucus', stage, status: 'active', topic: 'Test', totalSeconds: 300, remainingSeconds, origin: { type: 'scenario_fallback' }, suspendedPhase: 'motion_validation', returnPhase: 'motion_window', openedStepSeq: 1, speakerSeconds: 60, priorSpeakerId: null, currentSpeakerId: overrides.currentSpeakerId ?? null };
  state.sessionCount = 1;
  const sessionBranch = store.timelines.activeBranch(runId)!.id;
  store.db.prepare('INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(sessionId, runId, sessionBranch, 'moderated_caucus', 'active', stage, 'Test', 300, remainingSeconds, 'scenario_fallback', null, 'motion_validation', 'motion_window', JSON.stringify(state.activeSession), null, new Date().toISOString());
  store.db.prepare("UPDATE runs SET phase='session_execution',state_json=? WHERE id=?").run(JSON.stringify(state), runId);
}

describe('terminal-state guarantees (§7)', () => {
  it('expired floor window commits with no scheduled delegate activities', async () => {
    const { store, app, run } = await base();
    const delegates = store.delegates(run.id);
    const state = store.state(run.id);
    state.prepared = delegates.map((delegate) => delegate.id);
    state.preparationContinuations = {};
    state.preparationFinalizations = {};
    state.preparationSourceReads = {};
    state.motionIds = []; state.orderedMotionIds = []; state.motionCursor = 0;
    // remainingSeconds < speakerSeconds => the floor window is expired.
    enterSessionStage(store, run.id, 'floor_window', { remainingSeconds: 10 });
    const result = await app.advanceOneStep(run.id);
    expect(result).toMatchObject({ outcome: 'committed' });
    const rows = activities(store, run.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => TERMINAL.includes(row.status))).toBe(true);
    expect(rows.some((row) => row.activity_type === 'request_floor')).toBe(false);
    expect(rows.every((row) => row.activity_type === 'chair_ruling')).toBe(true);
    const committed = store.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='committed'").all(run.id) as Array<{ id: string }>;
    expect(committed.length).toBe(1);
    expect(store.integrity(run.id).checks.committedAttemptsHaveOnlyTerminalActivities).toBe(true);
    expect(store.integrity(run.id).checks.noCommittedAttemptHasScheduledActivities).toBe(true);
    store.close();
  });

  it('points-disabled step commits with no scheduled point activities', async () => {
    const { store, app, run } = await base();
    const delegates = store.delegates(run.id);
    const state = store.state(run.id);
    state.prepared = delegates.map((delegate) => delegate.id);
    state.preparationContinuations = {}; state.preparationFinalizations = {}; state.preparationSourceReads = {};
    state.motionIds = []; state.orderedMotionIds = []; state.motionCursor = 0;
    enterSessionStage(store, run.id, 'formal_point_window');
    const result = await app.advanceOneStep(run.id);
    expect(result).toMatchObject({ outcome: 'committed' });
    const rows = activities(store, run.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => TERMINAL.includes(row.status))).toBe(true);
    expect(rows.some((row) => row.activity_type === 'raise_point')).toBe(false);
    expect(rows.every((row) => row.activity_type === 'chair_ruling')).toBe(true);
    store.close();
  });

  it('forced preparation closure has only terminal activities', async () => {
    const { store, run } = await base();
    const delegates = store.delegates(run.id);
    const limit = store.getRun(run.id)!.config.limits.preparationContinuations;
    const state = {
      ...store.state(run.id),
      prepared: delegates.slice(1).map((delegate) => delegate.id),
      preparationContinuations: { [delegates[0]!.id]: limit },
      preparationFinalizations: {},
      preparationSourceReads: {},
    };
    store.db.prepare("UPDATE runs SET state_json=? WHERE id=?").run(JSON.stringify(state), run.id);
    const provider: ProviderAdapter = {
      id: 'forced-close',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(): Promise<ProviderCallResult> {
        return { content: '', toolCalls: [{ id: 'fin', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: { safeOutcome: true }, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const engine = new SimulationEngine(store, provider);
    await leasedAdvance(store, engine, run.id);
    // §prep-revision: the rejected completion is NOT force-closed — the
    // delegate keeps working on the feedback; the allowance-edge settle is an
    // unverified round (never a close of any kind).
    expect(store.events(run.id).some((item) => item.type === 'preparation.forced_closed')).toBe(false);
    expect(store.events(run.id).some((item) => item.type === 'preparation.unverified_round')).toBe(true);
    // The finalization attempt itself is fully terminal.
    const rows = activities(store, run.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => TERMINAL.includes(row.status))).toBe(true);
    // The three already-prepared delegates stay closed; the rejected delegate
    // remains in preparation for its revision round.
    const finalState = store.state(run.id) as { prepared: string[] };
    expect([...finalState.prepared].sort()).toEqual(delegates.slice(1).map((delegate) => delegate.id).sort());
    store.close();
  });

  it('compaction displays as a compact_delegate_session activity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-terminal-compact-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'compact-type' });
    let countCalls = 0;
    const provider: ProviderAdapter = {
      id: 'hard-stop-once',
      async countTokens() { countCalls += 1; return countCalls === 1 ? { tokens: 400_000, method: 'byte_estimated' } : { tokens: 10, method: 'byte_estimated' }; },
      async complete(input: ProviderCallInput) { return new DeterministicMockAdapter('happy_path').complete(input); },
      async probe() { return {}; },
    };
    const appWithEngine = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    for (const delegate of store.delegates(run.id)) {
      store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND delegate_id=?").run(run.id, delegate.id);
      store.addSession(run.id, delegate.id, 'conference', 1);
    }
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    const result = await appWithEngine.advanceOneStep(run.id);
    expect(result).toMatchObject({ outcome: 'committed' });
    const attempts = store.db.prepare('SELECT id,resolution_type FROM step_attempts WHERE run_id=? AND status=?').all(run.id, 'committed') as Array<{ id: string; resolution_type: string }>;
    expect(attempts.length).toBe(1);
    expect(attempts[0]!.resolution_type).toBe('compaction');
    const rows = activities(store, run.id);
    const compaction = rows.find((row) => row.step_attempt_id === attempts[0]!.id);
    expect(compaction?.activity_type).toBe('compact_delegate_session');
    expect(rows.every((row) => TERMINAL.includes(row.status))).toBe(true);
    // The trace describes compaction, not a motion.
    const compactionActivity = store.db.prepare('SELECT id FROM activities WHERE step_attempt_id=?').get(attempts[0]!.id) as { id: string };
    const trace = store.db.prepare("SELECT summary FROM runtime_events WHERE run_id=? AND event_type='activity.completed' AND activity_id=?").get(run.id, compactionActivity.id) as { summary: string } | undefined;
    expect(trace?.summary).toMatch(/compact/i);
    expect(store.integrity(run.id).checks.activityTypeMatchesResolutionPurpose).toBe(true);
    store.close();
  });

  it('commit rejects an attempt containing a scheduled activity', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-terminal-reject-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const config: RunConfig = { scenarioId: 'smoke-paros', seed: 's', mode: 'mock', mockProfile: 'happy_path', rosterSize: 4, provider: { endpoint: 'mock', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 4 }, limits: { preparationContinuations: 4, sourceReads: 6, bankCodePoints: 4000, notebookCodePoints: 4000, conferenceContinuations: 6, speechRate: 120 } };
    const run = store.createRun({ id: 'run_sched_guard', snapshotId: 'snap', scenario: { id: 'x', sources: [] } as unknown as import('../../packages/scenario/src/index.js').Scenario, mode: 'mock', seed: 's', config, countries: ['A', 'B', 'C', 'D'], state: { phase: 'preparation' } });
    // §B2: the attempt must be backed by a real lease (no 'engine' bypass).
    const leases = new SqliteWorkerLeaseRepository(store.db);
    const owner = `test-${randomUUID()}`;
    const acquired = leases.acquire({ runId: run.id, owner, ttlMs: 30_000, now: new Date().toISOString() });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) throw new Error('Test lease unavailable');
    const now = new Date().toISOString();
    store.insertAttempt('sat_sched', run.id, null, 1, 'preparation', 'research_assignment', 'running', owner, acquired.epoch, 1, null, now, null, null, null, 1);
    store.db.prepare('UPDATE run_control SET active_attempt_id=? WHERE run_id=?').run('sat_sched', run.id);
    store.insertActivity('act_sched', run.id, 'sat_sched', null, null, null, 'opp', 'del_1', 'research_assignment', 'procedural', null, 'scheduled', null, null, null, 1, null, now, null);
    // The fencing gate passes (lease, owner, epoch, active attempt all match);
    // the open-activity gate must reject the commit.
    expect(() => store.commitStep(run.id, 'research_assignment', 'test', { phase: 'preparation', state: { phase: 'preparation' }, events: [], attempt: { id: 'sat_sched' } })).toThrow(/non-terminal activities/);
    const guard = store.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id='sat_sched' AND status='scheduled'").get() as { n: number };
    expect(guard.n).toBe(1);
    store.close();
  });

  it('skipped is a supported terminal status with a structured reason', async () => {
    const { store, app, run } = await base();
    const delegates = store.delegates(run.id);
    const state = store.state(run.id);
    state.prepared = delegates.map((delegate) => delegate.id);
    state.preparationContinuations = {}; state.preparationFinalizations = {}; state.preparationSourceReads = {};
    state.motionIds = []; state.orderedMotionIds = []; state.motionCursor = 0;
    enterSessionStage(store, run.id, 'formal_point_window');
    const result = await app.advanceOneStep(run.id);
    expect(result).toMatchObject({ outcome: 'committed' });
    // A directly marked skipped row is terminal for the §7.5 checks.
    const attempt = store.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='committed'").get(run.id) as { id: string };
    store.db.prepare("UPDATE activities SET status='skipped',completed_at=? WHERE step_attempt_id=?").run(new Date().toISOString(), attempt.id);
    expect(store.integrity(run.id).checks.committedAttemptsHaveOnlyTerminalActivities).toBe(true);
    store.close();
  });
});
