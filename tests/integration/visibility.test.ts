/**
 * §remediation Phase A: operator-only authorization, the committee public
 * record, and run isolation.
 *
 * There is no public mode and no X-MUN-View request header: every run
 * surface is operator-gated (or delegate-class), and anonymous requests are
 * rejected with 403 before touching the store. The committee public record
 * (public/system moments) is an internal projection used by
 * transcript/export generation — never a user-selectable request mode.
 * §12.4 every entity query is scoped by run_id; §12.5 required tests.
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
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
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

async function get(base: string, path: string, operator = false): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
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
    const auth = { authorization: `Bearer ${OPERATOR_TOKEN}` };
    const crossActivity = await fetch(`${base}/api/v2/runs/${runB.id}/activities/${activityId}`, { headers: auth });
    expect(crossActivity.status).toBe(404);
    const crossTrace = await fetch(`${base}/api/v2/runs/${runB.id}/activities/${activityId}/trace`, { headers: auth });
    expect(crossTrace.status).toBe(404);
    const ownActivity = await fetch(`${base}/api/v2/runs/${runA.id}/activities/${activityId}`, { headers: auth });
    expect(ownActivity.status).toBe(200);
    await server.close();
  });

  it('operator requests see the full record; anonymous callers see only the committee public record', async () => {
    const { app, runA, server, base } = await setup();
    // Internal projection: the committee public record carries only
    // public/system moments.
    const snapshot = app.streamSnapshot(runA.id, { limit: 500 }, 'committee_public_record');
    expect(snapshot.moments.length).toBeGreaterThan(0);
    expect(snapshot.moments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system')).toBe(true);
    // The public event repository rows are exactly the public subset.
    const publicRows = app.store.events(runA.id, 'public');
    expect(publicRows.length).toBeGreaterThan(0);
    expect(publicRows.every((row) => row.visibility === 'public')).toBe(true);
    // The operator reads the full event record; the transcript route serves
    // the public-only projection for every principal.
    const events = await get(base, `/api/v1/runs/${runA.id}/events`, true);
    expect(events.status).toBe(200);
    expect((events.body as unknown[]).length).toBeGreaterThan(0);
    const transcript = await get(base, `/api/v1/runs/${runA.id}/transcript`, true);
    expect(transcript.status).toBe(200);
    expect((transcript.body as Array<{ visibility?: string }>).every((row) => row.visibility === undefined || row.visibility === 'public')).toBe(true);
    // Public-record routes accept anonymous callers (spectator principal)
    // and serve ONLY the committee-public projection.
    const anonymousTranscript = await get(base, `/api/v1/runs/${runA.id}/transcript`);
    expect(anonymousTranscript.status).toBe(200);
    expect((anonymousTranscript.body as Array<{ visibility?: string }>).every((row) => row.visibility === undefined || row.visibility === 'public')).toBe(true);
    const anonymousStream = await get(base, `/api/v2/runs/${runA.id}/stream?limit=500`);
    expect(anonymousStream.status).toBe(200);
    expect((anonymousStream.body as { moments: Array<{ visibility: string }> }).moments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system')).toBe(true);
    // The FULL operator event record and the live edge still reject
    // anonymous callers outright.
    for (const path of [
      `/api/v1/runs/${runA.id}/events`,
      `/api/v2/runs/${runA.id}/live`,
    ]) {
      const denied = await get(base, path);
      expect(denied.status, path).toBe(403);
      expect(['principal_required', 'visibility_forbidden'], path).toContain((denied.body as { error?: { code?: string } }).error?.code);
    }
    await server.close();
  });

  it('operator-audit diagnostics require an operator principal; anonymous is rejected', async () => {
    const { app, runA, server, base } = await setup();
    const delegateId = (app.store.delegates(runA.id)[0] as { id: string }).id;
    const stepId = (app.store.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? LIMIT 1').get(runA.id) as { id: string }).id;
    // Anonymous requests never reach the diagnostics.
    const denied = await get(base, `/api/v1/runs/${runA.id}/invocations`);
    expect(denied.status).toBe(403);
    expect((denied.body as { error?: { code?: string } }).error?.code).toBe('visibility_forbidden');
    // The operator token grants every operator-audit surface.
    for (const path of [
      `/api/v1/runs/${runA.id}/invocations`,
      `/api/v1/runs/${runA.id}/provider-calls`,
      `/api/v1/runs/${runA.id}/tool-calls`,
      `/api/v1/runs/${runA.id}/context`,
      `/api/v1/runs/${runA.id}/traces`,
      `/api/v1/runs/${runA.id}/delegates/${delegateId}/debug`,
      `/api/v2/runs/${runA.id}/steps/${stepId}`,
      `/api/v2/runs/${runA.id}/stream?limit=10`,
    ]) {
      const response = await get(base, path, true);
      expect(response.status, path).toBe(200);
    }
    const invocations = await get(base, `/api/v1/runs/${runA.id}/invocations`, true);
    expect((invocations.body as unknown[]).length).toBeGreaterThan(0);
    await server.close();
  });

  it('unauthenticated requests are rejected everywhere except public_record routes', async () => {
    const { runA, server, base } = await setup();
    // Operator-class run record surfaces: 403 from the operator gate.
    const operatorPaths = [
      `/api/v1/runs/${runA.id}/events`,
      `/api/v1/runs/${runA.id}/invocations`,
      `/api/v1/runs/${runA.id}/state`,
    ];
    for (const path of operatorPaths) {
      const denied = await get(base, path);
      expect(denied.status, path).toBe(403);
      expect((denied.body as { error?: { code?: string } }).error?.code, path).toBe('visibility_forbidden');
    }
    // The live stream and delegate-class substreams reject with
    // principal_required — there is no anonymous fallback.
    for (const path of [
      `/api/v2/runs/${runA.id}/live`,
      `/api/v2/runs/${runA.id}/substreams`,
    ]) {
      const denied = await get(base, path);
      expect(denied.status, path).toBe(403);
      expect((denied.body as { error?: { code?: string } }).error?.code, path).toBe('principal_required');
    }
    // Public-record routes resolve anonymous callers to the spectator
    // principal: they are READABLE (never 403/500) and serve only the
    // committee-public projection.
    for (const path of [
      `/api/v1/runs/${runA.id}/transcript`,
      `/api/v1/runs/${runA.id}/delegates`,
      `/api/v2/runs/${runA.id}/documents`,
      `/api/v2/runs/${runA.id}/motions`,
    ]) {
      const response = await get(base, path);
      expect(response.status, path).not.toBe(403);
      expect(response.status, path).not.toBe(500);
    }
    await server.close();
  });

  it('the stream projection is one timeline; the committee public record is the read-time subset (§22.15, §remediation S2)', async () => {
    const { app, runA, server, base } = await setup();
    const omni = await get(base, `/api/v2/runs/${runA.id}/stream?limit=500`, true);
    expect(omni.status).toBe(200);
    const omniMoments = (omni.body as { moments: Array<{ visibility: string; id?: string }> }).moments;
    const publicSnapshot = app.streamSnapshot(runA.id, { limit: 500 }, 'committee_public_record');
    const publicMoments = publicSnapshot.moments;
    // The operator stream carries public/system/omniscient activity moments;
    // delegate-private content never materializes.
    expect(omniMoments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system' || moment.visibility === 'omniscient')).toBe(true);
    // The committee public record is exactly the public/system subset of the
    // same projection — read-time filtering, no second timeline.
    expect(publicMoments.every((moment) => moment.visibility === 'public' || moment.visibility === 'system')).toBe(true);
    expect(omniMoments.length).toBeGreaterThan(publicMoments.length);
    const omniIds = new Set(omniMoments.map((moment) => moment.id ?? ''));
    expect(publicMoments.every((moment) => omniIds.has(moment.id ?? ''))).toBe(true);
    // Private content is stored on the runtime spine but never projected.
    const privateEvents = app.spine.store.list(runA.id, 0, 10000).filter((row) => row.visibility === 'delegate_private' || row.visibility === 'omniscient');
    expect(privateEvents.length).toBeGreaterThan(0);
    await server.close();
  });
});
