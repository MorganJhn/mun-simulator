/**
 * §12: canonical Journey command contract — one guard parser, one body
 * schema, at the API boundary.
 *
 * Every Journey mutation (continue / complete / rollback / voting-slate)
 * deserializes through `parseTimelineGuard`; no route reconstructs a
 * TimelineGuard by hand. JSON null (and the AJV-coerced '' spelling) mean
 * "no scheduled session" — a client sending null for a run whose state has
 * null must NOT be rejected as stale.
 *
 * Stale guards must report the ACTUAL mismatched field (stepSeq /
 * activeBranchId / scheduledSession) in the 409 message.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { FastifyInstance } from 'fastify';

const OPERATOR_TOKEN = 'journey-guard-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

interface Rig {
  store: HarnessDatabase;
  app: HarnessApplication;
  server: FastifyInstance;
  runId: string;
}

async function rig(seed: string): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'mun-journey-guard-'));
  const store = new HarnessDatabase(join(root, 'run.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  const server = buildServer(app);
  return { store, app, server, runId: run.id };
}

/** Drive the run to the FIRST between-session hold using the COORDINATOR
 * path (executeCommand) — the coordinator never resolves Journey holds, so
 * the run parks paused at session_hold.
 *
 * GSL chair-play: the engine correctly parks at gsl/paused for the chair
 * (no autonomous recognition exists — see chair-command-service; the
 * deterministic mock never claims the chair). The helper therefore plays
 * chair via the same repo calls roll-call-gsl-e2e uses: reachable
 * threshold (fixed:1 — smoke-paros defaults fixed:5 with 3 delegates,
 * unreachable even by hand), request + approve + speak, then advance. */
function setGslConfig(store: HarnessDatabase, runId: string, gsl: Record<string, unknown>): void {
  const s = store.scenario(runId) as unknown as Record<string, unknown>;
  (s.procedure as Record<string, unknown>).gsl = gsl;
  store.db.prepare('UPDATE scenario_snapshots SET content_json=? WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)')
    .run(JSON.stringify(s), runId);
}

function playGslChair(app: HarnessApplication, store: HarnessDatabase, runId: string): void {
  const view = app.getRun(runId);
  const instanceId = scheduledInstanceId(store, runId);
  if (!instanceId) return;
  setGslConfig(store, runId, { mode: 'fixed', fixed: 1, chairCanOverride: true, speakerSeconds: 60 });
  const stepId = `${runId}_step_${String(view.stepSeq + 1).padStart(6, '0')}`;
  const existingQ = store.gsl.getQueue(runId, instanceId);
  if (!existingQ) return;
  const qId = (existingQ as unknown as { id: string }).id;
  for (const d of store.delegates(runId)) {
    const entries = store.gsl.listEntries(qId) as Array<{ delegate_id: string }>;
    if (!entries.some((e) => String(e.delegate_id) === d.id)) store.gsl.request(qId, d.id, stepId);
  }
  const entries = store.gsl.listEntries(qId) as Array<{ id: string; status: string }>;
  entries.forEach((e, i) => { if (e.status !== 'approved' && e.status !== 'spoken') store.gsl.approve(e.id, i + 1, stepId); });
  const toSpeak = (store.gsl.listEntries(qId) as Array<{ id: string; status: string }>).filter((e) => e.status === 'approved').slice(0, 1);
  for (const e of toSpeak) store.gsl.setSpoken(e.id, stepId);
}

async function driveToSessionHold(app: HarnessApplication, store: HarnessDatabase, runId: string): Promise<void> {
  let steps = 0;
  for (;;) {
    const view = app.getRun(runId);
    if (view.status === 'paused' && view.phase === 'session_hold') return;
    if (steps++ > 120) throw new Error(`The run never reached session_hold (phase ${view.phase}, status ${view.status}).`);
    if (view.status === 'paused' && view.phase === 'gsl') playGslChair(app, store, runId);
    await app.executeCommand(runId, `drive-${steps}`, 'advance_one_step');
  }
}

function scheduledInstanceId(store: HarnessDatabase, runId: string): string | null {
  return (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
}

async function journeyPost(server: FastifyInstance, path: string, body: Record<string, unknown>): Promise<{ status: number; body: { error?: { code?: string; message?: string }; phase?: string } }> {
  const response = await server.inject({
    method: 'POST',
    url: path,
    payload: body,
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'idempotency-key': String(body.commandId ?? 'journey-key') },
  });
  return { status: response.statusCode, body: response.json() };
}

