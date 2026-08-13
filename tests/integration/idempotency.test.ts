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
import { CreateRunIdempotency, HarnessApplication } from '../../packages/application/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'idempotency-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

/** §11 Workstream H: seed a stale/foreign reservation through the generic API. */
function seedReservation(store: HarnessDatabase, commandId: string, requestHash: string, holderToken: string, nowIso: string, ttlMs: number): void {
  store.commandReservations.reserve({ commandId, runId: null, commandType: 'create_run', requestHash, holderToken, nowIso, ttlMs });
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-idem-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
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

  it('a failed bootstrap records the structured failure and duplicates replay it', async () => {
    const { store, app } = await setup();
    const input = { scenarioId: 'does-not-exist' };
    await expect(app.createRunIdempotent('create-fail', input)).rejects.toThrow();
    const row = store.db.prepare('SELECT status, failure_json FROM command_reservations WHERE command_id=?').get('create-fail') as { status: string; failure_json: string };
    expect(row.status).toBe('failed');
    expect(JSON.parse(row.failure_json)).toMatchObject({ message: expect.stringContaining('does-not-exist') });
    // A same-key duplicate replays the structured failure; it never hangs
    // and never re-attempts a doomed create.
    await expect(app.createRunIdempotent('create-fail', input)).rejects.toMatchObject({ code: 'create_failed' });
    // A same-key different-body request is a conflict, not a silent retry.
    await expect(app.createRunIdempotent('create-fail', { scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'idem-retry' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
    // No run was created by any of the attempts.
    expect(store.listRuns().length).toBe(1); // the setup run only
  });

  it('two application instances racing one create key produce exactly one run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-xp-'));
    const dbPath = join(root, 'db.sqlite');
    const storeA = new HarnessDatabase(dbPath);
    const appA = new HarnessApplication(storeA, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-a'), undefined, { pollIntervalMs: 0 });
    const storeB = new HarnessDatabase(dbPath);
    const appB = new HarnessApplication(storeB, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-b'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'smoke-paros', mockProfile: 'happy_path' as const, seed: 'idem-xproc' };
      // A reserves first (its reservation runs synchronously at call time);
      // B has no local waiter and must replay the durable reservation.
      const aPromise = appA.createRunIdempotent('xproc-key', input);
      const bPromise = appB.createRunIdempotent('xproc-key', input);
      const [a, b] = await Promise.all([aPromise, bPromise]);
      expect(a.id).toBe(b.id);
      expect(storeA.listRuns().length).toBe(1);
      expect(storeB.listRuns().length).toBe(1);
      const reservation = storeA.db.prepare("SELECT status FROM command_reservations WHERE command_id='xproc-key'").get() as { status: string };
      expect(reservation.status).toBe('completed');
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('rejects a same-key different-body create across processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-xp-'));
    const dbPath = join(root, 'db.sqlite');
    const storeA = new HarnessDatabase(dbPath);
    const appA = new HarnessApplication(storeA, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-a'), undefined, { pollIntervalMs: 0 });
    const storeB = new HarnessDatabase(dbPath);
    const appB = new HarnessApplication(storeB, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-b'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'smoke-paros', seed: 'idem-body-a' };
      const run = await appA.createRunIdempotent('xproc-body', input);
      await expect(appB.createRunIdempotent('xproc-body', { scenarioId: 'smoke-paros', seed: 'idem-body-b' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
      expect(storeA.listRuns().length).toBe(1);
      expect(appB.getRun(run.id).id).toBe(run.id);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('replays a failed create as a structured failure across processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-xp-'));
    const dbPath = join(root, 'db.sqlite');
    const storeA = new HarnessDatabase(dbPath);
    const appA = new HarnessApplication(storeA, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-a'), undefined, { pollIntervalMs: 0 });
    const storeB = new HarnessDatabase(dbPath);
    const appB = new HarnessApplication(storeB, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-b'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'does-not-exist' };
      await expect(appA.createRunIdempotent('xproc-fail', input)).rejects.toThrow();
      await expect(appB.createRunIdempotent('xproc-fail', input)).rejects.toMatchObject({ code: 'create_failed' });
      expect(storeB.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).toHaveProperty('n', 0);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('recovers safely when the foreign reservation lease has expired', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-xp-'));
    const dbPath = join(root, 'db.sqlite');
    const storeA = new HarnessDatabase(dbPath);
    const appA = new HarnessApplication(storeA, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-a'), undefined, { pollIntervalMs: 0 });
    const storeB = new HarnessDatabase(dbPath);
    const appB = new HarnessApplication(storeB, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-b'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'smoke-paros', mockProfile: 'happy_path' as const, seed: 'idem-expired' };
      // A stale holder left a reservation whose lease has already lapsed.
      seedReservation(storeA, 'xproc-expired', sha256Canonical(input), 'stale-holder', new Date(Date.now() - 2_000).toISOString(), 1_000);
      storeA.db.prepare('UPDATE command_reservations SET lease_expires_at=? WHERE command_id=?').run(new Date(Date.now() - 1_000).toISOString(), 'xproc-expired');
      const run = await appB.createRunIdempotent('xproc-expired', input);
      expect(run.config.seed).toBe('idem-expired');
      expect(storeA.listRuns().length).toBe(1);
      // The original caller replays the recovered run.
      const replay = await appA.createRunIdempotent('xproc-expired', input);
      expect(replay.id).toBe(run.id);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('a foreign reservation that never settles terminates with a bounded conflict', async () => {    const root = mkdtempSync(join(tmpdir(), 'mun-idem-xp-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const idem = new CreateRunIdempotency(
      store,
      async () => { throw new Error('bootstrap must not run for a foreign reservation'); },
      { pollBaseIntervalMs: 5, pollMaxIntervalMs: 5, pollDeadlineMs: 100 },
    );
    try {
      seedReservation(store, 'held-key', sha256Canonical({ scenarioId: 'smoke-paros' }), 'foreign-holder', new Date(Date.now() + 60_000).toISOString(), 60_000);
      const started = Date.now();
      await expect(idem.create('held-key', { scenarioId: 'smoke-paros' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(90); // actually waited on the deadline
      expect(elapsed).toBeLessThan(5_000); // bounded — never hangs
    } finally {
      store.close();
    }
  });

  it('F0: two contenders observing one expired lease — exactly one takeover and one run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-f0a-'));
    const dbPath = join(root, 'db.sqlite');
    const storeA = new HarnessDatabase(dbPath);
    const appA = new HarnessApplication(storeA, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-a'), undefined, { pollIntervalMs: 0 });
    const storeB = new HarnessDatabase(dbPath);
    const appB = new HarnessApplication(storeB, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports-b'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'smoke-paros', mockProfile: 'happy_path' as const, seed: 'idem-f0a' };
      // A dead holder left an EXPIRED reservation with generation 0.
      seedReservation(storeA, 'f0a-key', sha256Canonical(input), 'dead-holder', new Date(Date.now() - 2_000).toISOString(), 1_000);
      storeA.db.prepare('UPDATE command_reservations SET lease_expires_at=? WHERE command_id=?').run(new Date(Date.now() - 1_000).toISOString(), 'f0a-key');
      // Both processes observe the SAME expired record, then race the takeover.
      const [a, b] = await Promise.all([appA.createRunIdempotent('f0a-key', input), appB.createRunIdempotent('f0a-key', input)]);
      expect(a.id).toBe(b.id);
      expect(storeA.listRuns().length).toBe(1);
      // Exactly ONE takeover: the generation bumps exactly once (0 -> 1).
      const row = storeA.db.prepare("SELECT lease_generation,status,holder_token FROM command_reservations WHERE command_id='f0a-key'").get() as { lease_generation: number; status: string; holder_token: string | null };
      expect(row.lease_generation).toBe(1);
      expect(row.status).toBe('completed');
      expect(row.holder_token).not.toBe('dead-holder');
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('F0: a fenced holder cannot commit a second run while a new holder bootstraps', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-f0b-'));
    const dbPath = join(root, 'db.sqlite');
    const store = new HarnessDatabase(dbPath);
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'smoke-paros', mockProfile: 'happy_path' as const, seed: 'idem-f0b' };
      const requestHash = sha256Canonical(input);
      // The stale holder still believes it owns generation 0 (lease expired).
      seedReservation(store, 'f0b-key', requestHash, 'stale-holder', new Date(Date.now() - 2_000).toISOString(), 1_000);
      // A new holder (app) takes over with generation 1 and bootstraps.
      const run = await app.createRunIdempotent('f0b-key', input);
      expect(store.listRuns().length).toBe(1);
      // The stale holder's completion attempt with its OLD lease fails and
      // the new holder's completed result survives.
      const stale = { commandId: 'f0b-key', requestHash, holderToken: 'stale-holder', generation: 0, leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() };
      expect(store.commandReservations.complete(stale, { id: 'ghost-run' })).toBe(false);
      const row = store.db.prepare("SELECT status,result_json FROM command_reservations WHERE command_id='f0b-key'").get() as { status: string; result_json: string };
      expect(row.status).toBe('completed');
      expect((JSON.parse(row.result_json) as { id: string }).id).toBe(run.id);
      expect(store.listRuns().length).toBe(1);
      // Same-key different-body still conflicts AFTER the takeover (hash preserved).
      await expect(app.createRunIdempotent('f0b-key', { ...input, seed: 'idem-f0b-other' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
    } finally {
      store.close();
    }
  });

  it('F0: a healthy long bootstrap renews its lease and is never taken over', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-idem-f0e-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    try {
      const input = { scenarioId: 'smoke-paros', mockProfile: 'happy_path' as const, seed: 'idem-f0e' };
      // Bootstrap deliberately takes ~6x the lease TTL; the renewal loop
      // (every TTL/3) must keep ownership the whole time.
      const idem = new CreateRunIdempotency(
        store,
        async (bootstrapInput, lease) => {
          const { promise: tick, resolve: resolveTick } = Promise.withResolvers<void>();
          setTimeout(resolveTick, 240);
          await tick;
          return app.createRun(bootstrapInput as Parameters<typeof app.createRun>[0], lease.commandId, lease);
        },
        { leaseTtlMs: 40, pollBaseIntervalMs: 5, pollMaxIntervalMs: 5, pollDeadlineMs: 2_000 },
      );
      const run = await idem.create('f0e-key', input);
      expect(run.config.seed).toBe('idem-f0e');
      expect(store.listRuns().length).toBe(1);
      const row = store.db.prepare("SELECT status,lease_generation FROM command_reservations WHERE command_id='f0e-key'").get() as { status: string; lease_generation: number };
      expect(row.status).toBe('completed');
      expect(row.lease_generation).toBe(0); // never taken over
    } finally {
      store.close();
    }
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
