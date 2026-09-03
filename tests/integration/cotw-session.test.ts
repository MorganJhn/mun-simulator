/**
 * §Phase-5 focused integration coverage for the consultation of the whole:
 * a full deterministic COTW session through the mock provider — floor
 * requests, fair recognition, speeches with references, all-settled
 * listener barrier, commit-only time, and a clean return to the motion
 * window. The COTW is exercised as its own session kind (never an alias of
 * the moderated caucus) with its own runtime events.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

function scriptedRun(profile: import('../../packages/contracts/src/index.js').MockProfile = 'happy_path', seed = 'cotw-e2e') {
  const root = mkdtempSync(join(tmpdir(), 'mun-cotw-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const script: Record<number, { motionType: 'consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }> = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      index + 1,
      { motionType: 'consultation_of_whole' as const, topic: 'Verification annex of the working paper', totalDurationSeconds: 120, turnDurationSeconds: 30 },
    ]),
  );
  return { store, app, script, profile, seed };
}

async function runToCompletion(app: HarnessApplication, script: Record<number, { motionType: 'consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }>, profile: import('../../packages/contracts/src/index.js').MockProfile, seed: string) {
  const run = await app.createRun({ scenarioId: 'cotw-2024', mode: 'mock', mockProfile: profile, seed, mockScripting: { motionByRosterPosition: script } });
  // v2 boundary runs (the coordinator never auto-resolves holds); automation
  // approves the review and resolves session holds with the same durable
  // commands the operator UI queues.
  let done = app.getRun(run.id);
  let guard = 0;
  let lastStep = -1;
  let still = 0;
  while (done.status !== 'completed') {
    if (done.status === 'failed' || ++guard > 1200) throw new Error('run did not complete');
    app.applyControl(run.id, 'start_auto', 'boundary');
    await app.coordinator.waitForIdle(run.id);
    done = app.getRun(run.id);
    if (done.status !== 'paused') continue;
    if (done.phase === 'preparation_review') {
      const overview = app.store.preparation.overview(run.id);
      const settled = new Set(['ready', 'incomplete_budget_exhausted', 'accepted_incomplete', 'validation_flagged', 'blocked_provider', 'paused', 'coverage_met', 'prepared']);
      const notReady = overview.delegates.filter((d) => d.status !== 'ready' && d.status !== 'accepted_incomplete');
      if (notReady.some((d) => !settled.has(d.status))) break;
      for (const d of notReady) app.store.preparation.setDelegateStatus(run.id, d.delegateId, 'accepted_incomplete', null);
      app.store.preparation.queueIntervention({ runId: run.id, delegateId: null, kind: 'continue', commandId: `cotw-approve-${guard}` });
    } else if (done.phase === 'session_hold') {
      const st = app.store.state(run.id) as { scheduleCursor?: number; scheduledSession?: { instanceId: string | null } | null };
      const sched = app.store.scenario(run.id).conferenceSchedule.sessions;
      const tg = { expectedStepSeq: done.stepSeq, expectedPhase: done.phase, expectedActiveBranchId: done.activeBranchId ?? '', expectedScheduledSessionInstanceId: st.scheduledSession?.instanceId ?? null };
      if ((st.scheduleCursor ?? 0) >= sched.length) app.timeline.complete(run.id, tg); else app.timeline.continue(run.id, tg);
    } else {
      // Genuine boundary: keep driving while steps commit; a parked run
      // (no step progress) returns so the caller fails fast, never spins.
      if (done.stepSeq === lastStep) { if (++still > 5) break; } else { still = 0; lastStep = done.stepSeq; }
    }
  }
  return done;
}

describe('consultation of the whole integration', () => {
  it('runs a full COTW session: recognition, speeches with references, listener barrier, clean close', async () => {
    const { store, app, script, profile, seed } = scriptedRun();
    const run = await runToCompletion(app, script, profile, seed);
    expect(run.status).toBe('completed');

    const sessions = store.db.prepare('SELECT id, session_kind AS kind, stage, remaining_seconds, status FROM committee_sessions WHERE run_id=? ORDER BY created_at').all(run.id) as Array<{ id: string; kind: string; stage: string; remaining_seconds: number; status: string }>;
    const cotw = sessions.find((session) => session.kind === 'consultation_of_whole');
    expect(cotw).toBeDefined();
    expect(cotw!.status).toBe('closed');

    // The COTW is its own kind and NOT a moderated caucus.
    const moderated = sessions.filter((session) => session.kind === 'moderated_caucus');
    expect(moderated.length).toBe(0);

    // Speeches were committed with references; recognition happened.
    const trace = store.db.prepare('SELECT type, actor_id, content, payload_json AS payload FROM trace_events WHERE run_id=? ORDER BY event_seq').all(run.id) as Array<{ type: string; actor_id: string | null; content: string; payload: string }>;
    const committed = trace.filter((item) => item.type === 'cotw.speech_committed');
    expect(committed.length).toBeGreaterThanOrEqual(2);
    const recognized = trace.filter((item) => item.type === 'cotw.speaker_recognized');
    expect(recognized.length).toBe(committed.length);
    const opened = trace.filter((item) => item.type === 'session.cotw_opened');
    expect(opened.length).toBe(1);
    const closed = trace.filter((item) => item.type === 'session.cotw_closed');
    expect(closed.length).toBe(1);

    // Every speech after the first cites a prior public event (the mock
    // references earlier cotw.speech_committed events).
    const publicEvents = store.db.prepare("SELECT id, type, event_seq FROM trace_events WHERE run_id=? AND visibility='public' ORDER BY event_seq").all(run.id) as Array<{ id: string; type: string; event_seq: number }>;
    // References ride in the event payload; at least one committed speech
    // cites an earlier speech event id.
    const withReferences = committed.filter((item) => {
      try {
        const payload = JSON.parse(item.payload) as { references?: string[] };
        return (payload.references?.length ?? 0) > 0;
      } catch {
        return false;
      }
    });
    expect(withReferences.length).toBeGreaterThanOrEqual(1);
    // And the referenced ids are real public events of this run.
    const publicIds = new Set(publicEvents.map((item) => item.id));
    for (const item of withReferences) {
      const payload = JSON.parse(item.payload) as { references?: string[] };
      for (const reference of payload.references ?? []) {
        expect(publicIds.has(reference), `reference ${reference} is a public event of the run`).toBe(true);
      }
    }

    // Listener barrier completed for every speech.
    const listenerBatches = trace.filter((item) => item.type === 'cotw.listener_batch_completed');
    expect(listenerBatches.length).toBe(committed.length);

    // Commit-only time: the remaining clock is an exact multiple of the
    // turn slice and equals total - committedTurns * turnSeconds.
    expect(cotw!.remaining_seconds % 30).toBe(0);
    expect(cotw!.remaining_seconds).toBe(120 - committed.length * 30);
  });

  it('stop during a speech consumes no time', async () => {
    const { store, app, script } = scriptedRun();
    const run = await app.createRun({ scenarioId: 'cotw-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'cotw-stop', mockScripting: { motionByRosterPosition: script } });
    const sessionRow = (): { remaining_seconds: number; stage: string } | undefined => store.db.prepare('SELECT remaining_seconds, stage FROM committee_sessions WHERE run_id=? ORDER BY created_at DESC LIMIT 1').get(run.id) as { remaining_seconds: number; stage: string } | undefined;
    let guard = 0;
    // Drive one step at a time until the session rests in the speech stage.
    while (guard < 2000) {
      const session = sessionRow();
      if (session?.stage === 'speech') break;
      try { await app.advanceOneStep(run.id); } catch { /* a natural pause between steps is fine */ }
      guard += 1;
    }
    expect(sessionRow()?.stage).toBe('speech');
    const before = sessionRow()!.remaining_seconds;
    // A cancelled attempt (stop_now semantics) commits nothing: the signal
    // aborts the in-flight speech step before any decision is reduced, so
    // no time is consumed.
    const controller = new AbortController();
    controller.abort();
    await app.advanceOneStep(run.id, { workerOwner: 'stop-test', workerEpoch: 1, signal: controller.signal });
    const after = sessionRow();
    expect(after!.stage).toBe('speech');
    expect(after!.remaining_seconds).toBe(before);
    // The run still completes afterwards.
    let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    while (done.status !== 'completed' && guard++ < 2000) {
      done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    }
    expect(done.status).toBe('completed');
    const final = store.db.prepare('SELECT status FROM committee_sessions WHERE run_id=? AND session_kind=? ORDER BY created_at DESC LIMIT 1').get(run.id, 'consultation_of_whole') as { status: string } | undefined;
    expect(final?.status).toBe('closed');
  });

  it('listener failures never invalidate a committed speech (fault profile)', async () => {
    const { store, app, script, profile, seed } = scriptedRun('fault_injection', 'cotw-fault');
    const run = await runToCompletion(app, script, profile, seed);
    expect(run.status).toBe('completed');
    const trace = store.db.prepare('SELECT type FROM trace_events WHERE run_id=? ORDER BY event_seq').all(run.id) as Array<{ type: string }>;
    const committed = trace.filter((item) => item.type === 'cotw.speech_committed');
    const listenerBatches = trace.filter((item) => item.type === 'cotw.listener_batch_completed');
    expect(committed.length).toBeGreaterThanOrEqual(1);
    expect(listenerBatches.length).toBe(committed.length);
  });
});
