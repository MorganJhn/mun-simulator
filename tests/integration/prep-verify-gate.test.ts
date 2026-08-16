/**
 * §prep-verify regression: a preparation delegate is marked complete ONLY
 * through its own end_preparation (verify completion) call.
 *
 * Observed live (run_544351be...): two delegates were marked ready with
 * zero end_preparation calls — the tool loop's safe/allowance exit
 * synthesized the call and auto-closed them when their artifacts happened
 * to pass validation — while a third was force-closed mid-work. The marked
 * statuses did not match the traces.
 *
 * Fix under test: a round that ends without the delegate's own
 * end_preparation (safe exit, allowance edge) is recorded as an unverified
 * round and the delegate keeps working with fresh revision allowances,
 * bounded by the session-context ceiling and the generated-token budget.
 * At either bound the review hold opens with an honest status — never a
 * fabricated 'ready'.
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

type ScriptedCall = { name: string; arguments: Record<string, unknown> };
type ScriptedBatch = ScriptedCall[];

/** Per-delegate scripted provider. Calls past the script emit empty batches
 * (format failures). countTokens grows with each delegate's call count so
 * the session-context ceiling is reachable when a delegate never verifies. */
class PrepVerifyProvider implements ProviderAdapter {
  readonly id = 'prep-verify';
  private readonly cursor = new Map<string, number>();
  readonly inputs: Array<{ delegateId: string; continuation: number }> = [];
  constructor(
    private readonly script: ScriptedBatch[],
    private readonly outputTokensPerCall: number,
    readonly perDelegate: Map<string, ScriptedBatch[]> = new Map(),
    private readonly tokenStep = 0,
  ) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.inputs.push({ delegateId: input.delegateId, continuation: input.continuation });
    const cursor = this.cursor.get(input.delegateId) ?? 0;
    this.cursor.set(input.delegateId, cursor + 1);
    const delegated = this.perDelegate.get(input.delegateId);
    const batch = (delegated ? delegated[cursor] ?? [] : this.script[cursor] ?? []);
    return {
      content: '',
      toolCalls: batch.map((call, index) => ({ id: 'call_verify_' + input.delegateId + '_' + cursor + '_' + index, ...call })),
      rawRequest: { adapter: 'prep-verify' },
      rawResponse: { cursor },
      usage: { inputTokens: 100, outputTokens: this.outputTokensPerCall, cachedTokens: 0 },
      finishReason: batch.length ? 'tool_calls' : 'stop',
      providerRequestId: 'verify_' + input.delegateId + '_' + cursor,
    };
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    let delegateId: string | null = null;
    try { delegateId = (JSON.parse(input.text) as { delegateId?: string }).delegateId ?? null; } catch { /* fall through */ }
    const prior = delegateId ? (this.cursor.get(delegateId) ?? 0) : 0;
    return Promise.resolve({ tokens: this.tokenStep > 0 ? this.tokenStep * (prior + 1) : 0, method: 'byte_estimated' });
  }
  probe(): Promise<Record<string, unknown>> { return Promise.resolve({}); }
}

