/**
 * §corrective S1: projection gap-recovery invariants.
 *
 * A durable runtime event must never be permanently skipped because
 * publication failed or a projector advanced past a gap:
 *
 * - direct store appends (commitStep effects bypass spine.emit) are folded
 *   in by syncTo/the polling publisher — never jumped over by in-order
 *   live applications;
 * - a live application that throws (e.g. FK mid-engine-transaction) leaves
 *   the projection offset behind and heals on the next syncTo;
 * - the projection offset advances only contiguously and monotonically
 *   (CAS — a concurrent lagging writer can never regress it);
 * - /stream-updates cursors in the future or across a history gap never
 *   make the offset jump over unprocessed events.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteStreamMomentRepository, SqliteRuntimeEventStore } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { NewRuntimeEvent } from '../../packages/domain/src/runtime-event.js';

process.env.MUN_OPERATOR_TOKEN = 'projection-operator-token';

const PROJECTOR = 'committee-stream-v1';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-projgap-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'gap-recovery' });
  return { store, app, run };
}

function startedEvent(runId: string, stepAttemptId: string): NewRuntimeEvent {
  return {
    runId,
    eventType: 'step_attempt.started',
    authority: 'observational',
    visibility: 'system',
    channel: 'technical',
    stepAttemptId,
    status: 'running',
    summary: `Step attempt started.`,
    payload: { attemptId: stepAttemptId, intendedStepSeq: 1, phaseBefore: 'preparation', resolutionType: 'resolution', workerEpoch: 1 },
  };
}

describe('projection gap recovery (§corrective S1, post-9afd2cc §17)', () => {
  it('a direct store append (publication bypassed) is repaired before a later live event materializes', async () => {
    const { store, app, run } = await setup();
    const spine = app.spine;
    const baseline = spine.latestSeq(run.id); // run bootstrap events (1..N)

    // The engine appends a motion directly to the durable store (commitStep
    // effects bypass spine.emit — no in-process publication).
    // Bootstrap the projection to the run's creation tail (the poll/SSE
    // replay do this in production).
    app.projector.syncTo(run.id, baseline);

    // The engine appends a motion directly to the durable store (commitStep
    // effects bypass spine.emit — no in-process publication).
    const direct = new SqliteRuntimeEventStore(store.db).append({
      runId: run.id,
      eventType: 'proceeding.public_event_committed',
      authority: 'observational',
      visibility: 'public',
      channel: 'proceeding',
      summary: 'A motion was submitted.',
      payload: { type: 'motion.submitted', motionId: 'mot_test_1', content: 'x', delegateId: 'd1' },
    });

    // In-order live events that FOLLOW the direct append are published and
    // applied — the new contract REPAIRS the lower durable history first
    // (syncTo fills the gap) instead of materializing the later event ahead
    // of it.
    const after = spine.emit({
      runId: run.id,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      status: 'running',
      summary: 'Run status changed.',
      payload: { from: 'paused', to: 'running' },
    });
    app.projector.applyForSse(after);
    // The gap was repaired automatically: the offset now covers both events.
    expect(app.projector.latestProjectedSeq(run.id)).toBe(after.streamSeq);

    // A subsequent syncTo is a no-op (already converged).
    const applied = app.projector.syncTo(run.id, after.streamSeq);
    expect(applied).toMatchObject({ applied: 0, lastStreamSeq: after.streamSeq, complete: true });
    expect(app.projector.latestProjectedSeq(run.id)).toBe(after.streamSeq);
    const repo = new SqliteStreamMomentRepository(store.db);
    const moments = repo.listForRun(run.id);
    expect(moments.some((m) => m.kind === 'proceeding' && m.firstStreamSeq === direct.streamSeq)).toBe(true);
    store.close();
  });

  it('an unrepairable gap fails the later live application without materializing it', async () => {
    const { store, app, run } = await setup();
    const spine = app.spine;
    const baseline = spine.latestSeq(run.id);
    const attemptId = 'sat_gap_test_1';
    app.projector.syncTo(run.id, baseline);

    // The live listener folds step_attempt.started into the projection
    // BEFORE the step_attempts row exists (mid-engine-transaction) → the
    // moment write fails the FK and the application throws.
    const started = spine.append(startedEvent(run.id, attemptId)); // durable, not yet published
    expect(() => app.projector.applyForSse(started)).toThrow(/FOREIGN KEY|constraint/);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(baseline);

    // A later in-order event CANNOT materialize above the missing durable
    // event: the repair attempt fails and the application throws, leaving
    // the offset exactly where it was.
    const later = spine.emit({
      runId: run.id,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      status: 'running',
      summary: 'Run status changed.',
      payload: { from: 'paused', to: 'running' },
    });
    expect(() => app.projector.applyForSse(later)).toThrow(/Projection gap remains|FOREIGN KEY|constraint/);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(baseline);
    // No moment attributable solely to `later` was created before the gap
    // was repairable.
    const beforeRepair = new SqliteStreamMomentRepository(store.db).listForRun(run.id);
    expect(beforeRepair.some((m) => m.firstStreamSeq === later.streamSeq)).toBe(false);

    // The attempt row commits; the next syncTo retries the failed event and
    // converges the offset.
    store.insertAttempt(attemptId, run.id, null, 1, 'preparation', 'resolution', 'running', 'owner', 1, started.streamSeq, null, started.occurredAt, null, null, 'state-hash', 0);
    app.projector.syncTo(run.id, later.streamSeq);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(later.streamSeq);
    const repo = new SqliteStreamMomentRepository(store.db);
    const notice = repo.listForRun(run.id).find((m) => m.stepAttemptId === attemptId);
    expect(notice).toBeDefined();
    expect(notice!.kind).toBe('technical_notice');
    store.close();
  });

  it('projection offset advancement is monotonic (CAS) and rebuild resets explicitly', async () => {
    const { store, app, run } = await setup();
    const repo = new SqliteStreamMomentRepository(store.db);

    // A lagging concurrent writer must never regress the offset.
    repo.setProjectionState(run.id, PROJECTOR, 4, 100);
    repo.setProjectionState(run.id, PROJECTOR, 4, 50);
    repo.setProjectionState(run.id, PROJECTOR, 4, 101);
    expect(repo.getProjectionState(run.id, PROJECTOR)!.lastStreamSeq).toBe(101);

    // A stale replay through the projector is a no-op on the offset.
    app.projector.applyForSse({
      runId: run.id,
      id: 'rte_stale',
      streamSeq: 50,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      occurredAt: new Date().toISOString(),
      payload: { from: 'paused', to: 'running' },
    });
    expect(app.projector.latestProjectedSeq(run.id)).toBe(101);

    // Rebuild uses the explicit reset path (the CAS would refuse 0).
    repo.resetProjectionState(run.id, PROJECTOR, 4, 0);
    expect(repo.getProjectionState(run.id, PROJECTOR)!.lastStreamSeq).toBe(0);
    repo.resetProjectionState(run.id, PROJECTOR, 4, 7);
    expect(repo.getProjectionState(run.id, PROJECTOR)!.lastStreamSeq).toBe(7);
    store.close();
  });

  it('/stream-updates cursors across a future or history gap never jump the projection offset', async () => {
    const { store, app, run } = await setup();
    const server = buildServer(app);
    const spine = app.spine;
    const baseline = spine.latestSeq(run.id);
    const headers = { authorization: 'Bearer projection-operator-token', 'x-mun-view': 'omniscient' };

    // Durable events up to baseline+2.
    const a = spine.emit({ runId: run.id, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', status: 'running', summary: 's', payload: { from: 'paused', to: 'running' } });
    const b = spine.emit({ runId: run.id, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', status: 'running', summary: 's', payload: { from: 'running', to: 'running' } });
    app.projector.syncTo(run.id, baseline);

    // FUTURE cursor: the client claims to have processed `a`. The route
    // materializes the moments past the cursor — and the projector REPAIRS
    // the lower durable history first (a is applied in order) instead of
    // leaving a gap behind the offset.
    const future = await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/stream-updates?after=${a.streamSeq}&limit=100`, headers });
    expect(future.statusCode).toBe(200);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(b.streamSeq);

    // HISTORY cursor (client reconnects from the offset): the re-apply of
    // `a` is idempotent and the offset stays converged at `b`.
    const history = await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/stream-updates?after=${baseline}&limit=100`, headers });
    expect(history.statusCode).toBe(200);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(b.streamSeq);

    // A syncTo from a later reader converges the full history.
    app.projector.syncTo(run.id, spine.latestSeq(run.id));
    expect(app.projector.latestProjectedSeq(run.id)).toBe(spine.latestSeq(run.id));
    await server.close();
    store.close();
  });
});
