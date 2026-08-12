/**
 * Phase 1 (remediation directive §4): all-settled parallel settlement.
 *
 * - late sibling settlement: a failing branch aborts the attempt controller
 *   and the attempt does not finalize until every started branch settles;
 * - unscheduled branches: with concurrency 1, never-started branches settle
 *   as cancelled and are never executed;
 * - deterministic ordering: reducer input stays in original planned ordinal
 *   order regardless of completion timing.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

/** Provider with per-delegate gates and a configurable failing delegate. */
class ControllableProvider implements ProviderAdapter {
  readonly id = 'controllable-mock';
  readonly calls: string[] = [];
  private readonly gates = new Map<string, Promise<void>>();
  private readonly releases = new Map<string, () => void>();
  failDelegate: string | null = null;
  private readonly delayMs = new Map<string, number>();
  constructor(private readonly inner: ProviderAdapter) {}
  block(delegateId: string): void { this.gates.set(delegateId, new Promise((resolveGate) => { this.releases.set(delegateId, resolveGate); })); }
  unblock(delegateId: string): void { this.releases.get(delegateId)?.(); }
  delay(delegateId: string, ms: number): void { this.delayMs.set(delegateId, ms); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.calls.push(input.delegateId);
    const gate = this.gates.get(input.delegateId);
    if (gate) await gate;
    if (this.failDelegate === input.delegateId) throw new Error('Synthetic branch failure.');
    const delay = this.delayMs.get(input.delegateId);
    if (delay) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function setup(scenarioId = 'smoke-paros') {
  const root = mkdtempSync(join(tmpdir(), 'mun-parallel-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new ControllableProvider(new DeterministicMockAdapter('happy_path'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId, mode: 'mock', mockProfile: 'happy_path', seed: 'parallel' });
  const delegates = store.delegates(run.id).map((delegate) => delegate.id);
  const engine = new SimulationEngine(store, provider);
  // Jump straight to the parallel motion window.
  store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
  return { store, engine, provider, run, app, delegates };
}

/** Poll until the engine has an open attempt (or timeout). */
async function waitForAttempt(engine: SimulationEngine): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (engine.activeAttempt()) return;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No attempt opened.');
}

describe('parallel resolution settlement', () => {
  it('waits for late siblings after a branch failure and commits nothing', async () => {
    const { store, engine, provider, run, delegates } = await setup();
    // del_1 and del_3 wait on gates; del_2 fails immediately.
    provider.block(delegates[0]!);
    provider.block(delegates[2]!);
    provider.failDelegate = delegates[1]!;
    let settled = false;
    const advance = leasedAdvance(store, engine, run.id).then(
      (value) => { settled = true; return value; },
      (error) => { settled = true; throw error; },
    );
    await waitForAttempt(engine);
    // Both gated branches must have started before del_2 fails.
    for (let index = 0; index < 200 && !provider.calls.includes(delegates[0]!); index += 1) await new Promise((r) => setTimeout(r, 10));
    for (let index = 0; index < 200 && !provider.calls.includes(delegates[2]!); index += 1) await new Promise((r) => setTimeout(r, 10));
    // The failing branch aborts the attempt controller.
    for (let index = 0; index < 200 && !engine.activeAttempt()?.signal.aborted; index += 1) await new Promise((r) => setTimeout(r, 10));
    const attempt = engine.activeAttempt();
    expect(attempt?.signal.aborted).toBe(true);
    expect(attempt?.abortReason).toBeInstanceOf(Error);
    // The attempt must NOT finalize while A and C are still settling.
    await new Promise((resolveTick) => setTimeout(resolveTick, 60));
    expect(settled).toBe(false);
    // Release the late siblings; only then does the attempt finalize.
    provider.unblock(delegates[0]!);
    provider.unblock(delegates[2]!);
    await expect(advance).rejects.toThrow('Synthetic branch failure.');
    expect(settled).toBe(true);
    // No shared state was committed.
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(run.id) as { n: number }).n).toBe(0);
    expect(store.getRun(run.id)!.stepSeq).toBe(0);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(run.id) as { n: number }).n).toBe(0);
    // The attempt itself is failed; every activity settled.
    const attemptRow = store.db.prepare('SELECT status FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { status: string };
    expect(attemptRow.status).toBe('failed');
    const activities = store.db.prepare('SELECT status FROM activities WHERE step_attempt_id=?').all(attempt!.attemptId) as Array<{ status: string }>;
    expect(activities).toHaveLength(3);
    for (const activity of activities) expect(['completed', 'failed']).toContain(activity.status);
    // No branch writes after the attempt became terminal.
    const callsAfter = provider.calls.length;
    await new Promise((resolveTick) => setTimeout(resolveTick, 40));
    expect(provider.calls.length).toBe(callsAfter);
    store.close();
  });

  it('never starts branches beyond a terminal failure and cancels them', async () => {
    const { store, engine, provider, run, delegates } = await setup('paros-2024');
    // Concurrency 1: only del_1 runs; it fails; del_2..del_5 must never start.
    const config = store.getRun(run.id)!.config;
    store.db.prepare('UPDATE runs SET config_json=? WHERE id=?').run(JSON.stringify({ ...config, provider: { ...config.provider, concurrency: 1 } }), run.id);
    provider.failDelegate = delegates[0]!;
    await expect(leasedAdvance(store, engine, run.id)).rejects.toThrow('Synthetic branch failure.');
    expect(provider.calls).toEqual([delegates[0]!]);
    const attempt = store.db.prepare('SELECT id,status FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { id: string; status: string };
    expect(attempt.status).toBe('failed');
    // The failing branch's activity failed; never-started ones are cancelled.
    const activities = store.db.prepare('SELECT activity_type,status,actor_id FROM activities WHERE step_attempt_id=? ORDER BY started_stream_seq,id').all(attempt.id) as Array<{ activity_type: string; status: string; actor_id: string | null }>;
    expect(activities).toHaveLength(5);
    const failedActivity = activities.find((activity) => activity.actor_id === delegates[0]!);
    expect(failedActivity).toMatchObject({ status: 'failed' });
    for (const activity of activities) {
      if (activity.actor_id === delegates[0]!) continue;
      expect(activity.status).toBe('cancelled');
    }
    store.close();
  });

  it('feeds the reducer settled answers in original planned order', async () => {
    const { store, engine, provider, run, delegates } = await setup();
    // Reverse completion timing: del_3 finishes first, del_1 last.
    provider.delay(delegates[0]!, 80);
    provider.delay(delegates[1]!, 40);
    provider.delay(delegates[2]!, 10);
    const result = await leasedAdvance(store, engine, run.id);
    expect(result).toMatchObject({outcome: 'committed', phase: 'motion_validation'});
    // Motion ids are allocated in delegate ordinal order: the reducer must
    // have received answers ordered by plan ordinal, not by completion time.
    const motions = store.db.prepare('SELECT id,proposer_delegate_id AS delegate_id FROM motions_v2 WHERE run_id=? ORDER BY id').all(run.id) as Array<{ id: string; delegate_id: string }>;
    expect(motions.map((motion) => motion.delegate_id)).toEqual(delegates.slice(0, 3));
    const hash = store.db.prepare('SELECT id FROM motions_v2 WHERE run_id=? ORDER BY id LIMIT 1').get(run.id) as { id: string };
    const prefix = hash.id.split('_0000000001_')[0]!;
    expect(motions.map((motion) => motion.id)).toEqual([
      `${prefix}_0000000001_000001`,
      `${prefix}_0000000001_000002`,
      `${prefix}_0000000001_000003`,
    ]);
    expect(provider.calls).toEqual(delegates.slice(0, 3));
    store.close();
  });
});
