/**
 * §LLM-monitor end-to-end: ProviderInvocationService + preparation repository
 * + tool loop driven together through the engine, in llm monitor mode.
 *
 * One scripted run verifies:
 *  - the token budget increases monotonically and ends at exactly the sum of
 *    the delegate calls (judge tokens never count);
 *  - monitor triggers advance from DURABLE read points (mm.read.tokens
 *    lifecycle segments, strictly increasing);
 *  - scheduler ordinals stay collision-free per (invocation, channel);
 *  - operator interventions are not swallowed (nudge delivered mid-prep on a
 *    judge-triggered invocation, consumed durably);
 *  - budget reminders fire exactly once per threshold;
 *  - completion semantics are unchanged: every delegate that calls
 *    end_preparation verifies ready; no fabricated closes, no unverified
 *    rounds.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { LlmMonitorProvider, type ScriptedBatch } from '../fixtures/llm-monitor-provider.js';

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

describe('§LLM-monitor end-to-end: budget, durable triggers, ordinals, interventions, reminders, completion', () => {
  it('drives a full preparation run in llm monitor mode with all invariants intact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-llm-e2e-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'llm-e2e-', limits: { preparationContinuations: 8, preparationGeneratedTokens: 12_000 } });
    store.setSetting('monitor.mode', 'llm', new Date().toISOString());
    store.setSetting('monitor.trigger.every-tokens', '1000', new Date().toISOString());
    const provider = new LlmMonitorProvider(successScript, 3_000, 'nudge');
    const target = store.delegates(run.id)[0]!.id;
    // The target takes four rounds so its round 4 starts at 9000/12000 = 75%
    // (crosses the 70% threshold; 90% not yet crossed) — one reminder.
    provider.perDelegate.set(target, fourRoundScript);
    const engine = new SimulationEngine(store, provider);

    // 1) Token budget monotonicity: sample after every engine step.
    const samples: number[] = [0];
    let nudgeQueued = false;
    let guard = 0;
    for (;;) {
      const current = store.getRun(run.id);
      if (!current) throw new Error('Run disappeared.');
      if (current.status === 'completed' || current.status === 'failed') break;
      if (current.phase === 'preparation_review' && current.status === 'paused') break;
      await leasedAdvance(store, engine, run.id);
      samples.push(store.preparation.overview(run.id).delegates.find((d) => d.delegateId === target)!.generatedTokensUsed);
      // 4) Queue an operator nudge right after the target's first round so it
      // lands on a judge-triggered invocation.
      if (!nudgeQueued) {
        const round = store.db.prepare('SELECT SUM(opportunity_count) AS n FROM preparation_task_states WHERE run_id=? AND delegate_id=?').get(run.id, target) as { n: number };
        if ((round.n ?? 0) >= 1) {
          store.preparation.queueIntervention({ runId: run.id, delegateId: target, kind: 'nudge', text: 'Prioritize the verification mechanism section of the paper.', commandId: 'nudge-e2e-1' });
          nudgeQueued = true;
        }
      }
      guard += 1;
      if (guard > 80) throw new Error('Run did not settle within the step guard.');
    }

    // 1) Budget monotonic: never decreases; ends at exactly 4 × 3000 (judge
    // output tokens of 5000/read never leak into the delegate budget).
    for (let i = 1; i < samples.length; i += 1) expect(samples[i]!).toBeGreaterThanOrEqual(samples[i - 1]!);
    expect(samples.at(-1)).toBe(12_000);
    // Per-task accounting stays authoritative (sum == delegate total).
    const overview = store.preparation.overview(run.id).delegates.find((d) => d.delegateId === target)!;
    expect(overview.tasks.map((t) => t.generatedTokens).reduce((a, b) => a + b, 0)).toBe(12_000);

    // 2) Monitor triggers advance from durable read points: reads at 3000,
    // 6000, 9000 — strictly increasing and equal to usage at read time.
    const reads = store.db.prepare("SELECT content FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel='lifecycle' AND content LIKE 'mm.read.tokens=%' ORDER BY seq").all(run.id, target) as Array<{ content: string }>;
    const readTokens = reads.map((row) => Number(/tokens=(\d+)/.exec(row.content)?.[1] ?? NaN));
    expect(readTokens).toEqual([3_000, 6_000, 9_000]);

    // 3) Scheduler ordinals: no duplicate (invocation, channel, ordinal) and
    // contiguous 0..max per invocation+channel.
    const schedulerRows = store.db.prepare("SELECT invocation_id AS invocationId, ordinal FROM preparation_stream_segments WHERE run_id=? AND channel='scheduler' AND invocation_id IS NOT NULL").all(run.id) as Array<{ invocationId: string; ordinal: number }>;
    const byInvocation = new Map<string, number[]>();
    for (const row of schedulerRows) byInvocation.set(row.invocationId, [...(byInvocation.get(row.invocationId) ?? []), row.ordinal]);
    byInvocation.forEach((ordinals, invocationId) => {
      const sorted = [...ordinals].sort((a, b) => a - b);
      expect(sorted, `ordinals for ${invocationId}`).toEqual(sorted.map((_, index) => index));
    });

    // 4) Operator intervention not swallowed: consumed durably and delivered
    // on a judge-triggered invocation.
    const consumed = store.db.prepare("SELECT status FROM preparation_interventions WHERE command_id='nudge-e2e-1'").get() as { status: string };
    expect(consumed.status).toBe('consumed');
    const judgeRounds = provider.delegateInputs.filter((i) => i.delegateId === target && !i.judge && JSON.stringify(i.messages).includes('Preparation monitor: '));
    expect(judgeRounds.length).toBeGreaterThanOrEqual(1);
    const delivered = judgeRounds.find((i) => JSON.stringify(i.messages).includes('Operator nudge: Prioritize the verification mechanism section of the paper.'));
    expect(delivered).toBeDefined();

    // 5) Budget reminders fire exactly once per threshold (30% remaining at
    // 75% used; 90% never crossed).
    const reminders = store.db.prepare("SELECT content FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel='scheduler' AND content LIKE 'Preparation budget: %'").all(run.id, target) as Array<{ content: string }>;
    expect(reminders).toEqual([{ content: 'Preparation budget: 30% remaining.' }]);

    // 6) Completion semantics unchanged: every delegate verified via its own
    // end_preparation; no fabricated closes; no unverified rounds.
    const statuses = store.db.prepare('SELECT delegate_id, status FROM preparation_delegate_states WHERE run_id=?').all(run.id) as Array<{ delegate_id: string; status: string }>;
    for (const row of statuses) expect(row.status).toBe('ready');
    const events = store.events(run.id);
    expect(events.filter((e) => e.type === 'preparation.delegate_closed').length).toBe(statuses.length);
    expect(events.some((e) => e.type === 'preparation.forced_closed')).toBe(false);
    expect(events.some((e) => e.type === 'preparation.unverified_round')).toBe(false);
    const runView = store.getRun(run.id)!;
    expect(runView.phase).toBe('preparation_review');
    expect(runView.status).toBe('paused');
    store.close();
  });
});
