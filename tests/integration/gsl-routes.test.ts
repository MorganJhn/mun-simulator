/**
 * Route-level pin for the GSL queue lifecycle (approve/remove/cancel/
 * speech/close) ahead of consolidating the duplicated route + tool-loop
 * implementations into GslService. Pins observable HTTP behavior: shapes,
 * auto-position, status transitions. Identity/authorization rules are
 * covered by tests/integration/delegate-identity-trust-boundary.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { FastifyInstance } from 'fastify';

const OPERATOR_TOKEN = 'gsl-routes-operator-token';
const PRINCIPAL_TOKENS = JSON.stringify({ 'principal-a': 'secret-a' });
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;
process.env.MUN_PRINCIPAL_TOKENS = PRINCIPAL_TOKENS;

const SCENARIOS = resolve(process.cwd(), 'tests/fixtures/scenarios');

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mun-gsl-routes-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'paros-2024', seed: 'gsl-routes', mode: 'mock' });
  const roster = store.delegates(run.id);
  expect(roster.length).toBeGreaterThanOrEqual(3);
  app.participation.assignDelegateController(run.id, roster[0]!.id, 'human', 'principal-a');
  // Same conference fixture as roll-call-gsl-e2e: paused at conference_reset
  // with an open scheduled session, one step opens the roll call.
  store.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
  const branch = store.timelines.activeBranch(run.id);
  if (!branch) throw new Error('no active branch');
  const instance = store.timelines.openScheduledSession({ runId: run.id, branchId: branch.id, definitionId: 'def_gsl_routes', ordinal: 1, title: 'GSL Routes Session', blockLimit: 12 });
  await app.advanceOneStep(run.id);
  const server = buildServer(app) as FastifyInstance;
  return { store, app, server, runId: run.id, roster, instanceId: instance.id };
}

describe('GSL routes: queue lifecycle pin', () => {
  it('request -> approve(auto-position) -> speech(spoken) -> remove -> close', async () => {
    const { app, server, runId, roster, instanceId } = await boot();
    const [d0, d1, d2] = roster;

    // Granted delegate requests the floor (creates the queue).
    const req0 = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/request`, headers: { ...auth('secret-a'), 'x-mun-delegate': d0!.id }, payload: {} });
    expect(req0.statusCode).toBe(200);
    expect(req0.json()).toHaveProperty('id');
    const req1 = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/request`, headers: { ...auth(OPERATOR_TOKEN), 'x-mun-delegate': d1!.id }, payload: {} });
    expect(req1.statusCode).toBe(200);
    let gsl = app.gsl.overview(runId, instanceId)!;
    expect(gsl.entries).toHaveLength(2);

    // Operator approves: auto-position 1 then 2 (body carries the id).
    const ap0 = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/approve`, headers: auth(OPERATOR_TOKEN), payload: { delegate_id: d0!.id } });
    expect(ap0.statusCode).toBe(200);
    expect(ap0.json()).toMatchObject({ ok: true, position: 1 });
    const ap1 = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/approve`, headers: auth(OPERATOR_TOKEN), payload: { delegate_id: d1!.id } });
    expect(ap1.statusCode).toBe(200);
    expect(ap1.json()).toMatchObject({ ok: true, position: 2 });

    // Delegate delivers the approved speech: entry becomes spoken.
    const sp = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/speech`, headers: { ...auth('secret-a'), 'x-mun-delegate': d0!.id }, payload: { text: 'The delegate of France yields.' } });
    expect(sp.statusCode).toBe(200);
    expect(sp.json()).toMatchObject({ ok: true, text: 'The delegate of France yields.' });
    gsl = app.gsl.overview(runId, instanceId)!;
    expect(gsl.entries.find((e) => e.delegateId === d0!.id)?.status).toBe('spoken');

    // Operator removes the other approved entry.
    const rm = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/remove`, headers: auth(OPERATOR_TOKEN), payload: { delegate_id: d1!.id } });
    expect(rm.statusCode).toBe(200);
    expect(rm.json()).toMatchObject({ ok: true });
    gsl = app.gsl.overview(runId, instanceId)!;
    expect(gsl.entries.find((e) => e.delegateId === d1!.id)?.status).toBe('removed');

    // Third delegate requests then cancels their own pending request.
    const rq2 = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/request`, headers: { ...auth(OPERATOR_TOKEN), 'x-mun-delegate': d2!.id }, payload: {} });
    expect(rq2.statusCode).toBe(200);
    const cx = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/cancel`, headers: { ...auth(OPERATOR_TOKEN), 'x-mun-delegate': d2!.id }, payload: {} });
    expect(cx.statusCode).toBe(200);
    gsl = app.gsl.overview(runId, instanceId)!;
    expect(gsl.entries.find((e) => e.delegateId === d2!.id)?.status).toBe('removed');

    // Operator closes the queue.
    const cl = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/gsl/close`, headers: auth(OPERATOR_TOKEN), payload: {} });
    expect(cl.statusCode).toBe(200);
    expect(cl.json()).toMatchObject({ ok: true });
    expect(app.gsl.overview(runId, instanceId)!.status).toBe('closed');

    await server.close();
  });
});
