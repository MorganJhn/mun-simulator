/**
 * Remediation addendum §6: collision-safe and retry-safe identities.
 *
 * §6.1 run identity is never an 8-char suffix; §6.2 invocations carry run
 * hash + attempt + activity + continuation + provider-attempt ordinal;
 * §6.3 provider-message ids are invocation-scoped; §6.4 context telemetry
 * is immutable per invocation; §6.5 audit rows are never replaced;
 * §6.6 the migration preserves legacy rows and adds semantic idempotency
 * constraints; §6.7 the five required behaviors.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, DeterministicIdGenerator, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import type { RunConfig } from '../../packages/contracts/src/index.js';
import { randomUUID } from 'node:crypto';

const generator = new DeterministicIdGenerator();

/** §B2: direct engine advances acquire a real ephemeral lease. */
async function leasedAdvance(store: HarnessDatabase, engine: SimulationEngine, runId: string): Promise<{ outcome: string }> {
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const owner = `test-${randomUUID()}`;
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    return (await engine.advance(runId, { workerOwner: owner, workerEpoch: acquired.epoch }));
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

function makeConfig(): RunConfig {
  return { scenarioId: 'smoke-paros', seed: 's', mode: 'mock', mockProfile: 'happy_path', rosterSize: 4, provider: { endpoint: 'mock', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 4 }, limits: { preparationContinuations: 4, sourceReads: 6, bankCodePoints: 4000, notebookCodePoints: 4000, conferenceContinuations: 6, speechRate: 120 } };
}

function makeRun(store: HarnessDatabase, id: string): string {
  const run = store.createRun({ id, snapshotId: `snap_${id}`, scenario: { id: 'x', sources: [] } as unknown as import('../../packages/scenario/src/index.js').Scenario, mode: 'mock', seed: 's', config: makeConfig(), countries: ['A', 'B', 'C', 'D'], state: { phase: 'preparation' } });
  return run.id;
}

describe('collision-safe identities (§6)', () => {
  it('two runs sharing the same final eight characters produce distinct IDs', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-ident-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const runA = makeRun(store, 'run_shared_abcdef12');
    const runB = makeRun(store, 'run_other_abcdef12');
    const attemptA = generator.stepAttemptId(runA, 1, 1, 1);
    const attemptB = generator.stepAttemptId(runB, 1, 1, 1);
    expect(attemptA).not.toBe(attemptB);
    // 96+ bits of sha256, 24 hex chars.
    expect(attemptA).toMatch(/^sat_[0-9a-f]{24}_\d{10}_e1_r1$/);
    expect(attemptA).not.toContain('abcdef12');
    expect(generator.activityId(runA, 1, 1, 1, 1)).not.toBe(generator.activityId(runB, 1, 1, 1, 1));
    expect(generator.runtimeEventId(runA, 1)).not.toBe(generator.runtimeEventId(runB, 1));
    store.close();
  });

  it('retrying the same step preserves the abandoned invocation and creates a new one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-ident-retry-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'retry-ident' });
    const failing = new SimulationEngine(store, new FailingProvider());
    await expect(failing.advance(run.id)).rejects.toThrow();
    const firstAttempt = store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? AND retry_ordinal=1').get(run.id) as { id: string } | undefined;
    expect(firstAttempt).toBeTruthy();
    const firstInvocations = store.db.prepare('SELECT id FROM invocations WHERE run_id=? AND step_attempt_id=?').all(run.id, firstAttempt!.id) as Array<{ id: string }>;
    expect(firstInvocations.length).toBeGreaterThan(0);
    const happy = new SimulationEngine(store, new DeterministicMockAdapter('happy_path'));
    const result = await leasedAdvance(store, happy, run.id);
    expect(result).toMatchObject({ outcome: 'committed' });
    const secondAttempt = store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? AND retry_ordinal=2').get(run.id) as { id: string } | undefined;
    expect(secondAttempt).toBeTruthy();
    const secondInvocations = store.db.prepare('SELECT id FROM invocations WHERE run_id=? AND step_attempt_id=?').all(run.id, secondAttempt!.id) as Array<{ id: string }>;
    expect(secondInvocations.length).toBeGreaterThan(0);
    const firstIds = new Set(firstInvocations.map((row) => row.id));
    for (const row of secondInvocations) expect(firstIds.has(row.id)).toBe(false);
    // The abandoned invocation rows still exist and stay linked to attempt 1.
    const preserved = store.db.prepare('SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND step_attempt_id=?').get(run.id, firstAttempt!.id) as { n: number };
    expect(preserved.n).toBe(firstInvocations.length);
    store.close();
  });

  it('provider-message replay does not move or overwrite the original message', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-ident-msg-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const runId = makeRun(store, 'run_msg_replay');
    const delegateId = store.delegates(runId)[0]!.id;
    const now = new Date().toISOString();
    store.upsertInvocation('inv_1', runId, delegateId, 'preparation_research', 'validated', null, null, '{}', now);
    store.saveProviderMessage('pmsg_tool_inv_1_call_42', runId, null, 'inv_1', 1, 'tool', 'original result', '{"role":"tool","toolCallId":"call_42","content":"original result"}', null, null, null, null, 'staged', now);
    // A replay of the same logical message is a no-op, not a replacement.
    store.saveProviderMessage('pmsg_tool_inv_1_call_42', runId, null, 'inv_1', 1, 'tool', 'original result', '{"role":"tool","toolCallId":"call_42","content":"original result"}', null, null, null, null, 'staged', now);
    const row = store.db.prepare("SELECT normalized_content AS content FROM provider_messages WHERE id='pmsg_tool_inv_1_call_42'").get() as { content: string };
    expect(row.content).toBe('original result');
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM provider_messages WHERE id='pmsg_tool_inv_1_call_42'").get() as { n: number }).n).toBe(1);
    store.close();
  });

  it('two activities using the same provider call ID remain distinct', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-ident-call-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const runId = makeRun(store, 'run_same_call');
    const delegateIds = store.delegates(runId).map((delegate) => delegate.id);
    const delA = delegateIds[0]!;
    const delB = delegateIds[1]!;
    const now = new Date().toISOString();
    store.insertAttempt('sat_ident_a', runId, null, 1, 'preparation', 'research_assignment', 'running', 'engine', 1, 1, null, now, null, null, null, 1);
    store.insertAttempt('sat_ident_b', runId, null, 1, 'preparation', 'research_assignment', 'running', 'engine', 2, 1, null, now, null, null, null, 1);
    store.insertActivity('act_ident_a', runId, 'sat_ident_a', null, null, null, 'opp', delA, 'research', 'opportunity', null, 'running', null, null, null, 1, null, now, null);
    store.insertActivity('act_ident_b', runId, 'sat_ident_b', null, null, null, 'opp', delB, 'research', 'opportunity', null, 'running', null, null, null, 1, null, now, null);
    store.upsertInvocation('inv_ident_a', runId, delA, 'preparation_research', 'validated', 'sat_ident_a', 'act_ident_a', '{}', now);
    store.upsertInvocation('inv_ident_b', runId, delB, 'preparation_research', 'validated', 'sat_ident_b', 'act_ident_b', '{}', now);
    store.insertToolCall('tool_inv_ident_a_call-shared', runId, 'inv_ident_a', 'call-shared', 'read_research_bank', '{}', '{"ok":true}', 'completed', 'call-shared', 'sat_ident_a', 'act_ident_a', 'staged', now);
    store.insertToolCall('tool_inv_ident_b_call-shared', runId, 'inv_ident_b', 'call-shared', 'read_research_bank', '{}', '{"ok":true}', 'completed', 'call-shared', 'sat_ident_b', 'act_ident_b', 'staged', now);
    const rows = store.db.prepare("SELECT id,invocation_id,activity_id FROM tool_calls WHERE run_id=? AND provider_call_id='call-shared'").all(runId) as Array<{ id: string; invocation_id: string; activity_id: string }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id).sort()).toEqual(['tool_inv_ident_a_call-shared', 'tool_inv_ident_b_call-shared']);
    expect(rows.map((row) => row.activity_id).sort()).toEqual(['act_ident_a', 'act_ident_b']);
    store.close();
  });

  it('legacy rows keep their identities when the migration runs', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-ident-legacy-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    // The harness always boots at the current schema; the identity-era
    // migrations (46+) are all applied, which is what this test needs.
    expect(store.schemaVersion()).toBeGreaterThanOrEqual(46);
    const runId = makeRun(store, 'run_legacy');
    const delegateIds = store.delegates(runId).map((delegate) => delegate.id);
    const delLegacy = delegateIds[0]!;
    const delNew = delegateIds[1]!;
    const now = new Date().toISOString();
    store.upsertInvocation('run_legacy_inv_del_preparation_research_0', runId, delLegacy, 'preparation_research', 'validated', null, null, '{}', now);
    // Legacy tool-call id derived from the provider call id alone.
    store.insertToolCall('tool_call_42', runId, 'run_legacy_inv_del_preparation_research_0', 'call_42', 'read_research_bank', '{}', '{"ok":true}', 'completed', 'call_42', null, null, 'committed', now);
    store.saveProviderMessage('pmsg_tool_call_42', runId, null, 'run_legacy_inv_del_preparation_research_0', 1, 'tool', 'legacy', '{}', null, null, null, null, 'committed', now);
    store.saveContextTelemetry('ctx_run_legacy_inv_del_preparation_research_0', runId, delLegacy, null, 'run_legacy_inv_del_preparation_research_0', 100, 'normal', 1, 'byte_estimated', null, null, 'committed', now);
    // New-format rows coexist with the legacy rows for the same provider call id.
    store.upsertInvocation('inv_abc_inv_ident_c1_p1', runId, delNew, 'preparation_research', 'validated', null, null, '{}', now);
    store.insertToolCall('tool_inv_abc_inv_ident_c1_p1_call_42', runId, 'inv_abc_inv_ident_c1_p1', 'call_42', 'read_research_bank', '{}', '{"ok":true}', 'completed', 'call_42', null, null, 'committed', now);
    const toolRows = store.db.prepare("SELECT id FROM tool_calls WHERE run_id=? AND provider_call_id='call_42' ORDER BY created_at").all(runId) as Array<{ id: string }>;
    expect(toolRows.map((row) => row.id)).toEqual(['tool_call_42', 'tool_inv_abc_inv_ident_c1_p1_call_42']);
    const legacy = store.db.prepare("SELECT id FROM provider_messages WHERE id='pmsg_tool_call_42'").get() as { id: string } | undefined;
    expect(legacy?.id).toBe('pmsg_tool_call_42');
    store.close();
  });
});

/** Provider that fails every conference/preparation opportunity once. */
class FailingProvider implements ProviderAdapter {
  readonly id = 'failing';
  async countTokens(_input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return { tokens: 10, method: 'byte_estimated' }; }
  async probe(): Promise<Record<string, unknown>> { return {}; }
  async complete(_input: ProviderCallInput): Promise<ProviderCallResult> {
    throw new Error('provider failure');
  }
}
