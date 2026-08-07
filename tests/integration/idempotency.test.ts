/**
 * Addendum §14: command idempotency and transactional intent.
 *
 * §14.1 repeated control commands replay only when command id, run, action,
 * execution mode, and canonical request hash all match (else 409);
 * §14.2 command record + control mutation + runtime event commit in one
 * transaction; §14.3 commands storing intent are terminal immediately;
 * §14.4 probes are idempotent via the config-hash capability cache;
 * §14.5 create-run keys are reserved transactionally before any run record;
 * §14.6 required tests.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'idempotency-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-idem-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'idem' });
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
  return { store, app, run, server, base };
}

async function post(base: string, path: string, body: unknown, key: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-mun-view': 'omniscient', authorization: `Bearer ${OPERATOR_TOKEN}` },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try { parsed = text ? (JSON.parse(text) as unknown) : null; } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

describe('command idempotency and transactional intent (§14)', () => {
  it('replays a repeated control request with the same key and identical response', async () => {
    const { app, run, server, base } = await setup();
    const body = { action: 'play_next' };
    const first = await post(base, `/api/v2/runs/${run.id}/control`, body, 'ctl-replay');
    expect(first.status).toBe(202);
    const second = await post(base, `/api/v2/runs/${run.id}/control`, body, 'ctl-replay');
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    // Only ONE control event was persisted for the replayed command.
    const events = app.store.db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND event_type='control.play_next_requested'").get(run.id) as { n: number };
    expect(events.n).toBe(1);
    await server.close();
  });

  it('rejects the same key on a different run with 409', async () => {
    const { app, run, server, base } = await setup();
    const runB = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'idem-b' });
    const first = await post(base, `/api/v2/runs/${run.id}/control`, { action: 'play_next' }, 'ctl-cross-run');
    expect(first.status).toBe(202);
    const second = await post(base, `/api/v2/runs/${runB.id}/control`, { action: 'play_next' }, 'ctl-cross-run');
    expect(second.status).toBe(409);
    expect((second.body as { error?: { code?: string } }).error?.code).toBe('idempotency_conflict');
    await server.close();
  });

  it('rejects the same key with a different execution mode with 409', async () => {
    const { run, server, base } = await setup();
    const first = await post(base, `/api/v2/runs/${run.id}/control`, { action: 'start_auto', executionMode: 'continuous' }, 'ctl-mode');
    expect(first.status).toBe(202);
    const second = await post(base, `/api/v2/runs/${run.id}/control`, { action: 'start_auto', executionMode: 'boundary' }, 'ctl-mode');
    expect(second.status).toBe(409);
    expect((second.body as { error?: { code?: string } }).error?.code).toBe('idempotency_conflict');
    await server.close();
  });

  it('a crashed acceptance leaves nothing behind — the acceptance is atomic', async () => {
    const { app, run, server, base } = await setup();
    // executionMode on play_next makes control.apply throw INSIDE the
    // acceptance transaction; the whole acceptance must roll back.
    const bad = await post(base, `/api/v2/runs/${run.id}/control`, { action: 'play_next', executionMode: 'continuous' }, 'ctl-crash');
    expect(bad.status).toBe(400);
    expect(app.store.getCommandRecord('ctl-crash')).toBeUndefined();
    const control = app.store.db.prepare('SELECT desired_state,execution_mode FROM run_control WHERE run_id=?').get(run.id) as { desired_state: string; execution_mode: string };
    expect(control.desired_state).toBe('paused');
    expect(control.execution_mode).toBe('manual');
    // A healthy acceptance leaves the command terminal immediately (no running).
    app.acceptControl('ctl-healthy', run.id, 'play_next');
    const record = app.store.getCommandRecord('ctl-healthy')!;
    expect(record.status).toBe('completed');
    const controlAfter = app.store.db.prepare('SELECT desired_state FROM run_control WHERE run_id=?').get(run.id) as { desired_state: string };
    expect(controlAfter.desired_state).toBe('running');
    const events = app.store.db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND event_type='control.play_next_requested'").get(run.id) as { n: number };
    expect(events.n).toBe(1);
    await server.close();
  });

  it('concurrent create requests with one key create exactly one run', async () => {
    const { store, app } = await setup();
    const input = { scenarioId: 'smoke-paros', mockProfile: 'happy_path' as const, seed: 'idem-race' };
    const [a, b] = await Promise.all([app.createRunIdempotent('create-race', input), app.createRunIdempotent('create-race', input)]);
    expect(a.id).toBe(b.id);
    expect(store.listRuns().length).toBe(2); // the setup run + exactly one raced run
  });

  it('a failed bootstrap releases the reservation so the key can retry', async () => {
    const { store, app } = await setup();
    const input = { scenarioId: 'does-not-exist' };
    await expect(app.createRunIdempotent('create-fail', input)).rejects.toThrow();
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM create_run_requests WHERE id=?').get('create-fail') as { n: number }).toHaveProperty('n', 0);
    // The same key succeeds with a valid request afterwards.
    const run = await app.createRunIdempotent('create-fail', { scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'idem-retry' });
    expect(run.config.scenarioId).toBe('smoke-paros');
  });

  it('repeated provider probes are idempotent via the config-hash cache', async () => {
    const { app, server, base } = await setup();
    const body = { mode: 'mock', mockProfile: 'happy_path' };
    const first = await post(base, '/api/v1/provider-probe', body, 'probe-1');
    expect(first.status).toBe(200);
    const second = await post(base, '/api/v1/provider-probe', body, 'probe-2');
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    // One cached capability row per config hash — the second probe replayed it.
    const rows = app.store.db.prepare('SELECT config_hash FROM provider_capability_probes').all() as Array<{ config_hash: string }>;
    expect(rows).toHaveLength(1);
    await server.close();
  });
});
