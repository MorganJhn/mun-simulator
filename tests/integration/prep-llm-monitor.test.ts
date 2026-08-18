/**
 * §LLM-monitor revision: the judge is advisory. A successful judge read
 * must never change token accounting, suppress operator intent, suppress
 * budget warnings, or reduce audit provenance compared with deterministic-
 * monitor mode.
 *
 * Under test (P0):
 *  - every preparation invocation selects/retains a preparationTask and
 *    charges the delegate's outputTokens exactly as deterministic mode
 *    (judge output tokens never count);
 *  - operator nudges / return_for_revision feedback are consumed and
 *    delivered whether or not a judge fires;
 *  - budget reminders are evaluated whether or not a judge fires;
 *  - a valid nudge replaces only the deterministic guidance text;
 *  - unusable/empty judge responses and judge failures fall back to
 *    deterministic guidance;
 *  - the persisted invocation payload carries the ACTUAL messages sent to
 *    the provider (monitor guidance, operator feedback, budget notices).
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

const NUDGE = 'Nudge the delegate toward deeper research on enforcement cooperation and conclude cleanly when the artifacts are substantive.';

type ScriptedCall = { name: string; arguments: Record<string, unknown> };
type ScriptedBatch = ScriptedCall[];

/** Per-delegate scripted provider that distinguishes judge calls (correlationId
 * suffix `-judge`) from delegate calls. Judge usage is intentionally LARGE so
 * any leak of judge tokens into the delegate's budget is caught. */
class LlmMonitorProvider implements ProviderAdapter {
  readonly id = 'llm-monitor';
  private readonly cursor = new Map<string, number>();
  readonly delegateInputs: Array<{ delegateId: string; continuation: number; correlationId: string; judge: boolean; messages: unknown[] }> = [];
  constructor(
    private readonly script: ScriptedBatch[],
    private readonly outputTokensPerCall: number,
    private readonly judgeMode: 'nudge' | 'empty' | 'throw',
    readonly perDelegate: Map<string, ScriptedBatch[]> = new Map(),
  ) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const judge = input.correlationId?.endsWith('-judge') ?? false;
    this.delegateInputs.push({ delegateId: input.delegateId, continuation: input.continuation, correlationId: input.correlationId ?? '', judge, messages: input.messages ?? [] });
    if (judge) {
      if (this.judgeMode === 'throw') throw new Error('judge transport failure');
      return {
        content: this.judgeMode === 'nudge' ? NUDGE : '',
        toolCalls: [],
        rawRequest: { adapter: 'llm-monitor', judge: true },
        rawResponse: {},
        usage: { inputTokens: 50, outputTokens: 5_000, cachedTokens: 0 },
        finishReason: 'stop',
        providerRequestId: 'judge_' + input.correlationId,
      };
    }
    const cursor = this.cursor.get(input.delegateId) ?? 0;
    this.cursor.set(input.delegateId, cursor + 1);
    const batch = (this.perDelegate.get(input.delegateId) ?? this.script)[cursor] ?? [];
    return {
      content: '',
      toolCalls: batch.map((call, index) => ({ id: `call_llm_${input.delegateId}_${cursor}_${index}`, ...call })),
      rawRequest: { adapter: 'llm-monitor' },
      rawResponse: { cursor },
      usage: { inputTokens: 100, outputTokens: this.outputTokensPerCall, cachedTokens: 0 },
      finishReason: batch.length ? 'tool_calls' : 'stop',
      providerRequestId: 'delegate_' + input.delegateId + '_' + cursor,
    };
  }
  countTokens(_input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    return Promise.resolve({ tokens: 0, method: 'byte_estimated' });
  }
  probe(): Promise<Record<string, unknown>> { return Promise.resolve({}); }
}

