/**
 * §prep-revision regression: a rejected preparation-completion request
 * must never stall the delegate.
 *
 * Previously two structural defects combined into a stall:
 *   1. the operator's return_for_revision feedback text was consumed and
 *      dropped (only nudge text was surfaced), so a returned delegate worked
 *      with no guidance and kept re-submitting the same work;
 *   2. the continuation/finalization allowance was never reset on return, so
 *      a delegate at the allowance edge was force-closed on the very next
 *      round (preparation.forced_closed) and bounced between the review hold
 *      and the closed state without ever running again.
 *
 * Fixes under test:
 *   1. rejection feedback is delivered durably into the delegate's
 *      preparation session (user-role provider_message, committed with the
 *      return step) and surfaced in the next invocation;
 *   2. a returned/rejected delegate keeps receiving fresh revision rounds
 *      (counters reset) while its session context stays below the recall
 *      ceiling; at the ceiling it is skipped (context_exhausted) and handed
 *      back to the review hold instead of failing the run;
 *   3. the allowance-exhausted force-close never fires for a delegate with
 *      unresolved completion findings.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult, TokenCountMethod } from '../../packages/providers/src/index.js';

const RESEARCH = 'The Global Waste Trade committee must regulate plastic waste exports to non-OECD countries through prior informed consent, capacity building, and enforcement cooperation. Importing states need testing standards and registry support while exporting states must track shipments. Basel Convention amendments and regional instruments such as the Bamako Convention guide the negotiation strategy for bloc formation and merger coalitions.';

const NOTES = 'Opening strategy: lead with prior informed consent and capacity building for importing states; propose testing standards and a registry in the first session; coordinate with exporter bloc members on enforcement cooperation and Basel amendments.';

const PAPER = {
  expected_revision: 0,
  title: 'Regulating the Global Waste Trade',
  topic: 'Transparent mechanisms for waste exports and imports',
  preambulatory_clauses: ['Recognizing the urgent need to regulate plastic waste exports to non-OECD countries through prior informed consent, shared testing standards, and coordinated enforcement cooperation among exporting and importing states,'],
  operative_clauses: [
    'Establish a global registry to track waste shipments, harmonize testing standards, and deliver capacity building support to importing states through prior informed consent and enforcement cooperation,',
    'Endorse regional instruments including the Basel amendments and the Bamako Convention to strengthen enforcement cooperation, bloc coordination, and responsible waste trade regulation,',
  ],
};

const SHORT_NOTES = 'Brief notes.';

type ScriptedCall = { name: string; arguments: Record<string, unknown> };
type ScriptedBatch = ScriptedCall[];

/** Per-delegate scripted provider: each delegate runs the same call cursor
 * independently; a batch may be overridden per delegate. */
class PrepScriptProvider implements ProviderAdapter {
  readonly id = 'prep-script';
  private readonly cursor = new Map<string, number>();
  readonly inputs: Array<{ delegateId: string; continuation: number; messages: Array<{ role: string; content: string }> }> = [];
  constructor(
    private readonly script: ScriptedBatch[],
    readonly perDelegate: Map<string, ScriptedBatch[]> = new Map(),
  ) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.inputs.push({ delegateId: input.delegateId, continuation: input.continuation, messages: (input.messages ?? []).map((m) => ({ role: m.role, content: m.content })) });
    const cursor = this.cursor.get(input.delegateId) ?? 0;
    this.cursor.set(input.delegateId, cursor + 1);
    const delegated = this.perDelegate.get(input.delegateId);
    const batch = (delegated ? delegated[cursor] ?? [] : this.script[cursor] ?? []);
    return {
      content: '',
      toolCalls: batch.map((call, index) => ({ id: 'call_prep_' + input.delegateId + '_' + cursor + '_' + index, ...call })),
      rawRequest: { adapter: 'prep-script' },
      rawResponse: { cursor },
      usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      finishReason: batch.length ? 'tool_calls' : 'stop',
      providerRequestId: 'prep_' + input.delegateId + '_' + cursor,
    };
  }
  countTokens(): Promise<{ tokens: number; method: TokenCountMethod }> { return Promise.resolve({ tokens: 1, method: 'byte_estimated' }); }
  probe(): Promise<Record<string, unknown>> { return Promise.resolve({}); }
}

