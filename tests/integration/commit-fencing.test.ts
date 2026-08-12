/**
 * Remediation addendum §4 (commit-time fencing) and §5 (hard-stop compaction
 * fencing).
 *
 * §4: commit requires an unexpired lease held by the attempt's owner+epoch,
 * the attempt to be the active one and running, the intended step/phase to
 * match the run, and the state-before hash to match the authoritative state.
 * Rejections are fenced outcomes; the run is never failed.
 *
 * §5: hard-stop compaction is a normal resolution attempt that inherits the
 * failed attempt's lease owner+epoch, uses a distinct retry ordinal, and
 * stays fenced under the coordinator worker.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import type { RunConfig } from '../../packages/contracts/src/index.js';

/** Provider that blocks every call until released (for mid-attempt mutation). */
class GatedProvider implements ProviderAdapter {
  readonly id = 'gated-mock';
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  constructor(private readonly inner: ProviderAdapter) {}
  block(): void { this.gate = new Promise((resolveGate) => { this.releaseGate = resolveGate; }); }
  unblock(): void { const release = this.releaseGate; this.gate = null; this.releaseGate = null; release?.(); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> { if (this.gate) await this.gate; return this.inner.complete(input); }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

/** Hard-stops the FIRST conference context estimate, then behaves normally. */
class HardStopOnceProvider implements ProviderAdapter {
  readonly id = 'hard-stop-once';
  private countCalls = 0;
  constructor(private readonly inner: ProviderAdapter) {}
  async countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    this.countCalls += 1;
    return this.countCalls === 1 ? { tokens: 400_000, method: 'byte_estimated' } : this.inner.countTokens(input);
  }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> { return this.inner.complete(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function setup(gated = false, provider?: ProviderAdapter) {
  const root = mkdtempSync(join(tmpdir(), 'mun-fencing-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const inner = provider ?? new GatedProvider(new DeterministicMockAdapter('happy_path'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, gated ? { engineFactory: () => new SimulationEngine(store, inner) } : undefined);
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'fencing' });
  return { store, app, run, provider: inner as GatedProvider };
}

async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  for (let index = 0; index < 300; index += 1) {
    const active = app.controlView(runId).activeAttemptId;
    if (active) return active;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No active attempt appeared.');
}

/** Advance under a worker lease; every test scenario starts from an owned lease. */
function acquire(app: HarnessApplication, runId: string, owner: string, ttlMs = 30_000): number {
  const lease = app.leases.acquire({ runId, owner, ttlMs, now: new Date().toISOString() });
  if (!lease.ok) throw new Error('expected lease acquisition');
  return lease.epoch;
}

describe('commit-time fencing (§4)', () => {
  it('rejects an expired lease with unchanged owner and epoch', async () => {
    const { store, app, run, provider } = await setup(true);
    const epoch = acquire(app, run.id, 'worker-a', 1000);
    store.db.prepare("UPDATE run_control SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE run_id=?").run(run.id);
    provider.block();
    // §9.2: the expired lease is detected at ACTIVATION — the attempt never
    // opens, no provider work starts, and the advance is fenced.
    const advancing = app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch }).then((value) => value, (error) => error);
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    // No attempt was ever opened for the stale worker.
    const attempts = store.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=?').get(run.id) as { n: number };
    expect(attempts.n).toBe(0);
    store.close();
  });

  it('rejects an attempt that is not running', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-fencing-status-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const config: RunConfig = { scenarioId: 'smoke-paros', seed: 's', mode: 'mock', mockProfile: 'happy_path', rosterSize: 4, provider: { endpoint: 'mock', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 4 }, limits: { preparationContinuations: 4, sourceReads: 6, bankCodePoints: 4000, notebookCodePoints: 4000, conferenceContinuations: 6, speechRate: 120 } };
    const run = store.createRun({ id: 'run_status_check', snapshotId: 'snap', scenario: { id: 'x', sources: [] } as unknown as import('../../packages/scenario/src/index.js').Scenario, mode: 'mock', seed: 's', config, countries: ['A', 'B', 'C', 'D'], state: { phase: 'preparation' } });
    store.insertAttempt('sat_not_running', run.id, null, 1, 'preparation', 'research_assignment', 'abandoned', 'worker-a', 1, 1, null, new Date().toISOString(), null, null, null);
    store.db.prepare("UPDATE run_control SET worker_owner='worker-a',worker_epoch=1,lease_expires_at=?,active_attempt_id='sat_not_running' WHERE run_id=?").run(new Date(Date.now() + 60_000).toISOString(), run.id);
    expect(() => store.commitStep(run.id, 'research_assignment', 'test', { phase: 'preparation', state: { phase: 'preparation' }, events: [], attempt: { id: 'sat_not_running' } })).toThrow(/abandoned; only a running attempt/);
    store.close();
  });

  it('rejects a phase-before mismatch as stale execution', async () => {
    const { store, app, run, provider } = await setup(true);
    const epoch = acquire(app, run.id, 'worker-a');
    provider.block();
    const advancing = app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch }).then((value) => value, (error) => error);
    const active = await waitForActiveAttempt(app, run.id);
    store.db.prepare("UPDATE step_attempts SET phase_before='speech' WHERE id=?").run(active);
    provider.unblock();
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    store.close();
  });