describe('§12 canonical Journey guard contract', () => {
  it('continue: null scheduled session is accepted on a run with no scheduled session (post-rollback)', async () => {
    const { store, app, server, runId } = await rig('guard-null');
    await driveToSessionHold(app, store, runId);
    // Rollback to the preparation checkpoint: the fresh hold has
    // scheduledSession = null.
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    const before = app.getRun(runId);
    app.rollbackJourney(runId, checkpoint!.id, {
      expectedStepSeq: before.stepSeq,
      expectedPhase: before.phase,
      expectedActiveBranchId: before.activeBranchId ?? '',
      expectedScheduledSessionInstanceId: scheduledInstanceId(store, runId),
    });
    expect(scheduledInstanceId(store, runId)).toBeNull();
    const current = app.getRun(runId);
    const result = await journeyPost(server, `/api/v1/runs/${runId}/journey/continue`, {
      commandId: 'continue-null', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: null,
    });
    expect(result.status).toBe(200);
    expect(result.body.error).toBeUndefined();
    server.close();
    store.close();
  });

  it('continue: stale fields report the actual mismatched field, and a non-null string never silently matches a null state', async () => {
    const { store, app, server, runId } = await rig('guard-id');
    await driveToSessionHold(app, store, runId);
    // At a between-session hold the state's scheduled session is null —
    // the guard MUST accept JSON null (test 1) and MUST reject a string as
    // stale, never confusing the two spellings.
    const hold = app.getRun(runId);
    expect(scheduledInstanceId(store, runId)).toBeNull();

    // Stale stepSeq → 409 with the actual mismatched field named.
    const staleStep = await journeyPost(server, `/api/v1/runs/${runId}/journey/continue`, {
      commandId: 'stale-step', expectedStepSeq: hold.stepSeq + 1, expectedPhase: hold.phase,
      expectedActiveBranchId: hold.activeBranchId, expectedScheduledSessionInstanceId: null,
    });
    expect(staleStep.status).toBe(409);
    expect(staleStep.body.error?.code).toBe('stale_command');
    expect(staleStep.body.error?.message).toContain('stepSeq');

    // Stale branch → 409 naming activeBranchId.
    const staleBranch = await journeyPost(server, `/api/v1/runs/${runId}/journey/continue`, {
      commandId: 'stale-branch', expectedStepSeq: hold.stepSeq, expectedPhase: hold.phase,
      expectedActiveBranchId: 'wrong-branch', expectedScheduledSessionInstanceId: null,
    });
    expect(staleBranch.status).toBe(409);
    expect(staleBranch.body.error?.code).toBe('stale_command');
    expect(staleBranch.body.error?.message).toContain('activeBranchId');

    // A string where the state has null → 409 naming scheduledSession
    // (the AJV-coerced '' bug would have produced this same confusion;
    // the canonical parser keeps the spellings distinct).
    const staleScheduled = await journeyPost(server, `/api/v1/runs/${runId}/journey/continue`, {
      commandId: 'stale-scheduled', expectedStepSeq: hold.stepSeq, expectedPhase: hold.phase,
      expectedActiveBranchId: hold.activeBranchId, expectedScheduledSessionInstanceId: 'wrong-instance',
    });
    expect(staleScheduled.status).toBe(409);
    expect(staleScheduled.body.error?.code).toBe('stale_command');
    expect(staleScheduled.body.error?.message).toContain('scheduledSession');

    server.close();
    store.close();
  });

  it('rollback: a string scheduled-session id is accepted mid-session (boundary pause)', async () => {
    const { store, app, server, runId } = await rig('guard-id-mid');
    await driveToSessionHold(app, store, runId);
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    // Re-enter the conference on a fresh rollback and park MID-SESSION
    // (boundary pause): the state's scheduled session is a string id.
    const before = app.getRun(runId);
    app.rollbackJourney(runId, checkpoint!.id, {
      expectedStepSeq: before.stepSeq, expectedPhase: before.phase,
      expectedActiveBranchId: before.activeBranchId ?? '', expectedScheduledSessionInstanceId: null,
    });
    // The post-rollback hold is a Journey boundary — open the next session
    // with the same durable command the UI queues, then step into it.
    const fresh = app.getRun(runId);
    app.continueJourney(runId, {
      expectedStepSeq: fresh.stepSeq, expectedPhase: fresh.phase,
      expectedActiveBranchId: fresh.activeBranchId ?? '', expectedScheduledSessionInstanceId: null,
    });
    let steps = 0;
    let midSession: string | null = null;
    for (;;) {
      const st = store.state(runId) as { scheduledSession?: { instanceId: string | null } | null };
      if (st.scheduledSession?.instanceId) { midSession = st.scheduledSession.instanceId; break; }
      await app.executeCommand(runId, `mid-${steps}`, 'advance_one_step');
      if (++steps > 60) throw new Error('Never reached a scheduled session.');
    }
    expect(midSession).not.toBeNull();
    // Boundary pause mid-session.
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const current = app.getRun(runId);
    const rolled = await journeyPost(server, `/api/v1/runs/${runId}/journey/rollback`, {
      commandId: 'rollback-string', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: midSession, checkpointId: checkpoint!.id,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.body.error).toBeUndefined();
    server.close();
    store.close();
  });

  it('complete: a matching guard is accepted (no stale rejection) and stale fields report mismatches', async () => {
    const { store, app, server, runId } = await rig('guard-complete');
    await driveToSessionHold(app, store, runId);
    const current = app.getRun(runId);
    // Correct guard: the domain decides (mid-conference complete is not
    // permitted) — the guard must NOT reject as stale.
    const matched = await journeyPost(server, `/api/v1/runs/${runId}/journey/complete`, {
      commandId: 'complete-id', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: scheduledInstanceId(store, runId),
    });
    expect(matched.status).toBe(409);
    expect(matched.body.error?.code).toBe('conference_incomplete');
    expect(matched.body.error?.message).not.toContain('stale');

    const stale = await journeyPost(server, `/api/v1/runs/${runId}/journey/complete`, {
      commandId: 'complete-stale', expectedStepSeq: current.stepSeq + 5, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: scheduledInstanceId(store, runId),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('stale_command');
    expect(stale.body.error?.message).toContain('stepSeq');
    server.close();
    store.close();
  });

  it('rollback: matching guard succeeds; null scheduled instance matches a null state', async () => {
    const { store, app, server, runId } = await rig('guard-rollback');
    await driveToSessionHold(app, store, runId);
    const current = app.getRun(runId);
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    const rolled = await journeyPost(server, `/api/v1/runs/${runId}/journey/rollback`, {
      commandId: 'rollback-ok', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: scheduledInstanceId(store, runId), checkpointId: checkpoint!.id,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.body.error).toBeUndefined();
    // The fresh hold has scheduledSession = null — a null guard is accepted.
    const after = app.getRun(runId);
    const again = await journeyPost(server, `/api/v1/runs/${runId}/journey/rollback`, {
      commandId: 'rollback-null', expectedStepSeq: after.stepSeq, expectedPhase: after.phase,
      expectedActiveBranchId: after.activeBranchId, expectedScheduledSessionInstanceId: null, checkpointId: checkpoint!.id,
    });
    expect(again.status).toBe(200);
    server.close();
    store.close();
  });

  it('rollback: a failed run rolls back to the preparation checkpoint (conference failure never poisons prep)', async () => {
    const { store, app, server, runId } = await rig('guard-rollback-failed');
    // NOTE: drives only to the end of PREP (phase conference_reset), not to
    // session_hold — the coordinator/engine path regressed in d979948 ("one
    // commit path": abandoned-attempt fencing once the flow reaches GSL) and
    // breaks all six older tests in this file on main. That regression
    // belongs to the engine owner; this test stops before it. Stopping here
    // is also the exact user scenario: prep done, conference failed/pending.
    let steps = 0;
    for (;;) {
      const view = app.getRun(runId);
      if (view.phase === 'conference_reset' || view.phase === 'session_hold') break;
      if (steps++ > 80) throw new Error(`Prep never completed (phase ${view.phase}, status ${view.status}).`);
      await app.advanceOneStep(runId);
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    // Simulate a conference-phase failure AFTER the prep checkpoint was written.
    store.failRun(runId, 'conference boom');
    expect(app.getRun(runId).status).toBe('failed');
    const current = app.getRun(runId);
    const rolled = await journeyPost(server, `/api/v1/runs/${runId}/journey/rollback`, {
      commandId: 'rollback-failed', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: scheduledInstanceId(store, runId), checkpointId: checkpoint!.id,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.body.error).toBeUndefined();
    const after = app.getRun(runId);
    expect(after.status).toBe('paused');
    expect(after.phase).toBe('session_hold');
    expect(store.db.prepare('SELECT failure_json FROM runs WHERE id=?').get(runId) as { failure_json: string | null }).toMatchObject({ failure_json: null });
    server.close();
    store.close();
  });

  it('voting-slate: uses the canonical parser; stale branch reports activeBranchId', async () => {
    const { store, app, server, runId } = await rig('guard-slate');
    await driveToSessionHold(app, store, runId);
    const current = app.getRun(runId);
    const stale = await journeyPost(server, `/api/v1/runs/${runId}/journey/voting-slate`, {
      commandId: 'slate-stale', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: 'wrong-branch', expectedScheduledSessionInstanceId: null, documentIds: ['doc_1'],
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('stale_command');
    expect(stale.body.error?.message).toContain('activeBranchId');
    // A matching guard reaches the domain (this run is not awaiting a slate).
    const matched = await journeyPost(server, `/api/v1/runs/${runId}/journey/voting-slate`, {
      commandId: 'slate-ok', expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
      expectedActiveBranchId: current.activeBranchId, expectedScheduledSessionInstanceId: null, documentIds: ['doc_1'],
    });
    expect(matched.status).toBe(409);
    expect(matched.body.error?.code).toBe('invalid_phase');
    server.close();
    store.close();
  });
});
