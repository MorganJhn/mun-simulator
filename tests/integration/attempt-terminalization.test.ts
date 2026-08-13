/**
 * Phase 3 (remediation directive §6): attempt terminalization and record
 * states.
 *
 * - a cancelled attempt retains zero staged transport records and no
 *   running/validated invocations;
 * - a failed parallel attempt retains zero staged records;
 * - abandoned records never enter active session history;
 * - a retried intended step never commits the previous attempt's records.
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

/** Provider that blocks every call until its input signal aborts. */
class BlockingProvider implements ProviderAdapter {
  readonly id = 'blocking';
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    await new Promise<void>((_resolve, reject) => {
      if (input.signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
      input.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

/** Provider with one failing delegate and per-delegate gates. */
class FailingParallelProvider implements ProviderAdapter {
  readonly id = 'failing-parallel';
  readonly calls: string[] = [];
  failDelegate: string | null = null;
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.calls.push(input.delegateId);
    if (this.failDelegate === input.delegateId) throw new Error('Synthetic branch failure.');
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

function stagedCounts(store: HarnessDatabase, attemptId: string): Record<string, number> {
  const count = (table: string, column: string): number => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE step_attempt_id=? AND ${column}='staged'`).get(attemptId) as { n: number }).n;
  return {
    provider_messages: count('provider_messages', 'record_state'),
    tool_calls: count('tool_calls', 'record_state'),
    context_telemetry: count('context_telemetry', 'record_state'),
    source_accesses: count('source_accesses', 'record_state'),
  };
}

async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  for (let index = 0; index < 300; index += 1) {
    const active = app.controlView(runId).activeAttemptId;
    if (active) return active;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No active attempt appeared.');
}

describe('attempt terminalization', () => {
  it('leaves zero staged records and no running invocations after a cancel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-terminal-cancel-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new BlockingProvider(new DeterministicMockAdapter('happy_path'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'terminal-cancel' });
    app.applyControl(run.id, 'play_next');
    const active = await waitForActiveAttempt(app, run.id);
    app.applyControl(run.id, 'stop_now');
    await app.coordinator.waitForIdle(run.id);
    // §6.2: zero staged rows for the terminal attempt.
    expect(stagedCounts(store, active)).toEqual({ provider_messages: 0, tool_calls: 0, context_telemetry: 0, source_accesses: 0 });
    // No running/validated invocation remains; the unified status is abandoned.
    const invocations = store.db.prepare("SELECT status FROM invocations WHERE step_attempt_id=? AND status NOT IN ('committed','abandoned')").all(active) as Array<{ status: string }>;
    expect(invocations).toEqual([]);
    const abandoned = store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE step_attempt_id=? AND status='abandoned'").get(active) as { n: number };
    expect(abandoned.n).toBeGreaterThan(0);
    // §6.3: nothing from the cancelled attempt entered session history.
    const sessions = store.db.prepare("SELECT history_json FROM agent_sessions WHERE run_id=? AND status='active'").all(run.id) as Array<{ history_json: string }>;
    for (const session of sessions) expect(JSON.parse(session.history_json)).toEqual([]);
    store.close();
  });

  it('leaves zero staged records after a failed parallel attempt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-terminal-fail-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new FailingParallelProvider(new DeterministicMockAdapter('happy_path'));
    const engine = new SimulationEngine(store, provider);
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'terminal-fail' });
    const delegates = store.delegates(run.id).map((delegate) => delegate.id);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    provider.failDelegate = delegates[1]!;
    await expect(leasedAdvance(store, engine, run.id)).rejects.toThrow('Synthetic branch failure.');
    const attempt = store.db.prepare('SELECT id,status FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { id: string; status: string };
    expect(attempt.status).toBe('failed');
    // Rows were written by the branch before it failed; terminalization
    // abandoned them — none remain staged.
    const abandonedContext = store.db.prepare("SELECT COUNT(*) AS n FROM context_telemetry WHERE step_attempt_id=? AND record_state='abandoned'").get(attempt.id) as { n: number };
    expect(abandonedContext.n).toBeGreaterThan(0);
    expect(stagedCounts(store, attempt.id)).toEqual({ provider_messages: 0, tool_calls: 0, context_telemetry: 0, source_accesses: 0 });
    const nonCommitted = store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE step_attempt_id=? AND status IN ('running','validated')").get(attempt.id) as { n: number };
    expect(nonCommitted.n).toBe(0);
    store.close();
  });

  it('does not commit a retried step from the previous attempt records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-terminal-retry-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new FailingParallelProvider(new DeterministicMockAdapter('happy_path'));
    const engine = new SimulationEngine(store, provider);
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'terminal-retry' });
    const delegates = store.delegates(run.id).map((delegate) => delegate.id);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    // First attempt fails; second attempt (new worker epoch) retries the same step.
    provider.failDelegate = delegates[0]!;
    await expect(leasedAdvance(store, engine, run.id)).rejects.toThrow('Synthetic branch failure.');
    provider.failDelegate = null;
    await expect(leasedAdvance(store, engine, run.id)).resolves.toMatchObject({ phase: 'motion_validation' });
    const attempts = store.db.prepare('SELECT id,worker_epoch,status FROM step_attempts WHERE run_id=? AND intended_step_seq=1 ORDER BY worker_epoch').all(run.id) as Array<{ id: string; worker_epoch: number; status: string }>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ worker_epoch: 1, status: 'failed' });
    expect(attempts[1]).toMatchObject({ worker_epoch: 2, status: 'committed' });
    // The committed step folded ONLY the second attempt's staged messages.
    const committedMessages = store.db.prepare("SELECT step_attempt_id FROM provider_messages WHERE run_id=? AND record_state='committed'").all(run.id) as Array<{ step_attempt_id: string }>;
    expect(committedMessages.length).toBeGreaterThan(0);
    for (const row of committedMessages) expect(row.step_attempt_id).toBe(attempts[1]!.id);
    // The first attempt's records stayed abandoned.
    const firstRecords = store.db.prepare("SELECT record_state FROM context_telemetry WHERE step_attempt_id=?").all(attempts[0]!.id) as Array<{ record_state: string }>;
    expect(firstRecords.length).toBeGreaterThan(0);
    for (const row of firstRecords) expect(row.record_state).toBe('abandoned');
    const firstInvocations = store.db.prepare("SELECT status FROM invocations WHERE step_attempt_id=?").all(attempts[0]!.id) as Array<{ status: string }>;
    for (const row of firstInvocations) expect(row.status).toBe('abandoned');
    store.close();
  });

  it('§13.2: an abandoned preparation attempt restores consumed interventions and resets live scheduler status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-prep-restore-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new FailingParallelProvider(new DeterministicMockAdapter('happy_path'));
    const engine = new SimulationEngine(store, provider);
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'prep-restore' });
    const delegate = store.delegates(run.id)[0]!;
    // The operator queues a nudge; the round consumes it into the
    // invocation, then the delegate's provider call fails and the attempt
    // abandons — the nudge must be available again (§13.2 restore
    // availability), and no scheduler row may stay 'working'.
    store.preparation.queueIntervention({ runId: run.id, delegateId: delegate.id, kind: 'nudge', text: 'focus harder', commandId: 'nudge-1' });
    provider.failDelegate = delegate.id;
    await expect(leasedAdvance(store, engine, run.id)).rejects.toThrow('Synthetic branch failure.');
    const intervention = store.db.prepare('SELECT status FROM preparation_interventions WHERE run_id=? AND command_id=?').get(run.id, 'nudge-1') as { status: string };
    expect(intervention.status).toBe('queued');
    const state = store.db.prepare('SELECT status FROM preparation_delegate_states WHERE run_id=? AND delegate_id=?').get(run.id, delegate.id) as { status: string };
    expect(state.status).toBe('not_started');
    const liveTasks = store.db.prepare("SELECT COUNT(*) AS n FROM preparation_task_states WHERE run_id=? AND delegate_id=? AND status='working'").get(run.id, delegate.id) as { n: number };
    expect(liveTasks.n).toBe(0);
    store.close();
  });

  it('§13.2: a conference-phase abandon does not resurrect delivered interventions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-conf-guard-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new FailingParallelProvider(new DeterministicMockAdapter('happy_path'));
    const engine = new SimulationEngine(store, provider);
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'conf-guard' });
    const delegates = store.delegates(run.id).map((item) => item.id);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    // An intervention consumed by the COMMITTED preparation round.
    store.db.prepare("INSERT INTO preparation_interventions(id,run_id,delegate_id,kind,command_id,status,created_at,consumed_at) VALUES('pi_delivered',?,?,'nudge','nudge-delivered','consumed','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')").run(run.id, delegates[0]);
    provider.failDelegate = delegates[1]!;
    await expect(leasedAdvance(store, engine, run.id)).rejects.toThrow('Synthetic branch failure.');
    const row = store.db.prepare('SELECT status FROM preparation_interventions WHERE id=?').get('pi_delivered') as { status: string };
    expect(row.status).toBe('consumed');
    store.close();
  });
});