async function rig(runIdSeed: string, limits: { preparationContinuations: number }, provider: ProviderAdapter) {
  const root = mkdtempSync(join(tmpdir(), 'mun-prep-revision-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: runIdSeed + Math.random().toString(36).slice(2, 8), limits: { ...limits, preparationGeneratedTokens: 48_000 } });
  const engine = new SimulationEngine(store, provider);
  return { store, app, engine, runId: run.id };
}

/** Advance one step at a time until the review hold opens (or the run
 * completes/fails). The run starts paused at 'preparation', so the driver
 * keys on the PHASE, not the status. */
async function driveUntilPaused(store: HarnessDatabase, engine: SimulationEngine, runId: string): Promise<void> {
  let guard = 0;
  for (;;) {
    const run = store.getRun(runId);
    if (!run) throw new Error('Run disappeared.');
    if (run.status === 'completed' || run.status === 'failed') return;
    if (run.phase === 'preparation_review' && run.status === 'paused') return;
    await leasedAdvance(store, engine, runId);
    guard += 1;
    if (guard > 40) throw new Error('Run did not settle within the step guard.');
  }
}

function delegateIds(store: HarnessDatabase, runId: string): string[] {
  return store.delegates(runId).map((d) => d.id);
}

function prepStatuses(store: HarnessDatabase, runId: string): Record<string, string> {
  const rows = store.db.prepare('SELECT delegate_id, status FROM preparation_delegate_states WHERE run_id=?').all(runId) as Array<{ delegate_id: string; status: string }>;
  return Object.fromEntries(rows.map((r) => [r.delegate_id, r.status]));
}

function prepSessionId(store: HarnessDatabase, runId: string, delegateId: string): string {
  const row = store.db.prepare("SELECT id FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase='preparation' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId, delegateId) as { id: string } | undefined;
  if (!row) throw new Error('No active preparation session.');
  return row.id;
}

describe('§prep-revision: a rejected completion request keeps the delegate working', () => {
  it('rejects end_preparation, never force-closes, and grants a fresh revision allowance until completion', async () => {
    // Per delegate (7 provider calls):
    //   R1 research:   0 write_research_bank (research terminal)
    //   R2 research:   1 paper + short notes, 2 end_preparation -> REJECTED
    //   R3 finalize:   3 (no work), 4 end_preparation -> REJECTED (allowance edge)
    //   R4 revision:   5 long notes (fresh allowance after counter reset),
    //                  6 end_preparation -> accepted
    const script: ScriptedBatch[] = [
      [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
      [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: SHORT_NOTES, expected_revision: 0 } }],
      [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
      [],
      [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
      [{ name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 1 } }],
      [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
    ];
    const provider = new PrepScriptProvider(script);
    const { store, engine, runId } = await rig('recover-', { preparationContinuations: 3 }, provider);
    await driveUntilPaused(store, engine, runId);
    const run = store.getRun(runId)!;
    expect(run.status).not.toBe('failed');
    expect(run.phase).toBe('preparation_review');
    // Every delegate completed — none was settled as incomplete at an
    // allowance edge.
    const statuses = prepStatuses(store, runId);
    for (const id of delegateIds(store, runId)) expect(statuses[id]).toBe('ready');
    // Two completion attempts per delegate were rejected with findings…
    const rejected = store.db.prepare("SELECT COUNT(*) AS n FROM tool_calls t JOIN invocations i ON i.id=t.invocation_id WHERE t.run_id=? AND t.name='end_preparation' AND t.result_json LIKE '%Preparation is incomplete%'").get(runId) as { n: number };
    expect(rejected.n).toBe(6);
    // …but no delegate was force-closed; each closed cleanly after working
    // through the feedback.
    const events = store.events(runId);
    expect(events.some((e) => e.type === 'preparation.forced_closed')).toBe(false);
    expect(events.filter((e) => e.type === 'preparation.delegate_closed').length).toBe(3);
    // §prep-verify: each delegate's two allowance-edge settles (R2 research
    // edge, R3 finalize edge) are unverified rounds — never closes.
    expect(events.filter((e) => e.type === 'preparation.unverified_round').length).toBe(6);
    expect(events.filter((e) => e.type === 'preparation.revision_round').length).toBe(0);
    // Each delegate ran exactly 7 provider calls across its rounds.
    const counts = new Map<string, number>();
    for (const input of provider.inputs) counts.set(input.delegateId, (counts.get(input.delegateId) ?? 0) + 1);
    for (const id of delegateIds(store, runId)) expect(counts.get(id)).toBe(7);
    store.close();
  });
});


describe('§prep-revision: the operator return delivers feedback and a working allowance', () => {
  it('writes the return_for_revision feedback into the preparation session and the delegate works it off', async () => {
    const FEEDBACK = 'Your conference notes must include concrete opening tactics before completion is accepted.';
    const script: ScriptedBatch[] = [
      [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
      [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
      [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
    ];
    const provider = new PrepScriptProvider(script);
    const { store, engine, runId } = await rig('return-', { preparationContinuations: 3 }, provider);
    const ids = delegateIds(store, runId);
    const target = ids[0]!;
    const rest = ids.slice(1);
    // The target's generated-token budget is marked fully used so its round
    // is skipped and the review hold opens with it settled-but-not-ready.
    store.db.prepare('UPDATE preparation_delegate_states SET generated_tokens_used=generated_token_budget WHERE run_id=? AND delegate_id=?').run(runId, target);
    await driveUntilPaused(store, engine, runId);
    let run = store.getRun(runId)!;
    expect(run.phase).toBe('preparation_review');
    expect(run.status).toBe('paused');
    expect(prepStatuses(store, runId)[target]).toBe('incomplete_budget_exhausted');
    for (const id of rest) expect(prepStatuses(store, runId)[id]).toBe('ready');
    // The operator returns the delegate with feedback and restores budget.
    // The interventions are queued directly (the API command would also wake
    // the coordinator, whose worker would race this test's leased advances).
    store.db.prepare('UPDATE preparation_delegate_states SET generated_tokens_used=0 WHERE run_id=? AND delegate_id=?').run(runId, target);
    store.preparation.setDelegateStatus(runId, target, 'validation_flagged', 'final_readiness');
    store.preparation.queueIntervention({ runId, delegateId: target, kind: 'return_for_revision', task: 'final_readiness', text: FEEDBACK, commandId: 'return-1' });
    store.preparation.queueIntervention({ runId, delegateId: null, kind: 'return_for_revision', commandId: 'return-1:review' });
    // The return step commits: phase back to preparation, feedback delivered
    // durably into the delegate's own preparation session.
    await leasedAdvance(store, engine, runId);
    run = store.getRun(runId)!;
    expect(run.phase).toBe('preparation');
    const sessionId = prepSessionId(store, runId, target);
    const feedbackRows = store.db.prepare("SELECT normalized_content AS content FROM provider_messages WHERE run_id=? AND session_id=? AND record_state='committed' AND normalized_content LIKE '%OPERATOR_FEEDBACK%'").all(runId, sessionId) as Array<{ content: string }>;
    expect(feedbackRows.length).toBe(1);
    expect(feedbackRows[0]!.content).toContain(FEEDBACK);
    // The delegate keeps working: a fresh allowance round runs and completes.
    await leasedAdvance(store, engine, runId); // revision round 1 (research terminal)
    await leasedAdvance(store, engine, runId); // revision round 2 (completion)
    run = store.getRun(runId)!;
    expect(run.status).not.toBe('failed');
    expect(prepStatuses(store, runId)[target]).toBe('ready');
    // The revision opportunity actually SAW the feedback in its prompt.
    const targetInputs = provider.inputs.filter((input) => input.delegateId === target);
    expect(targetInputs.length).toBeGreaterThan(0);
    expect(targetInputs.some((input) => input.messages.some((m) => m.content.includes(FEEDBACK)))).toBe(true);
    expect(store.events(runId).some((e) => e.type === 'preparation.forced_closed')).toBe(false);
    store.close();
  });
});


describe('§prep-revision: the context budget bounds the revision rounds', () => {
  it('skips a returned delegate whose session context reached the recall ceiling and opens the review hold', async () => {
    // Target: R1 research terminal; R2 paper + short notes + rejected
    // end_preparation (findings recorded) -> research limit. Others succeed.
    const success: ScriptedBatch[] = [
      [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
      [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
      [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
    ];
    const targetScript: ScriptedBatch[] = [
      [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
      [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: SHORT_NOTES, expected_revision: 0 } }],
      [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
      [],
    ];
    const provider = new PrepScriptProvider(success);
    const { store, engine, runId } = await rig('gate-', { preparationContinuations: 3 }, provider);
    const target = delegateIds(store, runId)[0]!;
    provider.perDelegate.set(target, targetScript);
    // Round 1: everyone writes research (research terminal).
    await leasedAdvance(store, engine, runId);
    // Round 2: others complete; the target's completion is rejected and its
    // findings are recorded.
    await leasedAdvance(store, engine, runId);
    expect(store.preparation.unresolvedFindings(runId, target).length).toBeGreaterThan(0);
    // The session context telemetry is at the recall ceiling: the delegate
    // cannot work further, so the revision round is skipped (context gate).
    // A synthetic invocation row backs the telemetry row (FK).
    store.upsertInvocation('inv_test_hardstop', runId, target, 'preparation_research', 'committed', null, null, '{}', new Date().toISOString());
    const sessionId = prepSessionId(store, runId, target);
    store.saveContextTelemetry('ctx_test_hardstop', runId, target, sessionId, 'inv_test_hardstop', 270_000, 'hard_stop', 1, 'byte_estimated', null, null, 'committed', new Date(Date.now() + 60_000).toISOString());
    await leasedAdvance(store, engine, runId);
    const run = store.getRun(runId)!;
    expect(run.status).not.toBe('failed');
    expect(run.phase).toBe('preparation_review');
    expect(run.status).toBe('paused');
    // The delegate stayed flagged for the operator, with a context_exhausted
    // skip recorded — and no provider call was attempted.
    expect(prepStatuses(store, runId)[target]).toBe('validation_flagged');
    const skipped = store.db.prepare("SELECT summary FROM activities WHERE run_id=? AND status='skipped'").all(runId) as Array<{ summary: string }>;
    expect(skipped.some((a) => a.summary === 'context_exhausted')).toBe(true);
    const targetCalls = provider.inputs.filter((input) => input.delegateId === target).length;
    expect(targetCalls).toBe(3);
    store.close();
  });
});

