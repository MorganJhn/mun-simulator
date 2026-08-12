/**
 * Remediation addendum §3.3: v2 ControlRequest execution-mode rules.
 *
 * - start_auto without executionMode -> continuous
 * - start_auto + continuous -> continuous
 * - start_auto + boundary -> boundary
 * - any other action with executionMode -> invalid_request (400)
 * - same Idempotency-Key with a different execution mode -> 409
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'control-plane-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-control-mode-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'control-mode' });
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  return { store, app, run, server, base };
}

describe('v2 control execution-mode rules', () => {
  it('start_auto defaults to continuous and accepts explicit modes', async () => {
    const { store, app, run, server, base } = await setup();
    try {
      const post = (targetRunId: string, body: Record<string, unknown>, key: string) =>
        fetch(`${base}/api/v2/runs/${targetRunId}/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify(body) });
      // start_auto without mode -> continuous, executed asynchronously.
      const auto = await post(run.id, { action: 'start_auto' }, 'mode-key-1');
      expect(auto.status).toBe(202);
      expect(await auto.json()).toEqual({ action: 'start_auto', status: 'accepted', executionMode: 'continuous' });
      expect(app.controlView(run.id).executionMode).toBe('continuous');
      await app.coordinator.waitForIdle(run.id);
      expect(app.getRun(run.id).status).toBe('completed');
      // A completed run rejects everything, so boundary must be tested on a
      // fresh run with an explicit mode.
      const second = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'control-mode-2' });
      const boundary = await post(second.id, { action: 'start_auto', executionMode: 'boundary' }, 'mode-key-2');
      expect(boundary.status).toBe(202);
      expect(app.controlView(second.id).executionMode).toBe('boundary');
      await app.coordinator.waitForIdle(second.id);
    } finally {
      await server.close();
      store.close();
    }
  });

  it('rejects executionMode on non-start_auto actions', async () => {
    const { store, app, run, server, base } = await setup();
    try {
      const post = (targetRunId: string, body: Record<string, unknown>, key: string) =>
        fetch(`${base}/api/v2/runs/${targetRunId}/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify(body) });
      for (const action of ['play_next', 'pause_after_step', 'stop_now', 'recover']) {
        const response = await post(run.id, { action, executionMode: 'continuous' }, `mode-bad-${action}`);
        expect(response.status).toBe(400);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe('invalid_request');
      }
      // Nothing was applied.
      expect(app.controlView(run.id)).toMatchObject({ desiredState: 'paused', executionMode: 'manual' });
    } finally {
      await server.close();
      store.close();
    }
  });

  it('same key with a different execution mode conflicts', async () => {
    const { store, server, base, run } = await setup();
    try {
      const post = (targetRunId: string, body: Record<string, unknown>, key: string) =>
        fetch(`${base}/api/v2/runs/${targetRunId}/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify(body) });
      const first = await post(run.id, { action: 'start_auto', executionMode: 'continuous' }, 'mode-conflict-key');
      expect(first.status, await first.text()).toBe(202);
      const second = await post(run.id, { action: 'start_auto', executionMode: 'boundary' }, 'mode-conflict-key');
      expect(second.status).toBe(409);
      const body = (await second.json()) as { error: { code: string } };
      expect(body.error.code).toBe('idempotency_conflict');
    } finally {
      await server.close();
      store.close();
    }
  });
});