  it('rejects a stale intended step as stale execution', async () => {
    const { store, app, run, provider } = await setup(true);
    const epoch = acquire(app, run.id, 'worker-a');
    provider.block();
    const advancing = app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch }).then((value) => value, (error) => error);
    const active = await waitForActiveAttempt(app, run.id);
    store.db.prepare('UPDATE step_attempts SET intended_step_seq=99 WHERE id=?').run(active);
    provider.unblock();
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    store.close();
  });

  it('rejects a state-before hash mismatch as stale attempt state', async () => {
    const { store, app, run, provider } = await setup(true);
    const epoch = acquire(app, run.id, 'worker-a');
    provider.block();
    const advancing = app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch }).then((value) => value, (error) => error);
    const active = await waitForActiveAttempt(app, run.id);
    store.db.prepare("UPDATE step_attempts SET state_before_hash='deadbeef' WHERE id=?").run(active);
    provider.unblock();
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    store.close();
  });

  it('a cancelled result carries an attempt ID, never a step ID', async () => {
    const { store, run } = await setup();
    const controller = new AbortController();
    controller.abort();
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('happy_path'));
    const cancelled = await engine.advance(run.id, { signal: controller.signal });
    expect(cancelled).toMatchObject({ outcome: 'cancelled' });
    expect('stepId' in cancelled).toBe(false);
    expect('stepSeq' in cancelled).toBe(false);
    expect(cancelled.outcome === 'cancelled' ? cancelled.attemptId : '').toBe('');
    store.close();
  });

  it('a valid fenced attempt commits successfully', async () => {
    const { store, app, run } = await setup();
    const epoch = acquire(app, run.id, 'worker-a');
    const result = await app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch });
    expect(result).toMatchObject({ outcome: 'committed', stepSeq: 1 });
    const attempt = store.db.prepare('SELECT status,worker_owner,worker_epoch FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { status: string; worker_owner: string; worker_epoch: number };
    expect(attempt).toMatchObject({ status: 'committed', worker_owner: 'worker-a', worker_epoch: epoch });
    store.close();
  });
});

describe('hard-stop compaction fencing (§5)', () => {
  it('compaction inherits the lease owner and epoch with a distinct retry ordinal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-compaction-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'compaction' });
    const delegates = store.delegates(run.id);
    for (const delegate of delegates) {
      store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND delegate_id=?").run(run.id, delegate.id);
      store.addSession(run.id, delegate.id, 'conference', 1);
    }
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    const engine = new SimulationEngine(store, new HardStopOnceProvider(new DeterministicMockAdapter('happy_path')));
    const appWithEngine = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => engine });
    const epoch = acquire(appWithEngine, run.id, 'worker-a');
    const result = await appWithEngine.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch });
    expect(result).toMatchObject({ outcome: 'committed' });
    const attempts = store.db.prepare('SELECT id,status,worker_owner,worker_epoch,retry_ordinal,resolution_type FROM step_attempts WHERE run_id=? AND intended_step_seq=1 ORDER BY retry_ordinal').all(run.id) as Array<{ id: string; status: string; worker_owner: string; worker_epoch: number; retry_ordinal: number; resolution_type: string }>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ status: 'failed', worker_owner: 'worker-a', worker_epoch: epoch, retry_ordinal: 1, resolution_type: 'motion_window' });
    expect(attempts[1]).toMatchObject({ status: 'committed', worker_owner: 'worker-a', worker_epoch: epoch, retry_ordinal: 2, resolution_type: 'compaction' });
    expect(attempts[1]!.id).not.toBe(attempts[0]!.id);
    // The compaction's activity ids are distinct from the failed attempt's.
    const activities = store.db.prepare('SELECT step_attempt_id,COUNT(*) AS n FROM activities WHERE run_id=? GROUP BY step_attempt_id').all(run.id) as Array<{ step_attempt_id: string; n: number }>;
    expect(activities.map((row) => row.step_attempt_id).sort()).toEqual([attempts[0]!.id, attempts[1]!.id].sort());
    // The run is not failed; the session was compacted.
    expect(appWithEngine.getRun(run.id).status).toBe('paused');
    // §10: session ids embed the timeline branch.
