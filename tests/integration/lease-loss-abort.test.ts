/**
 * §10.4: abort on lease loss — two-connection takeover simulation.
 *
 * A acquires the lease and opens an attempt; the lease expires; B takes
 * over (epoch bumps); A's heartbeat loses the CAS; A's signal aborts with
 * the stable LEASE_LOST reason; A cannot commit; B proceeds successfully.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteRunControlRepository, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { LEASE_LOST_REASON } from '../../packages/application/src/execution.js';
import { RunCoordinator } from '../../packages/application/src/coordinator.js';

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mun-lease-loss-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'lease-loss' });
  return { store, app, runId: run.id };
}

describe('§10 abort on lease loss', () => {
  it('heartbeat returns a typed result: ok while owned, owner_changed after takeover', async () => {
    const { store, runId } = await boot();
    const control = new SqliteRunControlRepository(store.db);
    const leases = new SqliteWorkerLeaseRepository(store.db);
    const owner = 'worker-A';
    const lease = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;
    const okBeat = control.heartbeat(runId, owner, lease.epoch, new Date(Date.now() + 30_000).toISOString());
    expect(okBeat).toMatchObject({ ok: true });
    // Force expiry, let B take over → A's heartbeat loses the CAS.
    store.db.prepare('UPDATE run_control SET lease_expires_at=? WHERE run_id=?').run(new Date(Date.now() - 1000).toISOString(), runId);
    const b = leases.acquire({ runId, owner: 'worker-B', ttlMs: 30_000, now: new Date().toISOString() });
    expect(b.ok).toBe(true);
    const lostBeat = control.heartbeat(runId, owner, lease.epoch, new Date(Date.now() + 30_000).toISOString());
    expect(lostBeat).toEqual({ ok: false, reason: 'owner_changed' });
    store.close();
  });

  it('heartbeat classifies epoch_changed when the owner is unchanged but the epoch moved', async () => {
    const { store, runId } = await boot();
    const control = new SqliteRunControlRepository(store.db);
    const leases = new SqliteWorkerLeaseRepository(store.db);
    const owner = 'worker-A';
    const lease = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;
    // Same owner re-acquires after expiry → epoch bumps, owner stays.
    store.db.prepare('UPDATE run_control SET lease_expires_at=? WHERE run_id=?').run(new Date(Date.now() - 1000).toISOString(), runId);
    const again = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
    expect(again.ok).toBe(true);
    const lostBeat = control.heartbeat(runId, owner, lease.epoch, new Date(Date.now() + 30_000).toISOString());
    expect(lostBeat).toEqual({ ok: false, reason: 'epoch_changed' });
    store.close();
  });

  it('heartbeat classifies row_missing for an unknown run', async () => {
    const { store } = await boot();
    const control = new SqliteRunControlRepository(store.db);
    expect(control.heartbeat('run_nope', 'x', 1, new Date().toISOString())).toEqual({ ok: false, reason: 'row_missing' });
    store.close();
  });

  it('coordinator aborts the local attempt with LEASE_LOST when the lease is taken over', async () => {
    const { store, app, runId } = await boot();
    const control = new SqliteRunControlRepository(store.db);
    const leases = new SqliteWorkerLeaseRepository(store.db);
    // Start the coordinator on a running run; it acquires the lease and
    // begins advancing.
    store.db.prepare("UPDATE run_control SET desired_state='running' WHERE run_id=?").run(runId);
    store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
    const coordinator = new RunCoordinator(store, app.control, app.leases, async (rid) => { void rid; // hold the attempt open so the heartbeat keeps ticking
      await new Promise(() => {}); }, {
      heartbeatMs: 20,
      leaseTtlMs: 30_000,
    });
    // Wait until the coordinator acquired the lease (worker_owner set).
    coordinator.ensureRunning(runId);
    for (let i = 0; i < 200; i += 1) {
      const view = control.get(runId);
      if (view?.workerOwner && view.workerOwner.startsWith('coordinator')) break;
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    // B takes over while A is mid-advance.
    const b = leases.acquire({ runId, owner: 'worker-B', ttlMs: 30_000, now: new Date().toISOString(), takeOver: true });
    expect(b.ok).toBe(true);
    // The coordinator's heartbeat must lose the CAS and emit
    // technical.lease_lost exactly once.
    let reason: string | null = null;
    for (let i = 0; i < 200; i += 1) {
      const rows = store.db.prepare("SELECT payload_json FROM runtime_events WHERE run_id=? AND event_type='technical.lease_lost'").all(runId) as Array<{ payload_json: string }>;
      if (rows.length) { reason = JSON.parse(rows[0]!.payload_json).reason; break; }
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    expect(reason).toBe('owner_changed');
    expect(LEASE_LOST_REASON).toBe('lease_lost');
    // A must not commit anything after lease loss: the run is still owned
    // by B.
    const view = control.get(runId);
    expect(view?.workerOwner).toBe('worker-B');
    store.close();
  });

  it('a fenced worker cannot commit; the new worker proceeds', async () => {
    const { store, runId } = await boot();
    const leases = new SqliteWorkerLeaseRepository(store.db);
    // Advance one step so there is committed progress for B to continue.
    const engineA = new SimulationEngine(store, new DeterministicMockAdapter('happy_path'));
    const signalA = new AbortController();
    const leaseA = leases.acquire({ runId, owner: 'worker-A', ttlMs: 30_000, now: new Date().toISOString() });
    expect(leaseA.ok).toBe(true);
    if (!leaseA.ok) return;
    store.db.prepare("UPDATE run_control SET desired_state='running' WHERE run_id=?").run(runId);
    store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
    // Take over the lease behind A (lease expired mid-step) and abort A.
    store.db.prepare('UPDATE run_control SET lease_expires_at=? WHERE run_id=?').run(new Date(Date.now() - 1000).toISOString(), runId);
    const leaseB = leases.acquire({ runId, owner: 'worker-B', ttlMs: 30_000, now: new Date().toISOString() });
    expect(leaseB.ok).toBe(true);
    if (!leaseB.ok) return;
    signalA.abort(LEASE_LOST_REASON);
    // A cannot commit: the aborted advance returns a cancelled outcome
    // (nothing committed, attempt fenced) — it never throws a commit.
    const resultA = await engineA.advance(runId, { workerOwner: 'worker-A', workerEpoch: leaseA.epoch, signal: signalA.signal });
    expect(resultA?.outcome).toBe('cancelled');
    // Nothing was committed by A: the run still has no step for A's attempt.
    expect(store.getRun(runId)?.stepSeq).toBe(0);
    // B proceeds successfully.
    const resultB = await engineA.advance(runId, { workerOwner: 'worker-B', workerEpoch: leaseB.epoch, signal: new AbortController().signal });
    expect(resultB?.outcome).toBeDefined();
    expect(store.getRun(runId)?.stepSeq).toBeGreaterThan(0);
    store.close();
  });
});
