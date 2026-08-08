/**
 * Addendum §12/Phase 0 §F: visibility enforcement, principal authorization,
 * and run isolation.
 *
 * §F1 X-MUN-View / ?view are display preferences, never authorization:
 * omniscient requires a trusted operator principal (Authorization: Bearer
 * <MUN_OPERATOR_TOKEN>); everything else resolves to public and private
 * endpoints reject with 403 BEFORE touching the store. §12.4 every entity
 * query is scoped by run_id; §12.5 required tests.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'visibility-test-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-vis-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
  const runA = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'vis-a' });
  const runB = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'vis-b' });
  // Drive run A far enough to produce activities, traces, and private events.
  app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runA.id);
  for (let i = 0; i < 12; i += 1) {
    const run = app.getRun(runA.id);
    if (run.status === 'completed' || run.status === 'paused') break;
    await app.advanceOneStep(runA.id);
  }
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
  return { store, app, runA, runB, server, base };
}

async function get(base: string, path: string, view?: string, operator = false): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
  if (view !== undefined) headers['x-mun-view'] = view;
  if (operator) headers['authorization'] = `Bearer ${OPERATOR_TOKEN}`;
  const response = await fetch(`${base}${path}`, { headers });
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? (JSON.parse(text) as unknown) : null; } catch { body = text; }
  return { status: response.status, body };
}

describe('visibility enforcement and run isolation (§12)', () => {
  it('run-scopes activity and trace queries: run A entities are not reachable through run B URLs', async () => {
    const { app, runA, runB } = await setup();
    const activity = app.store.activityRow(runA.id, (app.store.db.prepare('SELECT id FROM activities WHERE run_id=? LIMIT 1').get(runA.id) as { id: string }).id);
    expect(activity).toBeTruthy();
    const activityId = activity!.id as string;
    // Direct app-level checks.
    expect(() => app.activityDetail(runB.id, activityId)).toThrow('Activity not found');
    expect(() => app.activityTrace(runB.id, activityId)).toThrow('Activity not found');
    expect(app.activityDetail(runA.id, activityId)).toBeTruthy();
    const traceA = app.activityTrace(runA.id, activityId);
    expect(traceA.nodes.length).toBeGreaterThan(0);
    // A trace node id from run A must not resolve through run B either.
    const nodeId = (traceA.nodes[0] as { id: string }).id;
    const rowsB = app.store.db.prepare('SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND id=?').get(runB.id, nodeId) as { n: number };
    expect(rowsB.n).toBe(0);
  });

  it('activity + trace of run A cannot be fetched through run B URL over HTTP', async () => {
    const { app, runA, runB, server, base } = await setup();
    const activityId = (app.store.db.prepare('SELECT id FROM activities WHERE run_id=? LIMIT 1').get(runA.id) as { id: string }).id;
    const omni = { 'x-mun-view': 'omniscient', authorization: `Bearer ${OPERATOR_TOKEN}` };
    const crossActivity = await fetch(`${base}/api/v2/runs/${runB.id}/activities/${activityId}`, { headers: omni });
    expect(crossActivity.status).toBe(404);
    const crossTrace = await fetch(`${base}/api/v2/runs/${runB.id}/activities/${activityId}/trace`, { headers: omni });
    expect(crossTrace.status).toBe(404);
    const ownActivity = await fetch(`${base}/api/v2/runs/${runA.id}/activities/${activityId}`, { headers: omni });
    expect(ownActivity.status).toBe(200);
    await server.close();
  });

  it('public mode receives no delegate-private events and no private diagnostics', async () => {
    const { app, runA, server, base } = await setup();
    const events = await get(base, `/api/v1/runs/${runA.id}/events`, 'public');
    expect(events.status).toBe(200);
    const rows = events.body as Array<{ visibility?: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.visibility === undefined || row.visibility === 'public' || row.visibility === 'system')).toBe(true);
    // Private diagnostics are rejected before any store query.
    for (const path of [
      `/api/v1/runs/${runA.id}/invocations`,
      `/api/v1/runs/${runA.id}/provider-calls`,
      `/api/v1/runs/${runA.id}/tool-calls`,
      `/api/v1/runs/${runA.id}/context`,
      `/api/v1/runs/${runA.id}/traces`,
      `/api/v1/runs/${runA.id}/delegates/${(app.store.delegates(runA.id)[0] as { id: string }).id}/debug`,
      `/api/v2/runs/${runA.id}/steps/${(app.store.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? LIMIT 1').get(runA.id) as { id: string }).id}`,
    ]) {
      const response = await get(base, path, 'public');
      expect(response.status).toBe(403);
      expect((response.body as { error?: { code?: string } }).error?.code).toBe('visibility_forbidden');
    }
    await server.close();
  });

  it('omniscient mode requires an operator principal and receives the permitted private diagnostics', async () => {
    const { app, runA, server, base } = await setup();
    // §F1: the header alone must NOT elevate — no operator principal → 403.
    const denied = await get(base, `/api/v1/runs/${runA.id}/invocations`, 'omniscient');
    expect(denied.status).toBe(403);
    expect((denied.body as { error?: { code?: string } }).error?.code).toBe('visibility_forbidden');
    // An operator principal may request the private diagnostics.
    const invocations = await get(base, `/api/v1/runs/${runA.id}/invocations`, 'omniscient', true);
    expect(invocations.status).toBe(200);
    expect((invocations.body as unknown[]).length).toBeGreaterThan(0);
    const calls = await get(base, `/api/v1/runs/${runA.id}/provider-calls`, 'omniscient', true);
    expect(calls.status).toBe(200);
    const delegateId = (app.store.delegates(runA.id)[0] as { id: string }).id;
    const debug = await get(base, `/api/v1/runs/${runA.id}/delegates/${delegateId}/debug`, 'omniscient', true);
    expect(debug.status).toBe(200);
    const stepId = (app.store.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? LIMIT 1').get(runA.id) as { id: string }).id;
    const step = await get(base, `/api/v2/runs/${runA.id}/steps/${stepId}`, 'omniscient', true);
    expect(step.status).toBe(200);
    // §F1: the query parameter is equally inert without a principal.
    const queryDenied = await fetch(`${base}/api/v2/runs/${runA.id}/stream?after=0&limit=10&view=omniscient`);
    expect(queryDenied.status).toBe(200); // public view is served, not elevated
    await server.close();
  });

  it('a request without the header defaults to public (remote-safe)', async () => {
    const { app, runA, server, base } = await setup();
    // No X-MUN-View header: behaves exactly like public.
    const events = await get(base, `/api/v1/runs/${runA.id}/events`);
    expect(events.status).toBe(200);
    expect((events.body as Array<{ visibility?: string }>).every((row) => row.visibility === undefined || row.visibility === 'public' || row.visibility === 'system')).toBe(true);
    const invocations = await get(base, `/api/v1/runs/${runA.id}/invocations`);
    expect(invocations.status).toBe(403);
    // The v2 stream in public view contains no delegate-private moments.
    const stream = await get(base, `/api/v2/runs/${runA.id}/stream?after=0&limit=500`);
    expect(stream.status).toBe(200);
    const moments = (stream.body as { moments: Array<{ visibility: string }> }).moments;
    expect(moments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system')).toBe(true);
    await server.close();
  });

  it('omniscient stream projection contains no private data; private events flow on the event stream (§22.15, §remediation S2)', async () => {
    const { app, runA, server, base } = await setup();
    const omni = await get(base, `/api/v2/runs/${runA.id}/stream?after=0&limit=500`, 'omniscient', true);
    const publicStream = await get(base, `/api/v2/runs/${runA.id}/stream?after=0&limit=500`, 'public');
    const omniMoments = (omni.body as { moments: Array<{ visibility: string }> }).moments;
    const publicMoments = (publicStream.body as { moments: Array<{ visibility: string }> }).moments;
    // §remediation S2: the projection is the OPERATOR proceedings stream.
    // Omniscient activity moments materialize for the operator; delegate-
    // private content never materializes. Public viewers get the same
    // projection filtered at read time to public/system only.
    expect(omniMoments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system' || moment.visibility === 'omniscient')).toBe(true);
    expect(publicMoments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system')).toBe(true);
    // The run executes activities, so the operator slice is strictly larger
    // than the public slice — and the public slice is exactly the public
    // subset of the operator slice (read-time filtering, no second timeline).
    expect(omniMoments.length).toBeGreaterThan(publicMoments.length);
    const omniIds = new Set(omniMoments.map((moment) => (moment as { id?: string }).id ?? ''));
    expect(publicMoments.every((moment) => omniIds.has((moment as { id?: string }).id ?? ''))).toBe(true);
    // Private content still reaches omniscient viewers through the runtime
    // event stream (delegate_private events are stored, not projected).
    const privateEvents = (app.spine.store.list(runA.id, 0, 10000) as Array<{ visibility: string }>).filter((row) => row.visibility === 'delegate_private' || row.visibility === 'omniscient');
    expect(privateEvents.length).toBeGreaterThan(0);
    // ... and the v1 raw event stream (public view) excludes them.
    const events = await get(base, `/api/v1/runs/${runA.id}/events`);
    expect(events.status).toBe(200);
    expect((events.body as Array<{ visibility?: string }>).every((row) => row.visibility === undefined || row.visibility === 'public' || row.visibility === 'system')).toBe(true);
    await server.close();
  });
});
