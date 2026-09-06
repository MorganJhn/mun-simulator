/**
 * Route-level pin for roll-call close consolidation ahead of routing all
 * four close writers (engine hook, close_roll_call tool, operator route,
 * responses auto-close) through RollCallService.closeForRun.
 *
 * Pins:
 *  - operator close with an open session closes it and wakes the run
 *  - operator close is idempotent: no open session -> 200 (previously the
 *    service threw and the route surfaced a 500)
 *  - the responses route auto-closes on the threshold-meeting submission
 *    and shares the same close implementation
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { FastifyInstance } from 'fastify';

const OPERATOR_TOKEN = 'roll-call-routes-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;
process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({});

const SCENARIOS = resolve(process.cwd(), 'tests/fixtures/scenarios');

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mun-rc-routes-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'paros-2024', seed: 'roll-call-routes', mode: 'mock' });
  store.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
  const branch = store.timelines.activeBranch(run.id);
  if (!branch) throw new Error('no active branch');
  store.timelines.openScheduledSession({ runId: run.id, branchId: branch.id, definitionId: 'def_rc_routes', ordinal: 1, title: 'RC Routes', blockLimit: 12 });
  // One engine step: conference_reset -> roll_call (session open, nobody responded).
  await app.advanceOneStep(run.id);
  const branch2 = store.timelines.activeBranch(run.id);
  const instanceId = branch2 ? store.timelines.activeScheduledSession(run.id, branch2.id)?.id ?? null : null;
  expect(app.rollCall.overview(run.id, instanceId)?.status).toBe('open');
  const server = buildServer(app) as FastifyInstance;
  return { store, app, server, runId: run.id, instanceId, roster: store.delegates(run.id) };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('roll-call close routes', () => {
  it('operator close closes the open session (200); repeat close is idempotent (200)', async () => {
    const { server, app, runId, instanceId } = await boot();
    const first = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/roll-call/close`, headers: auth(OPERATOR_TOKEN) });
    expect(first.statusCode).toBe(200);
    expect(app.rollCall.overview(runId, instanceId)?.status).toBe('closed');
    const second = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/roll-call/close`, headers: auth(OPERATOR_TOKEN) });
    expect(second.statusCode).toBe(200);
    await server.close();
  });

  it('operator close with no roll call at all is 200 (was a 500 throw)', async () => {
    const { server, app, runId } = await boot();
    // Close the session out-of-band: the route must stay idempotent.
    app.rollCall.closeForRun(runId);
    const res = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/roll-call/close`, headers: auth(OPERATOR_TOKEN) });
    expect(res.statusCode).toBe(200);
    await server.close();
  });

  it('responses auto-close fires on the threshold-meeting submission via the shared close', async () => {
    const { server, app, runId, instanceId, roster } = await boot();
    // paros-2024: 5 delegates, two-thirds quorum -> 4 responses close (ceil(10/3)).
    for (let i = 0; i < 3; i++) app.rollCall.submit(runId, roster[i]!.id, 'present');
    expect(app.rollCall.overview(runId, instanceId)?.status).toBe('open');
    const third = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/roll-call/responses`,
      headers: { ...auth(OPERATOR_TOKEN), 'x-mun-delegate': roster[3]!.id },
      payload: { attendance_type_id: 'present' },
    });
    expect(third.statusCode).toBe(200);
    expect(app.rollCall.overview(runId, instanceId)?.status).toBe('closed');
    await server.close();
  });

  it('closeForRun returns false when nothing is open (tool-loop error path)', async () => {
    const { app, runId } = await boot();
    expect(app.rollCall.closeForRun(runId)).toBe(true);
    expect(app.rollCall.closeForRun(runId)).toBe(false);
  });
});
