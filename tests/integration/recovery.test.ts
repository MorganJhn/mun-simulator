/**
 * Phase 8: recovery and abandoned telemetry (revision directive §18, §23.2
 * "Recovery after process restart").
 *
 * - a worker dies mid-step: the attempt is left running with staged records;
 * - a NEW process recovers the run: committed state is untouched, the dead
 *   attempt and its transport records are marked abandoned (PRESERVED —
 *   inspectable, never authoritative), and the run resumes cleanly.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult } from '../../packages/providers/src/index.js';

/** Provider that can be blocked mid-call to hold an attempt open. */
class GatedProvider implements ProviderAdapter {
  readonly id = 'gated-mock';
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  private calls = 0;
  private blockAfterCalls: number | null = null;
  constructor(private readonly inner: ProviderAdapter) { this.blocked = new Promise((resolve) => { this.markBlocked = resolve; }); }
  readonly blocked: Promise<void>;
  private markBlocked!: () => void;
  /** Let the first `n` calls through, then block the rest until unblock(). */
  blockAfter(n: number): void { this.blockAfterCalls = n; }
  unblock(): void { const release = this.releaseGate; this.gate = null; this.releaseGate = null; release?.(); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.calls += 1;
    if (this.blockAfterCalls !== null && this.calls > this.blockAfterCalls && !this.gate) {
      this.gate = new Promise((resolveGate) => { this.releaseGate = resolveGate; });
      this.markBlocked();
    }
    if (this.gate) await this.gate;
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

/** Wait until the coordinator has an attempt open (or timeout). */
async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  for (let index = 0; index < 200; index += 1) {
    const active = app.controlView(runId).activeAttemptId;
    if (active) return active;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No active attempt appeared; the coordinator did not open one.');
}

describe('recovery after process restart', () => {
  it('abandons a dead worker attempt, preserves its staged records, and resumes cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-recovery-'));
    const dbPath = join(root, 'db.sqlite');

    // Process 1: a run with an attempt left open mid-step (provider blocked
    // on its first call — invocation and telemetry are already staged).
    const store1 = new HarnessDatabase(dbPath);
    const provider = new GatedProvider(new DeterministicMockAdapter('happy_path'));
    const app1 = new HarnessApplication(store1, resolve(process.cwd(), 'scenarios'), join(root, 'exports'), undefined, {
      engineFactory: () => new SimulationEngine(store1, provider),
    });
    const run = await app1.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'recovery' });
    const stepBefore = app1.getRun(run.id).stepSeq;
    provider.blockAfter(0);
    app1.applyControl(run.id, 'play_next');
    const active = await waitForActiveAttempt(app1, run.id);
    // Wait until the in-flight invocation is staged (inserted before the call).
    let stagedInvocations = 0;
    for (let index = 0; index < 200; index += 1) {
      stagedInvocations = (store1.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND status='running'").get(run.id) as { n: number }).n;
      if (stagedInvocations > 0) break;
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    expect(stagedInvocations).toBeGreaterThan(0);
    // A provider call result was recorded for the attempt but not committed.
    const invocationRow = store1.db.prepare("SELECT id FROM invocations WHERE run_id=? AND status='running' LIMIT 1").get(run.id) as { id: string };
    store1.db.prepare('INSERT INTO tool_calls(id,run_id,invocation_id,provider_call_id,name,arguments_json,result_json,status,idempotency_hash,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('tool_midflight', run.id, invocationRow.id, 'call_midflight', 'write_research_bank', '{}', '{}', 'validated', 'call_midflight', active, null, 'staged', new Date().toISOString());
    await Promise.race([
      provider.blocked,
      new Promise((_, reject) => setTimeout(() => reject(new Error('The provider gate was never reached.')), 5000)),
    ]);

    // The worker dies: lease expires, the process goes away. A NEW process
    // opens the same database and recovers (§18).
    const store2 = new HarnessDatabase(dbPath);
    const app2 = new HarnessApplication(store2, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    store2.db.prepare("UPDATE run_control SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE run_id=?").run(run.id);
    app2.applyControl(run.id, 'resume');

    // Latest committed state is restored unchanged (nothing authoritative changed).
    const runAfter = app2.getRun(run.id);
    expect(runAfter.stepSeq).toBe(stepBefore);
    expect(runAfter.status).toBe('paused');
    const attempt = store2.db.prepare('SELECT status,worker_owner FROM step_attempts WHERE id=?').get(active) as { status: string; worker_owner: string };
    expect(attempt.status).toBe('abandoned');
    const control = app2.controlView(run.id);
    expect(control.workerOwner).toBeNull();
    expect(control.activeAttemptId).toBeNull();

    // Staged records are PRESERVED and marked abandoned — inspectable, not authoritative.
    const invocations = store2.db.prepare("SELECT status FROM invocations WHERE run_id=? AND step_attempt_id=?").all(run.id, active) as Array<{ status: string }>;
    expect(invocations.length).toBeGreaterThan(0);
    for (const invocation of invocations) expect(invocation.status).toBe('abandoned');
    const toolCall = store2.db.prepare('SELECT record_state AS recordState FROM tool_calls WHERE id=?').get('tool_midflight') as { recordState: string };
    expect(toolCall.recordState).toBe('abandoned');
    const telemetry = store2.db.prepare("SELECT COUNT(*) AS n FROM context_telemetry WHERE run_id=? AND step_attempt_id=? AND record_state='abandoned'").get(run.id, active) as { n: number };
    expect(telemetry.n).toBeGreaterThan(0);

    // Traces remain queryable: activities and runtime events of the abandoned attempt.
    const activities = store2.db.prepare('SELECT COUNT(*) AS n FROM activities WHERE run_id=? AND step_attempt_id=?').get(run.id, active) as { n: number };
    expect(activities.n).toBeGreaterThan(0);
    const events = store2.db.prepare('SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND step_attempt_id=?').get(run.id, active) as { n: number };
    expect(events.n).toBeGreaterThan(0);

    // The recovered run advances normally in the new process.
    app2.applyControl(run.id, 'play_next');
    await app2.coordinator.waitForIdle(run.id);
    expect(app2.getRun(run.id).stepSeq).toBe(stepBefore + 1);

    // Release the stale worker's gate: its commit hits the fencing check
    // (the lease was recovered) and never changes committed state.
    provider.unblock();
    // The stale worker's commit is fenced away (abandoned-attempt guard).
    await app1.coordinator.waitForIdle(run.id).catch(() => undefined);
    expect(store2.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(run.id)).toMatchObject({ n: stepBefore + 1 });
    const staleAttempt = store2.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(staleAttempt.status).not.toBe('committed');
    store2.close();
    store1.close();
  });
});