async function rig(seed: string, provider: ProviderAdapter, limits: { preparationContinuations: number; preparationGeneratedTokens: number }) {
  const root = mkdtempSync(join(tmpdir(), 'mun-llm-monitor-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed, limits });
  // §LLM-monitor: enable llm mode with a token-delta trigger that fires from
  // the first used token onward (the rule itself never fires at 0 used).
  store.setSetting('monitor.mode', 'llm', new Date().toISOString());
  store.setSetting('monitor.trigger.every-tokens', '1000', new Date().toISOString());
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
    if (guard > 60) throw new Error('Run did not settle within the step guard.');
  }
}

function delegateIds(store: HarnessDatabase, runId: string): string[] {
  return store.delegates(runId).map((d) => d.id);
}

function segments(store: HarnessDatabase, runId: string, delegateId: string, channel: string): Array<{ invocationId: string | null; ordinal: number; content: string }> {
  return store.db.prepare('SELECT invocation_id AS invocationId, ordinal, content FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel=? ORDER BY seq').all(runId, delegateId, channel) as Array<{ invocationId: string | null; ordinal: number; content: string }>;
}

function lifecycleTokens(store: HarnessDatabase, runId: string, delegateId: string): number[] {
  return segments(store, runId, delegateId, 'lifecycle')
    .filter((s) => s.content.startsWith('mm.read.tokens='))
    .map((s) => Number(/tokens=(\d+)/.exec(s.content)?.[1] ?? NaN));
}

/** The persisted invocation payload for a provider input (judge calls carry
 * their own correlationId and are excluded). */
function persistedPayload(store: HarnessDatabase, input: { correlationId: string }): { messages: Array<{ role: string; content: string }> } {
  const row = store.db.prepare('SELECT payload_json AS p FROM invocations WHERE id=?').get(input.correlationId) as { p: string } | undefined;
  if (!row) throw new Error(`No persisted invocation payload for ${input.correlationId}`);
  return JSON.parse(row.p) as { messages: Array<{ role: string; content: string }> };
}

const successScript: ScriptedBatch[] = [
  [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
  [{ name: 'write_position_paper', arguments: PAPER }, { name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
  [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
];

const fourRoundScript: ScriptedBatch[] = [
  [{ name: 'write_research_bank', arguments: { content: RESEARCH, expected_revision: 0 } }],
  [{ name: 'write_position_paper', arguments: PAPER }],
  [{ name: 'write_conference_notes', arguments: { content: NOTES, expected_revision: 0 } }],
  [{ name: 'end_preparation', arguments: { outcome: 'complete' } }],
];

describe('§LLM-monitor: judge reads never change accounting, operator intent, budget notices, or provenance', () => {
  it('charges the delegate outputTokens on judge-triggered invocations exactly as deterministic mode', async () => {
    const provider = new LlmMonitorProvider(successScript, 4_000, 'nudge');
    const { store, engine, runId } = await rig('llm-accounting-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 48_000 });
    await driveUntilPaused(store, engine, runId);

    for (const delegateId of delegateIds(store, runId)) {
      const overview = store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateId)!;
      // 3 delegate rounds × 4000 — judge calls (5000 output tokens each) never count.
      expect(overview.generatedTokensUsed).toBe(12_000);
      // Per-task accounting stays authoritative: the sum equals the delegate total.
      const perTask = overview.tasks.map((t) => t.generatedTokens).reduce((a, b) => a + b, 0);
      expect(perTask).toBe(overview.generatedTokensUsed);
      // Judge fired on rounds 2 and 3 (round 1 starts at 0 used); reads advance.
      const reads = lifecycleTokens(store, runId, delegateId);
      expect(reads).toEqual([4_000, 8_000]);
      const monitorLines = segments(store, runId, delegateId, 'scheduler').filter((s) => s.content.startsWith('Monitor: '));
      expect(monitorLines).toHaveLength(2);
      // The nudge replaced the deterministic focus text on judge rounds, and
      // every judge round still carried a monitor line.
      const delegateInputs = provider.delegateInputs.filter((i) => i.delegateId === delegateId && !i.judge);
      const withNudge = delegateInputs.filter((i) => JSON.stringify(i.messages).includes(NUDGE));
      expect(withNudge).toHaveLength(2);
      const firstRound = delegateInputs[0]!;
      expect(JSON.stringify(firstRound.messages)).toContain('focus this opportunity on');
      for (const input of withNudge) expect(JSON.stringify(input.messages)).not.toContain('focus this opportunity on');
    }
    store.close();
  });

  it('delivers an operator nudge in the same invocation as a judge read and persists it in the payload', async () => {
    const provider = new LlmMonitorProvider(successScript, 4_000, 'nudge');
    const { store, engine, runId } = await rig('llm-nudge-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 48_000 });
    const target = delegateIds(store, runId)[0]!;
    // Queue the nudge after the target's first round so it lands on a
    // judge-triggered invocation (round 2: used = 4000 ≥ trigger).
    let guard = 0;
    for (;;) {
      const round = store.db.prepare('SELECT SUM(opportunity_count) AS n FROM preparation_task_states WHERE run_id=? AND delegate_id=?').get(runId, target) as { n: number };
      if ((round.n ?? 0) >= 1) break;
      await leasedAdvance(store, engine, runId);
      guard += 1;
      if (guard > 60) throw new Error('Target never completed its first round.');
    }
    store.preparation.queueIntervention({ runId, delegateId: target, kind: 'nudge', text: 'Emphasize the enforcement cooperation angle in the paper.', commandId: 'nudge-llm-1' });
    await driveUntilPaused(store, engine, runId);

    const consumed = store.db.prepare("SELECT status FROM preparation_interventions WHERE command_id='nudge-llm-1'").get() as { status: string };
    expect(consumed.status).toBe('consumed');
    // The judge-fired invocation that consumed the nudge carried BOTH the
    // operator line and the judge nudge, and the persisted payload matches.
    const judgeInputs = provider.delegateInputs.filter((i) => i.delegateId === target && !i.judge);
    const withOperator = judgeInputs.filter((i) => JSON.stringify(i.messages).includes('Operator nudge: Emphasize the enforcement cooperation angle in the paper.'));
    expect(withOperator.length).toBeGreaterThanOrEqual(1);
    const judgeRounds = provider.delegateInputs.filter((i) => i.delegateId === target && !i.judge && JSON.stringify(i.messages).includes(NUDGE));
    const combined = judgeRounds.find((i) => JSON.stringify(i.messages).includes('Operator nudge: Emphasize the enforcement cooperation angle in the paper.'));
    expect(combined).toBeDefined();
    for (const input of withOperator) {
      const persisted = persistedPayload(store, input);
      expect(JSON.stringify(persisted.messages)).toBe(JSON.stringify(input.messages));
    }
    store.close();
  });

  it('delivers return_for_revision feedback on a judge-triggered invocation', async () => {
    const provider = new LlmMonitorProvider(successScript, 4_000, 'nudge');
    const { store, engine, runId } = await rig('llm-revision-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 48_000 });
    const target = delegateIds(store, runId)[0]!;
    let guard = 0;
    for (;;) {
      const round = store.db.prepare('SELECT SUM(opportunity_count) AS n FROM preparation_task_states WHERE run_id=? AND delegate_id=?').get(runId, target) as { n: number };
      if ((round.n ?? 0) >= 1) break;
      await leasedAdvance(store, engine, runId);
      guard += 1;
      if (guard > 60) throw new Error('Target never completed its first round.');
    }
    store.preparation.queueIntervention({ runId, delegateId: target, kind: 'return_for_revision', task: 'position_paper', text: 'The paper needs concrete verification mechanisms.', commandId: 'return-llm-1' });
    await driveUntilPaused(store, engine, runId);

    const consumed = store.db.prepare("SELECT status FROM preparation_interventions WHERE command_id='return-llm-1'").get() as { status: string };
    expect(consumed.status).toBe('consumed');
    const judgeInputs = provider.delegateInputs.filter((i) => i.delegateId === target && !i.judge);
    const withFeedback = judgeInputs.filter((i) => JSON.stringify(i.messages).includes('Operator revision feedback: The paper needs concrete verification mechanisms.'));
    expect(withFeedback.length).toBeGreaterThanOrEqual(1);
    const combined = withFeedback.find((i) => JSON.stringify(i.messages).includes(NUDGE));
    expect(combined).toBeDefined();
    for (const input of withFeedback) {
      const persisted = persistedPayload(store, input);
      expect(JSON.stringify(persisted.messages)).toBe(JSON.stringify(input.messages));
    }
    store.close();
  });

  it('evaluates budget reminders on judge-triggered invocations, once per threshold', async () => {
    const provider = new LlmMonitorProvider(fourRoundScript, 3_000, 'nudge');
    const { store, engine, runId } = await rig('llm-budget-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 12_000 });
    await driveUntilPaused(store, engine, runId);

    for (const delegateId of delegateIds(store, runId)) {
      // Round 4 starts at 9000/12000 = 75% used → only the 30%-remaining
      // reminder fires (90% not yet crossed), on a judge-triggered invocation,
      // exactly once.
      const reminders = segments(store, runId, delegateId, 'scheduler').filter((s) => s.content.startsWith('Preparation budget: '));
      expect(reminders).toEqual([{ invocationId: expect.any(String), ordinal: 0, content: 'Preparation budget: 30% remaining.' }]);
      // The reminder text reached the provider (and the persisted payload).
      const delegateInputs = provider.delegateInputs.filter((i) => i.delegateId === delegateId && !i.judge);
      const withReminder = delegateInputs.filter((i) => JSON.stringify(i.messages).includes('Preparation budget: 30% remaining of 12,000 generated tokens.'));
      expect(withReminder).toHaveLength(1);
      expect(JSON.stringify(withReminder[0]!.messages)).toContain(NUDGE); // same invocation as the judge read
      expect(persistedPayload(store, withReminder[0]!).messages).toEqual(withReminder[0]!.messages);
      // Judge read at 9000 recorded durably.
      expect(lifecycleTokens(store, runId, delegateId)).toContain(9_000);
    }
    store.close();
  });

  it('falls back to deterministic guidance on an unusable (empty) judge response but still advances the read marker', async () => {
    const provider = new LlmMonitorProvider(successScript, 4_000, 'empty');
    const { store, engine, runId } = await rig('llm-empty-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 48_000 });
    await driveUntilPaused(store, engine, runId);

    for (const delegateId of delegateIds(store, runId)) {
      const reads = lifecycleTokens(store, runId, delegateId);
      expect(reads).toEqual([4_000, 8_000]); // read marker still advances
      expect(segments(store, runId, delegateId, 'scheduler').filter((s) => s.content.startsWith('Monitor: '))).toHaveLength(0);
      // Deterministic guidance used on every round.
      const delegateInputs = provider.delegateInputs.filter((i) => i.delegateId === delegateId && !i.judge);
      for (const input of delegateInputs) expect(JSON.stringify(input.messages)).toContain('focus this opportunity on');
      // Accounting unchanged.
      expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateId)!.generatedTokensUsed).toBe(12_000);
    }
    store.close();
  });

  it('falls back to deterministic guidance on judge failure and keeps charging the delegate', async () => {
    const provider = new LlmMonitorProvider(successScript, 4_000, 'throw');
    const { store, engine, runId } = await rig('llm-throw-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 48_000 });
    await driveUntilPaused(store, engine, runId);

    for (const delegateId of delegateIds(store, runId)) {
      const failed = segments(store, runId, delegateId, 'lifecycle').filter((s) => s.content.startsWith('mm.read.failed='));
      expect(failed.length).toBeGreaterThanOrEqual(2);
      const delegateInputs = provider.delegateInputs.filter((i) => i.delegateId === delegateId && !i.judge);
      for (const input of delegateInputs) expect(JSON.stringify(input.messages)).toContain('focus this opportunity on');
      expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateId)!.generatedTokensUsed).toBe(12_000);
    }
    store.close();
  });

  it('persists the actual invocation messages sent to the provider (provenance regression)', async () => {
    const provider = new LlmMonitorProvider(successScript, 4_000, 'nudge');
    const { store, engine, runId } = await rig('llm-provenance-', provider, { preparationContinuations: 8, preparationGeneratedTokens: 48_000 });
    await driveUntilPaused(store, engine, runId);

    for (const delegateId of delegateIds(store, runId)) {
      for (const input of provider.delegateInputs.filter((i) => i.delegateId === delegateId && !i.judge)) {
        const persisted = persistedPayload(store, input);
        // Exact match: the persisted payload is the provider input, including
        // monitor guidance, operator feedback, and budget notices.
        expect(JSON.stringify(persisted.messages)).toBe(JSON.stringify(input.messages));
      }
    }
    store.close();
  });
});
