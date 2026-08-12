/**
 * Phase 1 acceptance: the session kernel lifecycle.
 *
 * - a moderated caucus still runs end to end (event prefix equivalent to the
 *   legacy flow up to the first caucus close);
 * - the first session closes into `motion_window`, never `run_complete`;
 * - a second sequential session opens from the motion window;
 * - closed session rows are immutable history (final state, close step,
 *   completion time) and never block a later session;
 * - the active session survives a store reopen — recovery resumes the same
 *   stage;
 * - the deterministic completion budget still completes the run.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult } from '../../packages/providers/src/index.js';

async function setup(profile: 'happy_path' | 'no_action' = 'happy_path', seed = 'session-kernel') {
  const root = mkdtempSync(join(tmpdir(), 'mun-session-kernel-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: profile, seed });
  return { store, app, run, root };
}

/** Advance the run one step at a time until `predicate` holds or 200 steps. */
async function advanceUntil(app: HarnessApplication, runId: string, predicate: (phase: string, state: Record<string, unknown>) => boolean): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    const run = app.getRun(runId);
    if (run.status === 'completed' || run.status === 'failed') throw new Error(`Run terminated before the predicate held (${run.phase}).`);
    if (predicate(run.phase, app.store.state(runId))) return;
    await app.advanceOneStep(runId);
  }
  throw new Error('The predicate never held within 200 steps.');
}

/** §remediation: a fresh formal motion window. Window 1: three identical
 * moderated motions (A1..A3), the first passes, session 1 opens and closes.
 * Window 2: three new motions (B1..B3) — or none when `emptySecondWindow`
 * (the fallback regression). Without the reset the state would carry A's
 * into window 2 — ordering and the ballot would reuse them. */
