/**
 * Trust-boundary fix: delegate-class GSL / roll-call routes must derive
 * delegate identity from the principal's grants (X-MUN-Delegate header,
 * operator impersonation) — never from a request body field. Before the
 * fix, `/gsl/request` and `/roll-call/responses` fell back to
 * `body.delegate_id`, so any authenticated delegate principal could act as
 * any roster delegate (cross-delegate forgery), contradicting the
 * delegate-access contract: wrong-delegate requests must 403.
 *
 * Uses the live Fastify server (buildServer) so the central securityClass
 * preHandler, principal resolution, and grant store are exercised exactly
 * as in production.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { FastifyInstance } from 'fastify';
import { appError } from '../../packages/application/src/errors.js';

const OPERATOR_TOKEN = 'trust-boundary-operator-token';
const PRINCIPAL_TOKENS = JSON.stringify({ 'principal-a': 'secret-a', 'principal-b': 'secret-b' });
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;
process.env.MUN_PRINCIPAL_TOKENS = PRINCIPAL_TOKENS;

const SCENARIOS = resolve(process.cwd(), 'tests/fixtures/scenarios');

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mun-trust-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'paros-2024', seed: 'trust-boundary', mode: 'mock' });
  const roster = store.delegates(run.id);
  expect(roster.length).toBeGreaterThanOrEqual(2);
  // principal-a: a human controller assignment on the FIRST roster delegate
  // (submit_action grant). principal-b: no grants.
  app.participation.assignDelegateController(run.id, roster[0]!.id, 'human', 'principal-a');
  // Conference fixture (same as tests/integration/roll-call-gsl-e2e.test.ts):
  // paused at conference_reset with an open scheduled session, then one
  // engine step opens the roll call so delegate-class routes have state.
  store.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
  const branch = store.timelines.activeBranch(run.id);
  if (!branch) throw new Error('no active branch');
  store.timelines.openScheduledSession({ runId: run.id, branchId: branch.id, definitionId: 'def_trust', ordinal: 1, title: 'Trust Session', blockLimit: 12 });
  await app.advanceOneStep(run.id);
  const server = buildServer(app);
  return { store, app, server: server as FastifyInstance, runId: run.id, roster };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('delegate identity is grant-derived, not body-supplied', () => {
  it('operator may act for any roster delegate via X-MUN-Delegate (impersonation unchanged)', async () => {
    const { server, runId, roster } = await boot();
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/gsl/request`,
      headers: { ...auth(OPERATOR_TOKEN), 'x-mun-delegate': roster[1]!.id },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    await server.close();
  });

  it('operator body-delegate fallback is gone: no header and a body id is a 400', async () => {
    const { server, runId, roster } = await boot();
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/gsl/request`,
      headers: auth(OPERATOR_TOKEN),
      payload: { delegate_id: roster[0]!.id },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_request' } });
    await server.close();
  });

  it('gsl/request: granted principal acts as own delegate; ungranted header is 403; body id field no longer exists (400)', async () => {
    const { server, runId, roster } = await boot();
    const own = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/gsl/request`,
      headers: { ...auth('secret-a'), 'x-mun-delegate': roster[0]!.id },
      payload: {},
    });
    expect(own.statusCode).toBe(200);
    // principal-b is authenticated but holds no delegate-control grant:
    // a header naming any delegate must 403 (grant check, not schema).
    const ungranted = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/gsl/request`,
      headers: auth('secret-b'),
      payload: {},
    });
    expect(ungranted.statusCode).toBe(403);
    expect(ungranted.json()).toMatchObject({ error: { code: 'delegate_control_forbidden' } });
    // The legacy body-delegate forgery vector is gone from the contract:
    // the field is schema-rejected before any handler runs.
    const forged = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/gsl/request`,
      headers: auth('secret-a'),
      payload: { delegate_id: roster[1]!.id },
    });
    expect(forged.statusCode).toBe(400);
    await server.close();
  });

  it('roll-call/responses: granted principal via header succeeds; body id field no longer exists (400)', async () => {
    const { server, runId, roster } = await boot();
    const forged = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/roll-call/responses`,
      headers: auth('secret-a'),
      payload: { attendance_type_id: 'present', delegate_id: roster[1]!.id },
    });
    expect(forged.statusCode).toBe(400);
    const own = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/roll-call/responses`,
      headers: { ...auth('secret-a'), 'x-mun-delegate': roster[0]!.id },
      payload: { attendance_type_id: 'present' },
    });
    expect(own.statusCode).toBe(200);
    await server.close();
  });

  it('unauthenticated caller is rejected (no anonymous fallback)', async () => {
    const { server, runId, roster } = await boot();
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/roll-call/responses`,
      payload: { attendance_type_id: 'present' },
    });
    expect(res.statusCode).toBe(403);
    await server.close();
  });
});
