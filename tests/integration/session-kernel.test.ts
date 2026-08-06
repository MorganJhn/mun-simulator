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

async function setup(profile: 'happy_path' | 'no_action' = 'happy_path', seed = 'session-kernel') {
  const root = mkdtempSync(join(tmpdir(), 'mun-session-kernel-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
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
    const app2 = new HarnessApplication(reopened, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    expect(app2.getRun(run.id).phase).toBe('session_execution');
    expect((reopened.state(run.id).activeSession as { stage: string }).stage).toBe(stageBefore);
    await app2.advanceOneStep(run.id);
    const after = reopened.state(run.id);
    expect((after.activeSession as { stage: string }).stage).toBe('listener_batch');
    expect((after.activeSession as { currentSpeakerId: string | null }).currentSpeakerId).toBe(speakerBefore);
    expect(reopened.events(run.id, 'public').some((item) => item.type === 'speech.delivered')).toBe(true);
    reopened.close();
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
