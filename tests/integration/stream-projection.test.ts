/**
 * Phase 4: stream projection and the v2 read/live API (revision directive
 * §11, §20, §21.2 comparison tests).
 *
 * - the projector materializes committed state: every v1 public event maps
 *   to a proceeding moment, every committed step to a step boundary with
 *   range/hash/activity count, and every activity has a detail + trace
 * - live SSE uses stream_seq ids and the §20.2 event names
 * - rebuild replays the stream deterministically
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

// §corrective F1: the live stream is operator-guarded (the envelope carries
// delegate-private deltas).
process.env.MUN_OPERATOR_TOKEN = 'projection-operator-token';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-projection-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'projection' });
  return { store, app, run };
}

async function driveSteps(app: HarnessApplication, runId: string, maxSteps: number) {
  app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
  for (let i = 0; i < maxSteps; i += 1) {
    const run = app.getRun(runId);
    if (run.status === 'completed' || run.status === 'paused') break;
    await app.advanceOneStep(runId);
  }
}

describe('stream projection (v2)', () => {
  it('projects committed state into moments that match the v1 records', async () => {
    const { store, app, run } = await setup();
    await driveSteps(app, run.id, 12);
    const snapshot = app.streamSnapshot(run.id, { limit: 200 });
    expect(snapshot.latestStreamSeq).toBe(app.spine.latestSeq(run.id));
    const moments = snapshot.moments;

    // Every v1 public event has a proceeding moment in the same order.
    const publicEvents = store.events(run.id, 'public');
    const proceedings = moments.filter((moment) => moment.kind === 'proceeding');
    expect(proceedings.length).toBe(publicEvents.length);
    proceedings.forEach((moment, index) => {
      expect(moment.title).toBe(publicEvents[index]!.content);
      expect(moment.visibility).toBe('public');
      expect(moment.status).toBe('completed');
      expect((moment.metadata as { domainEventId: string }).domainEventId).toBe(publicEvents[index]!.id);
    });

    // Every committed step has a step boundary with range, hash, and count.
    const steps = store.db.prepare('SELECT * FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(run.id) as Array<Record<string, unknown>>;
    const boundaries = moments.filter((moment) => moment.kind === 'step_boundary');
    expect(boundaries.length).toBe(steps.length);
    for (const step of steps) {
      const boundary = boundaries.find((moment) => (moment.metadata as { stepId: string }).stepId === step.id)!;
      const detail = app.stepDetail(run.id, step.id as string) as { step: Record<string, unknown>; streamRange: { first: number; last: number }; stateAfterHash: string; events: unknown[]; activities: unknown[]; randomDraws: unknown[]; effects: Record<string, unknown> };
      expect(detail.streamRange).toEqual({ first: step.first_stream_seq, last: step.last_stream_seq });
      expect(detail.stateAfterHash).toBe(step.state_after_hash);
      expect(detail.events.length).toBe((step.last_stream_seq as number) - (step.first_stream_seq as number) + 1);
      expect((boundary.metadata as { stepSeq: number }).stepSeq).toBe(step.step_seq);
      expect((boundary.metadata as { activityCount: number }).activityCount).toBe(detail.activities.length);
      expect(Array.isArray(detail.randomDraws)).toBe(true);
      expect(typeof detail.effects).toBe('object');
    }

    // Every activity has a detail with attempt, committed step, and a trace.
    const activityRows = store.db.prepare('SELECT id,status,step_attempt_id,committed_step_id FROM activities WHERE run_id=?').all(run.id) as Array<Record<string, unknown>>;
    expect(activityRows.length).toBeGreaterThan(0);
    for (const activity of activityRows) {
      const detail = app.activityDetail(run.id, activity.id as string) as { activity: Record<string, unknown>; attempt: Record<string, unknown> | undefined; committedStep: Record<string, unknown> | undefined; invocations: unknown[]; artifactEffects: unknown[]; failure: { message: string } | null };
      expect(detail.activity).toBeDefined();
      expect(detail.attempt?.id ?? null).toBe(activity.step_attempt_id);
      if (activity.status === 'completed') expect(detail.committedStep?.id ?? null).toBe(activity.committed_step_id);
      expect(Array.isArray(detail.invocations)).toBe(true);
      expect(Array.isArray(detail.artifactEffects)).toBe(true);
      if (activity.status === 'failed') expect(detail.failure).not.toBeNull();
      const trace = app.activityTrace(run.id, activity.id as string);
      expect(trace.nodes.length).toBeGreaterThan(0);
      const roots = trace.nodes.filter((node) => (node as { parentNodeId: string | null }).parentNodeId === null);
      expect(roots.length).toBe(1);
    }
    store.close();
  });

  it('serves a live SSE feed with one canonical envelope per stream sequence', async () => {
    const { store, app, run } = await setup();
    const server = buildServer(app);
    await server.listen({ host: '127.0.0.1', port: 0 });
    const port = (server.server.address() as { port: number }).port;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      // §corrective F1: an operator-authenticated client receives the
      // canonical envelope — one `live.update` frame per durable sequence,
      // carrying moment delta + signals. Everything else (trace node names,
      // stream.moment_* split frames) was consolidated into the envelope.
      const response = await fetch(`http://127.0.0.1:${port}/api/v2/runs/${run.id}/live`, { signal: controller.signal, headers: { Authorization: `Bearer ${process.env.MUN_OPERATOR_TOKEN ?? ''}` } });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const seen: Array<{ id: number; event: string; data: { streamSeq: number; momentDelta?: { moment: { revision: number; id: string } }; signals: string[] } }> = [];
      const drain = async () => {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const idLine = block.split('\n').find((line) => line.startsWith('id: '));
          const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
          const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
          if (idLine && eventLine && dataLine) seen.push({ id: Number(idLine.slice(4)), event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) });
          boundary = buffer.indexOf('\n\n');
        }
      };
      store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
      await app.advanceOneStep(run.id);
      for (let guard = 0; guard < 40 && !seen.some((item) => item.data.signals?.includes('step.committed')); guard += 1) await drain();
      controller.abort();
      expect(seen.some((item) => item.data.signals?.includes('step.committed'))).toBe(true);
      // ONE frame per durable sequence, all under the canonical event name.
      expect(seen.length).toBeGreaterThan(0);
      for (const item of seen) expect(item.event).toBe('live.update');
      const ids = seen.map((item) => item.id);
      expect([...new Set(ids)].length).toBe(ids.length); // no duplicate frames
      expect([...ids].sort((a, b) => a - b)).toEqual(ids); // non-decreasing
      const latest = app.spine.latestSeq(run.id);
      for (const id of ids) expect(id).toBeGreaterThanOrEqual(1);
      expect(Math.max(...ids)).toBeLessThanOrEqual(latest);
      // The committed step produced a moment delta with a revisioned moment.
      const momentEvents = seen.filter((item) => item.data.momentDelta !== undefined);
      expect(momentEvents.length).toBeGreaterThan(0);
      for (const item of momentEvents) {
        const moment = item.data.momentDelta!.moment;
        expect(moment.revision).toBeGreaterThanOrEqual(1);
        expect(typeof moment.id).toBe('string');
      }
      await server.close();
    } finally {
      clearTimeout(timeout);
    }
    store.close();
  });

  it('rebuilds the projection deterministically', async () => {
    const { store, app, run } = await setup();
    await driveSteps(app, run.id, 8);
    const before = app.streamSnapshot(run.id, { limit: 200 }).moments;
    const beforeLatest = app.spine.latestSeq(run.id);
    const rebuilt = app.rebuildProjection(run.id);
    expect(rebuilt.lastStreamSeq).toBe(beforeLatest);
    const after = app.streamSnapshot(run.id, { limit: 200 }).moments;
    expect(after.map((moment) => moment.id).sort()).toEqual(before.map((moment) => moment.id).sort());
    // Deterministic: revisions replay identically.
    expect(after.map((moment) => ({ id: moment.id, revision: moment.revision, status: moment.status }))).toEqual(before.map((moment) => ({ id: moment.id, revision: moment.revision, status: moment.status })));
    // The rebuild is recorded on the spine.
    const technical = app.spine.store.list(run.id, rebuilt.lastStreamSeq, 1);
    expect(technical[0]?.eventType).toBe('technical.projection_rebuilt');
    // Rebuilding again replays the extra technical event, and is otherwise idempotent.
    const again = app.rebuildProjection(run.id);
    expect(again.appliedEvents).toBe(rebuilt.appliedEvents + 1);
    expect(again.lastStreamSeq).toBeGreaterThan(rebuilt.lastStreamSeq);
    store.close();
  });

  it('Phase H: a newly issued stop_now projects the canonical control notice', async () => {
    const { store, app, run } = await setup();
    // The engine emits the CANONICAL event name for stop_now (control
    // events live on the runtime-event spine, not the trace-event store).
    app.applyControl(run.id, 'stop_now');
    const runtimeEvents = app.spine.store.list(run.id, 0, 100);
    expect(runtimeEvents.some((item) => item.eventType === 'control.stop_requested')).toBe(true);
    expect(runtimeEvents.some((item) => item.eventType === 'control.stop_now_requested')).toBe(false);
    // The projector folds the canonical event into an ambient control
    // notice — the operator stream must show the stop, never silently drop
    // it (the legacy-name-only matcher was the defect).
    const moments = app.streamSnapshot(run.id, { limit: 200 }).moments;
    const stopNotice = moments.filter((moment) => moment.kind === 'control_notice' && String(moment.metadata?.action ?? '').includes('stop'));
    expect(stopNotice.length).toBe(1);
    expect(stopNotice[0]!.metadata).toMatchObject({ action: 'stop_requested' });
    expect(String(stopNotice[0]!.title)).toContain('stop_requested');
    // Rebuild replays it identically (idempotent, canonical name retained).
    const before = moments.filter((moment) => moment.kind === 'control_notice').map((moment) => ({ id: moment.id, title: moment.title, revision: moment.revision }));
    const rebuilt = app.rebuildProjection(run.id);
    const after = app.streamSnapshot(run.id, { limit: 200 }).moments.filter((moment) => moment.kind === 'control_notice').map((moment) => ({ id: moment.id, title: moment.title, revision: moment.revision }));
    expect(after).toEqual(before);
    expect(rebuilt.lastStreamSeq).toBeGreaterThan(0);
    store.close();
  });
});