async function rig(seed: string, provider: ProviderAdapter, limits: { preparationContinuations: number; preparationGeneratedTokens: number }) {
  const root = mkdtempSync(join(tmpdir(), 'mun-prep-verify-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed, limits });
  const engine = new SimulationEngine(store, provider);
  return { store, engine, runId: run.id };
}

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

const successScript: ScriptedBatch[] = [
  [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
  [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
  [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
];

describe('§prep-verify: completion requires the delegate’s own end_preparation call', () => {
  it('a delegate that never verifies keeps working and lands at the review hold with an honest status (token budget)', async () => {
    // The target writes research (round 1) and paper+notes (round 2), then
    // its rounds keep ending at the allowance edge without verification —
    // until its generated-token budget is exhausted.
    const provider = new PrepVerifyProvider(successScript, 4_000);
    const { store, engine, runId } = await rig('verify-budget-', provider, { preparationContinuations: 3, preparationGeneratedTokens: 12_000 });
    const target = delegateIds(store, runId)[0]!;
    provider.perDelegate.set(target, [
      [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
      [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
    ]);

    await driveUntilPaused(store, engine, runId);
    const run = store.getRun(runId)!;
    expect(run.status).not.toBe('failed');
    expect(run.phase).toBe('preparation_review');
    expect(run.status).toBe('paused');

    // The never-verifying delegate is honestly incomplete — never ready.
    const statuses = prepStatuses(store, runId);
    expect(statuses[target]).toBe('incomplete_budget_exhausted');
    for (const id of delegateIds(store, runId)) {
      if (id === target) continue;
      expect(statuses[id]).toBe('ready');
    }
    expect(store.state(runId).prepared).toEqual(delegateIds(store, runId).filter((id) => id !== target));
    // Its allowance-edge rounds were unverified rounds, never closes.
    const events = store.events(runId);
    expect(events.some((e) => e.type === 'preparation.unverified_round')).toBe(true);
    expect(events.filter((e) => e.type === 'preparation.delegate_closed').length).toBe(2);
    expect(events.some((e) => e.type === 'preparation.forced_closed')).toBe(false);
    // The unverified rounds are recorded in the round outcomes.
    const unverifiedOutcomes = store.db.prepare("SELECT COUNT(*) AS n FROM preparation_round_outcomes WHERE run_id=? AND status='unverified'").get(runId) as { n: number };
    expect(unverifiedOutcomes.n).toBeGreaterThanOrEqual(1);
    store.close();
  });

  it('a delegate that never verifies is handed to the review hold when its context reaches the ceiling', async () => {
    // Same flow, but the session context (growing countTokens) hits the
    // recall ceiling: the round is skipped (context_exhausted) and the
    // hold opens with the delegate still flagged — never fabricated ready.
    const provider = new PrepVerifyProvider(successScript, 4_000, new Map(), 30_000);
    const { store, engine, runId } = await rig('verify-context-', provider, { preparationContinuations: 3, preparationGeneratedTokens: 480_000 });
    const target = delegateIds(store, runId)[0]!;
    provider.perDelegate.set(target, [
      [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
      [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
    ]);

    await driveUntilPaused(store, engine, runId);
    const run = store.getRun(runId)!;
    expect(run.status).not.toBe('failed');
    expect(run.phase).toBe('preparation_review');
    expect(run.status).toBe('paused');

    const statuses = prepStatuses(store, runId);
    expect(statuses[target]).toBe('validation_flagged');
    for (const id of delegateIds(store, runId)) {
      if (id === target) continue;
      expect(statuses[id]).toBe('ready');
    }
    expect(store.state(runId).prepared).toEqual(delegateIds(store, runId).filter((id) => id !== target));

    // The ceiling round was skipped with the context_exhausted boundary and
    // no provider call was attempted for it.
    const skipped = store.db.prepare("SELECT summary FROM activities WHERE run_id=? AND status='skipped'").all(runId) as Array<{ summary: string }>;
    expect(skipped.some((a) => a.summary === 'context_exhausted')).toBe(true);
    const targetCalls = provider.inputs.filter((input) => input.delegateId === target).length;
    expect(targetCalls).toBeLessThanOrEqual(8);

    // Honest event record: only the two verifiers closed; nothing was
    // force-closed; the target's unverified rounds are recorded.
    const events = store.events(runId);
    expect(events.filter((e) => e.type === 'preparation.delegate_closed').length).toBe(2);
    expect(events.some((e) => e.type === 'preparation.forced_closed')).toBe(false);
    const unverifiedOutcomes = store.db.prepare("SELECT COUNT(*) AS n FROM preparation_round_outcomes WHERE run_id=? AND status='unverified'").get(runId) as { n: number };
    expect(unverifiedOutcomes.n).toBeGreaterThanOrEqual(3);
    store.close();
  });
});