function windowedProvider(emptySecondWindow = false): { provider: ProviderAdapter; motionIntentCalls: () => number } {
  const inner = new DeterministicMockAdapter('happy_path');
  let motionIntentCalls = 0;
  const provider: ProviderAdapter = {
    id: 'window-script',
    async countTokens(input) { return inner.countTokens(input); },
    async probe() { return inner.probe(); },
    async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
      if (input.reason === 'motion_intent') {
        motionIntentCalls += 1;
        // Window 2 (calls 4..6): nobody raises a motion.
        if (emptySecondWindow && motionIntentCalls > 3) return { content: '', toolCalls: [{ id: 'no-motion', name: 'end_turn', arguments: { opportunity_id: input.opportunityId, outcome: 'no_action' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      }
      return inner.complete(input);
    },
  };
  return { provider, motionIntentCalls: () => motionIntentCalls };
}

describe('session kernel (§Phase-1)', () => {
  it('the public event prefix through the first caucus close is equivalent to the legacy flow', async () => {
    const { store, app, run } = await setup();
    const publicTypes: string[] = [];
    let closedAt: number | null = null;
    for (let index = 0; index < 200; index += 1) {
      const current = app.getRun(run.id);
      if (current.status === 'completed' || current.status === 'failed') break;
      await app.advanceOneStep(run.id);
      const events = store.events(run.id, 'public');
      for (let e = publicTypes.length; e < events.length; e += 1) {
        publicTypes.push(events[e]!.type);
        if (events[e]!.type === 'chair.caucus_closed') closedAt = e;
      }
      if (closedAt !== null) break;
    }
    expect(closedAt).not.toBeNull();
    // The kernel never reorders or drops the canonical moderated-caucus
    // markers — the same sequence the legacy flow produced. The floor window
    // repeats (recognize → speak → listeners) until the clock expires.
    // listener_batch.completed is a SYSTEM event; the public equivalence
    // markers are the caucus/floor/speech sequence.
    const markers = publicTypes.filter((type) => ['chair.caucus_opened', 'chair.speaker_recognized', 'speech.delivered', 'chair.caucus_closed'].includes(type));
    expect(markers[0]).toBe('chair.caucus_opened');
    expect(markers.at(-1)).toBe('chair.caucus_closed');
    expect(markers.filter((type) => type === 'chair.speaker_recognized').length).toBeGreaterThanOrEqual(1);
    expect(markers.filter((type) => type === 'chair.speaker_recognized').length).toBe(markers.filter((type) => type === 'speech.delivered').length);
    // Every recognition precedes its speech.
    const speakerIndexes = markers.map((type, index) => (type === 'chair.speaker_recognized' ? index : -1)).filter((index) => index >= 0);
    for (const index of speakerIndexes) expect(markers[index + 1]).toBe('speech.delivered');
    store.close();
  });

  it('the first session closes into the motion window, not run_complete, and a second session opens', async () => {
    const { store, app, run } = await setup();
    await advanceUntil(app, run.id, (phase, state) => phase === 'session_execution' && (state.activeSession as { stage?: string } | null)?.stage === 'closing');
    // The closing stage is still inside the session; the NEXT step closes it.
    await app.advanceOneStep(run.id);
    const afterClose = app.getRun(run.id);
    expect(afterClose.phase).toBe('motion_window');
    expect(afterClose.status).not.toBe('completed');
    const state = store.state(run.id);
    expect(state.activeSession).toBeNull();
    expect(state.sessionCount).toBe(1);
    const history = store.sessionHistory(run.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: 'moderated_caucus', status: 'closed', stage: 'closing', originType: 'passed_motion', returnPhase: 'motion_window' });
    expect(store.sessionRow(history[0]!.id)!.originRefId).not.toBeNull();
    expect(history[0]!.closedStepId).not.toBeNull();
    expect(history[0]!.completedAt).not.toBeNull();
    const row = store.sessionRow(history[0]!.id)!;
    expect((row.finalState as { status?: string }).status).toBe('closed');
    // The second motion window opens a second session.
    await advanceUntil(app, run.id, (phase, s) => phase === 'session_execution' && s.sessionCount === 2);
    expect(store.sessionHistory(run.id)).toHaveLength(2);
    expect(store.sessionHistory(run.id)[1]).toMatchObject({ status: 'opening' });
    store.close();
  });

  it('a closed session row is immutable and never blocks a later session', async () => {
    const { store, app, run } = await setup();
    await advanceUntil(app, run.id, (phase, state) => phase === 'session_execution' && (state.activeSession as { stage?: string } | null)?.stage === 'closing');
    await app.advanceOneStep(run.id);
    const closed = store.sessionHistory(run.id)[0]!;
    // The close fields are stamped exactly once and the row is read-only after.
    expect(closed.completedAt).toBeTruthy();
    expect(closed.closedStepId).toBeTruthy();
    // The unique partial index only guards OPEN rows: a new session may open.
    await advanceUntil(app, run.id, (phase, s) => phase === 'session_execution' && s.sessionCount === 2);
    expect(store.sessionHistory(run.id)).toHaveLength(2);
    const first = store.sessionRow(closed.id)!;
    const second = store.sessionRow(store.sessionHistory(run.id)[1]!.id)!;
    expect(first.closedStepId).not.toBeNull();
    expect(second.id).not.toBe(first.id);
    store.close();
  });

  it('the active session survives a store reopen — recovery resumes the same stage', async () => {
    const { store, app, run, root } = await setup();
    // Run until a mid-caucus stage (speech) is committed, then reopen the store.
    await advanceUntil(app, run.id, (_phase, state) => (state.activeSession as { stage?: string } | null)?.stage === 'speech');
    const stageBefore = (store.state(run.id).activeSession as { stage: string }).stage;
    const speakerBefore = (store.state(run.id).activeSession as { currentSpeakerId: string | null }).currentSpeakerId;
    store.close();
    const reopened = new HarnessDatabase(join(root, 'db.sqlite'));
    const app2 = new HarnessApplication(reopened, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    expect(app2.getRun(run.id).phase).toBe('session_execution');
    expect((reopened.state(run.id).activeSession as { stage: string }).stage).toBe(stageBefore);
    await app2.advanceOneStep(run.id);
    const after = reopened.state(run.id);
    expect((after.activeSession as { stage: string }).stage).toBe('listener_batch');
    expect((after.activeSession as { currentSpeakerId: string | null }).currentSpeakerId).toBe(speakerBefore);
    expect(reopened.events(run.id, 'public').some((item) => item.type === 'speech.delivered')).toBe(true);
    reopened.close();
  });

  it('§remediation: a fresh motion window never reuses prior-window motions in ordering or ballots', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-window-isolation-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const { provider } = windowedProvider();
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'window-isolation' });
    // Window 1: three motions; the first passes and opens session 1.
    await advanceUntil(app, run.id, (phase) => phase === 'motion_validation');
    const window1 = store.db.prepare('SELECT id FROM motions_v2 WHERE run_id=? ORDER BY id').all(run.id) as Array<{ id: string }>;
    expect(window1).toHaveLength(3);
    const window1Step = (store.db.prepare('SELECT created_step_seq FROM motions_v2 WHERE run_id=? ORDER BY id LIMIT 1').get(run.id) as { created_step_seq: number }).created_step_seq;
    // Motion A passes; session 1 opens and closes back into a fresh window.
    await advanceUntil(app, run.id, (phase, state) => phase === 'motion_window' && state.sessionCount === 1);
    expect(store.state(run.id).motionIds).toEqual([]);
    // Window 2 creates three new motions; then the validation step orders them.
    await advanceUntil(app, run.id, (phase) => phase === 'motion_validation');
    const window2 = store.db.prepare('SELECT id FROM motions_v2 WHERE run_id=? AND created_step_seq > ? ORDER BY id').all(run.id, window1Step) as Array<{ id: string }>;
    expect(window2).toHaveLength(3);
    const state2 = store.state(run.id) as { motionIds: string[] };
    // The motion step carries ONLY the current-window motions forward.
    expect(state2.motionIds).toEqual(window2.map((row) => row.id));
    expect(state2.motionIds.some((id: string) => window1.some((row) => row.id === id))).toBe(false);
    await app.advanceOneStep(run.id); // motion_validation: orders the window
    const afterValidation = store.state(run.id) as { orderedMotionIds: string[] };
    expect(afterValidation.orderedMotionIds).toHaveLength(3);
    expect(afterValidation.orderedMotionIds.some((id: string) => window1.some((row) => row.id === id))).toBe(false);
    expect(new Set(afterValidation.orderedMotionIds)).toEqual(new Set(window2.map((row) => row.id)));
    const orderEvent = store.events(run.id, 'public').filter((item) => item.type === 'chair.motion_order').at(-1)!;
    expect(orderEvent.payload.motionIds).toEqual(afterValidation.orderedMotionIds);
    // The second ballot references a window-2 motion and session 2 opens from it.
    await advanceUntil(app, run.id, (phase, state) => phase === 'session_execution' && state.sessionCount === 2);
    const session2 = store.sessionHistory(run.id)[1]!;
    const originRefId = store.sessionRow(session2.id)!.originRefId;
    expect(session2.originType).toBe('passed_motion');
    expect(window2.map((row) => row.id)).toContain(originRefId);
    expect(window1.some((row) => row.id === originRefId)).toBe(false);
    const ballot = store.db.prepare('SELECT motion_id FROM ballots WHERE run_id=? ORDER BY created_step_seq DESC LIMIT 1').get(run.id) as { motion_id: string | null };
    expect(window2.map((row) => row.id)).toContain(ballot.motion_id);
    store.close();
  });

  it('§remediation: recovery after a reopen sees only the current-window motions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-window-recovery-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const { provider } = windowedProvider();
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'window-recovery' });
    // Window 1 passes motion A, session 1 closes, window 2 commits its motions.
    await advanceUntil(app, run.id, (phase, state) => phase === 'motion_validation' && state.sessionCount === 1);
    const window2Step = (store.db.prepare('SELECT MAX(created_step_seq) AS step FROM motions_v2 WHERE run_id=?').get(run.id) as { step: number }).step;
    const window1 = store.db.prepare('SELECT id FROM motions_v2 WHERE run_id=? AND created_step_seq < ? ORDER BY id').all(run.id, window2Step) as Array<{ id: string }>;
    expect(window1).toHaveLength(3);
    const current = store.db.prepare('SELECT id FROM motions_v2 WHERE run_id=? AND created_step_seq=? ORDER BY id').all(run.id, window2Step) as Array<{ id: string }>;
    expect(current).toHaveLength(3);
    store.close();
    // Reopen the database before validation: only the window-2 ids survive.
    const reopened = new HarnessDatabase(join(root, 'db.sqlite'));
    const app2 = new HarnessApplication(reopened, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(reopened, provider) });
    expect(reopened.state(run.id).motionIds).toEqual(current.map((row) => row.id));
    await app2.advanceOneStep(run.id);
    const after = reopened.state(run.id) as { orderedMotionIds: string[] };
    expect(after.orderedMotionIds).toEqual(current.map((row) => row.id));
    expect(after.orderedMotionIds.some((id: string) => window1.some((row) => row.id === id))).toBe(false);
    reopened.close();
  });

  it('§remediation: a window with no valid motions opens the fallback caucus without reusing a passed motion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-window-fallback-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const { provider } = windowedProvider(true);
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'window-fallback' });
    // Window 1: motion A passes; session 1 opens from it and closes.
    await advanceUntil(app, run.id, (phase, state) => phase === 'motion_window' && state.sessionCount === 1);
    const window1 = store.db.prepare('SELECT id FROM motions_v2 WHERE run_id=? ORDER BY id').all(run.id) as Array<{ id: string }>;
    expect(window1).toHaveLength(3);
    // Window 2: no valid motions — the fallback caucus must open, not A.
    await advanceUntil(app, run.id, (phase, state) => phase === 'session_execution' && state.sessionCount === 2);
    const session2 = store.sessionHistory(run.id)[1]!;
    expect(session2.originType).toBe('scenario_fallback');
    const state = store.state(run.id);
    expect(state.motionIds).toEqual([]);
    expect(state.selectedMotionId).toBeNull();
    expect(store.events(run.id, 'public').some((item) => item.type === 'chair.fallback_caucus')).toBe(true);
    // Window 2 produced no motion rows at all — motion A was not reused.
    const window2Motions = store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=? AND created_step_seq > (SELECT MIN(created_step_seq) FROM motions_v2 WHERE run_id=?)').get(run.id, run.id) as { n: number };
    expect(window2Motions.n).toBe(0);
    store.close();
  });

  it('a no_action run still closes both sessions and completes deterministically', async () => {
    const { store, app, run } = await setup('no_action', 'session-kernel-no-action');
    for (let index = 0; index < 200; index += 1) {
      const current = app.getRun(run.id);
      if (current.status === 'completed') break;
      await app.advanceOneStep(run.id);
    }
    const done = app.getRun(run.id);
    expect(done.status).toBe('completed');
    expect(done.phase).toBe('run_complete');
    expect(store.sessionHistory(run.id)).toHaveLength(2);
    expect(store.sessionHistory(run.id).every((row) => row.status === 'closed')).toBe(true);
    expect(store.events(run.id, 'public').filter((item) => item.type === 'chair.no_speakers')).toHaveLength(2);
    store.close();
  });
});
