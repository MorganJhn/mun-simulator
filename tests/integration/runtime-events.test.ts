/**
 * Remediation addendum §8: complete runtime-event coverage.
 *
 * §8.1 provider lifecycle events; §8.2 tool lifecycle events; §8.3 artifact
 * read/staged/committed/abandoned events; §8.4 attempt commit_started and
 * cancel_requested; §8.5 entity mutation + event append atomicity.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult } from '../../packages/providers/src/index.js';
import { abortReasonError } from '../../packages/domain/src/cancellation.js';
import { randomUUID } from 'node:crypto';

type EventRow = { event_type: string; payload_json: string; stream_seq: number; step_attempt_id: string | null; invocation_id: string | null };

/** §B2: direct engine advances acquire a real ephemeral lease (the 'engine'
 *  fencing bypass no longer exists). */
async function leasedAdvance(store: HarnessDatabase, engine: SimulationEngine, runId: string, opts?: { signal?: AbortSignal }): Promise<{ outcome: string }> {
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const owner = `test-${randomUUID()}`;
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    return (await engine.advance(runId, { workerOwner: owner, workerEpoch: acquired.epoch, ...(opts?.signal === undefined ? {} : { signal: opts.signal }) }));
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

function events(store: HarnessDatabase, runId: string): EventRow[] {
  return store.db.prepare('SELECT event_type,payload_json,stream_seq,step_attempt_id,invocation_id FROM runtime_events WHERE run_id=? ORDER BY stream_seq').all(runId) as EventRow[];
}

/** One successful invocation with one read-only tool call, then a terminal. */
function scriptedProvider(): ProviderAdapter {
  let calls = 0;
  return {
    id: 'scripted-events',
    async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
    async probe() { return {}; },
    async complete(_input: ProviderCallInput): Promise<ProviderCallResult> {
      calls += 1;
      if (calls === 1) return { content: '', toolCalls: [{ id: 'read-1', name: 'read_research_bank', arguments: { revision: 'latest' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 10, outputTokens: 2 } };
      return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 10, outputTokens: 2 } };
    },
  };
}

describe('runtime-event coverage (§8)', () => {
  it('a successful provider invocation produces start and completion events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-ok-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events' });
    const engine = new SimulationEngine(store, scriptedProvider());
    await leasedAdvance(store, engine, run.id);
    const rows = events(store, run.id);
    const started = rows.find((row) => row.event_type === 'provider.invocation_started');
    const completed = rows.find((row) => row.event_type === 'provider.invocation_completed');
    expect(started).toBeTruthy();
    expect(completed).toBeTruthy();
    expect(started!.stream_seq).toBeLessThan(completed!.stream_seq);
    expect(started!.step_attempt_id).toBeTruthy();
    const payload = JSON.parse(completed!.payload_json) as { invocationId: string; attemptId: string; activityId: string; providerRequestOrdinal: number; model: string; usage: { inputTokens: number; outputTokens: number } };
    expect(payload.invocationId).toBeTruthy();
    expect(payload.attemptId).toBeTruthy();
    expect(payload.activityId).toBeTruthy();
    expect(payload.providerRequestOrdinal).toBe(1);
    expect(payload.usage.inputTokens).toBe(10);
    // The invocation row + started event were appended atomically (§8.5).
    const invocation = store.db.prepare("SELECT status FROM invocations WHERE id=?").get(payload.invocationId) as { status: string };
    expect(invocation.status).not.toBe('running');
    store.close();
  });

  it('a failed provider invocation produces start and failed events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-fail-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-fail' });
    const provider: ProviderAdapter = {
      id: 'failing-events',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(): Promise<ProviderCallResult> { throw new Error('boom'); },
    };
    await expect(new SimulationEngine(store, provider).advance(run.id)).rejects.toThrow('boom');
    const rows = events(store, run.id);
    const started = rows.find((row) => row.event_type === 'provider.invocation_started');
    const failed = rows.find((row) => row.event_type === 'provider.invocation_failed');
    expect(started).toBeTruthy();
    expect(failed).toBeTruthy();
    const payload = JSON.parse(failed!.payload_json) as { invocationId: string; normalizedFailureCode: string };
    expect(payload.normalizedFailureCode).toBeTruthy();
    store.close();
  });

  it('cancellation produces provider cancellation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-cancel-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-cancel' });
    const gateState: { release: (() => void) | null } = { release: null };
    const gate = new Promise<void>((resolveGate) => { gateState.release = () => resolveGate(); });
    const provider: ProviderAdapter = {
      id: 'gated-events',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
        await new Promise<void>((resolveGate2, reject) => {
          const onAbort = () => reject(abortReasonError(input.signal.reason));
          if (input.signal.aborted) { onAbort(); return; }
          input.signal.addEventListener('abort', onAbort, { once: true });
          void gate.then(resolveGate2);
        });
        return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const controller = new AbortController();
    const advancing: Promise<{ outcome: string }> = new SimulationEngine(store, provider).advance(run.id, { signal: controller.signal });
    // Wait for the provider call to be in flight, then cancel.
    for (let i = 0; i < 300; i += 1) {
      const inFlight = store.db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND event_type='provider.invocation_started'").get(run.id) as { n: number };
      if (inFlight.n > 0) break;
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    controller.abort();
    gateState.release?.();
    await expect(advancing).resolves.toMatchObject({ outcome: 'cancelled' });
    const rows = events(store, run.id);
    const cancelled = rows.find((row) => row.event_type === 'provider.invocation_cancelled');
    expect(cancelled).toBeTruthy();
    // §8.4: the stop request is observable before the abort.
    const cancelRequested = rows.find((row) => row.event_type === 'step_attempt.cancel_requested');
    expect(cancelRequested).toBeTruthy();
    expect(cancelRequested!.stream_seq).toBeLessThan((rows.find((row) => row.event_type === 'step_attempt.cancelled')?.stream_seq ?? Infinity));
    store.close();
  });

  it('a correction schedules a retry before the next invocation attempt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-retry-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-retry' });
    let calls = 0;
    const provider: ProviderAdapter = {
      id: 'retry-events',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(_input: ProviderCallInput): Promise<ProviderCallResult> {
        calls += 1;
        if (calls === 1) return { content: '', toolCalls: [{ id: 'bad', name: 'write_research_bank', arguments: { expected_revision: 99, content: 'x' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);
    const rows = events(store, run.id);
    const retry = rows.find((row) => row.event_type === 'provider.retry_scheduled');
    expect(retry).toBeTruthy();
    const startedIdx = rows.findIndex((row) => row.event_type === 'provider.invocation_started' && row.stream_seq > retry!.stream_seq);
    expect(startedIdx).toBeGreaterThanOrEqual(0);
    // The correction tool call failed and the retry continued with a new invocation.
    const failedTool = rows.find((row) => row.event_type === 'tool.call_failed');
    expect(failedTool).toBeTruthy();
    expect(calls).toBe(2);
    store.close();
  });

  it('tool replay emits replay without overwriting the original tool call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-replay-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-replay' });
    const provider: ProviderAdapter = {
      id: 'replay-events',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
        if (input.continuation < 2) return { content: '', toolCalls: [{ id: 'same-read', name: 'read_research_bank', arguments: { revision: 'latest' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);
    const rows = events(store, run.id);
    const replayed = rows.find((row) => row.event_type === 'tool.call_replayed');
    expect(replayed).toBeTruthy();
    const payload = JSON.parse(replayed!.payload_json) as { toolCallId: string; providerCallId: string; toolName: string; argumentHash: string; status: string };
    expect(payload.toolCallId).toBeTruthy();
    expect(payload.providerCallId).toBe('same-read');
    expect(payload.toolName).toBe('read_research_bank');
    expect(payload.argumentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.status).toBe('replayed');
    // One row only; nothing overwritten.
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND provider_call_id='same-read'").get(run.id) as { n: number }).n).toBe(1);
    store.close();
  });

  it('staged artifact writes emit committed or abandoned terminal events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-artifact-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-artifact' });
    let calls = 0;
    const provider: ProviderAdapter = {
      id: 'write-events',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(_input: ProviderCallInput): Promise<ProviderCallResult> {
        calls += 1;
        if (calls === 1) return { content: '', toolCalls: [{ id: 'write-1', name: 'write_research_bank', arguments: { expected_revision: 0, content: 'event test note' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const engine = new SimulationEngine(store, provider);
    // Commit path: staged then committed in the same step.
    await leasedAdvance(store, engine, run.id);
    let rows = events(store, run.id);
    const staged = rows.find((row) => row.event_type === 'artifact.write_staged');
    const committed = rows.find((row) => row.event_type === 'artifact.write_committed');
    expect(staged).toBeTruthy();
    expect(committed).toBeTruthy();
    expect(staged!.stream_seq).toBeLessThan(committed!.stream_seq);
    // Abandoned path: a parallel listener batch where one listener stages a
    // notebook write and another listener fails -> the whole attempt dies.
    const root2 = mkdtempSync(join(tmpdir(), 'mun-events-artifact-abandon-'));
    const store2 = new HarnessDatabase(join(root2, 'db.sqlite'));
    const app2 = new HarnessApplication(store2, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root2, 'exports'));
    const run2 = await app2.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-artifact-abandon' });
    const delegates2 = store2.delegates(run2.id);
    for (const delegate of delegates2) {
      store2.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND delegate_id=?").run(run2.id, delegate.id);
      store2.addSession(run2.id, delegate.id, 'conference', 1);
    }
    const speaker2 = delegates2.at(-1)!;
    const preparedState2 = store2.state(run2.id);
    preparedState2.prepared = delegates2.map((delegate) => delegate.id);
    preparedState2.preparationContinuations = {}; preparedState2.preparationFinalizations = {}; preparedState2.preparationSourceReads = {};
    preparedState2.motionIds = []; preparedState2.orderedMotionIds = []; preparedState2.motionCursor = 0;
    // §Phase-1: the listener batch is a session stage.
    preparedState2.activeSession = { id: `${run2.id}_ses_000001`, kind: 'moderated_caucus', stage: 'listener_batch', status: 'active', topic: 'T', totalSeconds: 300, remainingSeconds: 240, origin: { type: 'scenario_fallback' }, suspendedPhase: 'motion_validation', returnPhase: 'motion_window', openedStepSeq: 1, speakerSeconds: 60, priorSpeakerId: null, currentSpeakerId: speaker2.id };
    preparedState2.sessionCount = 1;
    store2.db.prepare('INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`${run2.id}_ses_000001`, run2.id, store2.timelines.activeBranch(run2.id)!.id, 'moderated_caucus', 'active', 'listener_batch', 'T', 300, 240, 'scenario_fallback', null, 'motion_validation', 'motion_window', JSON.stringify(preparedState2.activeSession), null, new Date().toISOString());
    store2.db.prepare("UPDATE runs SET phase='session_execution',state_json=? WHERE id=?").run(JSON.stringify(preparedState2), run2.id);
    const failing2: ProviderAdapter = {
      id: 'fail-after-write',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
        if (input.delegateId === delegates2[0]!.id) return { content: '', toolCalls: [{ id: 'write-2', name: 'write_conference_notes', arguments: { expected_revision: 0, content: 'will be abandoned' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        throw new Error('fail after staging');
      },
    };
    await expect(new SimulationEngine(store2, failing2).advance(run2.id)).rejects.toThrow();
    const rows2 = events(store2, run2.id);
    const abandoned = rows2.find((row) => row.event_type === 'artifact.write_abandoned');
    expect(abandoned).toBeTruthy();
    // No notebook revision was committed for the abandoned write.
    expect((store2.db.prepare('SELECT COUNT(*) AS n FROM notebook_revisions WHERE run_id=? AND committed_step_seq IS NOT NULL').get(run2.id) as { n: number }).n).toBe(0);    store.close();
    store2.close();
  });

  it('step_attempt.commit_started precedes the authoritative commit block', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-events-commit-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'events-commit' });
    await leasedAdvance(store, new SimulationEngine(store, new DeterministicMockAdapter('happy_path')), run.id);
    const rows = events(store, run.id);
    const commitStarted = rows.find((row) => row.event_type === 'step_attempt.commit_started');
    const stepCommitted = rows.find((row) => row.event_type === 'proceeding.step_committed');
    expect(commitStarted).toBeTruthy();
    expect(stepCommitted).toBeTruthy();
    expect(commitStarted!.stream_seq).toBeLessThan(stepCommitted!.stream_seq);
    store.close();
  });
});