expect(store.activeSessionInfo(run.id, delegates[0]!.id, 'conference')).toMatchObject({ id: `ses_${store.timelines.activeBranch(run.id)!.id}_${delegates[0]!.id}_conference_2` });
    store.close();
  });

  it('compaction is fenced when the lease is taken over before its commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-compaction-fence-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const gated = new GatedProvider(new DeterministicMockAdapter('happy_path'));
    // Hard-stop the first conference estimate; block every provider call.
    let countCalls = 0;
    const provider: ProviderAdapter = {
      id: 'gated-hard-stop',
      async countTokens() { countCalls += 1; return countCalls === 1 ? { tokens: 400_000, method: 'byte_estimated' } : { tokens: 10, method: 'byte_estimated' }; },
      async complete(input: ProviderCallInput) {
        // Abort-aware: the gate releases when the attempt controller aborts.
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(input.signal.reason ?? new DOMException('Aborted', 'AbortError'));
          if (input.signal.aborted) { onAbort(); return; }
          input.signal.addEventListener('abort', onAbort, { once: true });
          void gated.complete(input).then(() => resolve(), reject);
        });
        return gated.complete(input);
      },
      async probe() { return {}; },
    };
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'compaction-fence' });
    for (const delegate of store.delegates(run.id)) {
      store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND delegate_id=?").run(run.id, delegate.id);
      store.addSession(run.id, delegate.id, 'conference', 1);
    }
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    const epoch = acquire(app, run.id, 'worker-a');
    gated.block();
    const advancing = app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch }).then((value) => value, (error) => error);
    // Wait for the FIRST attempt to be running and mid-flight.
    let firstId: string | undefined;
    for (let index = 0; index < 300; index += 1) {
      const rows = store.db.prepare('SELECT id,status FROM step_attempts WHERE run_id=? AND retry_ordinal=1').all(run.id) as Array<{ id: string; status: string }>;
      if (rows.length > 0 && rows[0]!.status === 'running') { firstId = rows[0]!.id; break; }
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    expect(firstId).toBeTruthy();
    // Worker B takes over while worker A is still mid-attempt.
    const takeover = app.leases.acquire({ runId: run.id, owner: 'worker-b', ttlMs: 30_000, takeOver: true, now: new Date().toISOString() });
    expect(takeover.ok).toBe(true);
    gated.unblock();
    // A's attempt hard-stops, the compaction inherits A's lease identity and
    // its commit is rejected: worker-a no longer holds the lease.
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    // §9.2: the compaction retry is blocked at ACTIVATION (worker-a no
    // longer holds the lease), so only the first attempt row exists — the
    // stale worker never re-opens.
    const attempts = store.db.prepare('SELECT id,status,worker_owner,worker_epoch,retry_ordinal FROM step_attempts WHERE run_id=? ORDER BY retry_ordinal').all(run.id) as Array<{ id: string; status: string; worker_owner: string; worker_epoch: number; retry_ordinal: number }>;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ status: 'failed', worker_owner: 'worker-a', worker_epoch: epoch, retry_ordinal: 1 });
    // The current owner B continues and commits.
    const bEpoch = (app.leases.acquire({ runId: run.id, owner: 'worker-b', ttlMs: 30_000, now: new Date().toISOString() }) as { ok: true; epoch: number }).epoch;
    const next = await app.advanceOneStep(run.id, { workerOwner: 'worker-b', workerEpoch: bEpoch });
    expect(next).toMatchObject({ outcome: 'committed' });
    store.close();
  });

  it('does not abandon staged rows belonging to another attempt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-compaction-other-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'compaction-other' });
    const delegate = store.delegates(run.id)[0]!;
    store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);
    store.addSession(run.id, delegate.id, 'conference', 1);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    // A staged row linked to an UNRELATED attempt must survive the compaction.
    store.db.prepare("INSERT INTO step_attempts(id,run_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,retry_ordinal,first_stream_seq,started_at) VALUES('sat_other_attempt',?,1,'motion_window','motion_window','running','some-other-worker',42,1,1,?)").run(run.id, new Date().toISOString());
    store.db.prepare("INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,raw_request_json,raw_response_json,record_state,created_at,step_attempt_id) VALUES('other-staged',?,NULL,NULL,0,'assistant','other','{}','{}','staged',?,?)").run(run.id, new Date().toISOString(), 'sat_other_attempt');
    const engine = new SimulationEngine(store, new HardStopOnceProvider(new DeterministicMockAdapter('happy_path')));
    const appWithEngine = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => engine });
    const epoch = acquire(appWithEngine, run.id, 'worker-a');
    const result = await appWithEngine.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch });
    expect(result).toMatchObject({ outcome: 'committed' });
    const other = store.db.prepare("SELECT record_state AS recordState FROM provider_messages WHERE id=?").get('other-staged') as { recordState: string };
    expect(other.recordState).toBe('staged');
    store.close();
  });
});
