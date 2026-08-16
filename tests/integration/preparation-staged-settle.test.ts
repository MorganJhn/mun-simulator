/**
 * §73/§prep-verify regressions: staged writes survive every settlement, and
 * a preparation delegate is only ever marked complete through its OWN
 * end_preparation (verify completion) call.
 *
 * The §73 stall loop observed live (run_5755bf0b68224ff2a6e2ed69f2ef1a55):
 * end_preparation was rejected while conference notes were empty, so the
 * delegate staged write_conference_notes (result: staged revision 1) — but
 * the NEXT read_conference_notes returned the stale committed state
 * (revision 0, empty). The model concluded its write was lost, rewrote the
 * notes, and was refused with duplicate_mutation because its own pending
 * staged write blocks the dedupe. The opportunity then settled via the safe
 * exit.
 *
 * Fixes under test:
 *   1. reads overlay this opportunity's pending staged writes
 *   2. an identical rewrite of one's own pending write is confirmed
 *      idempotently instead of rejected
 *   3. §prep-verify: a safe/allowance settle with complete artifacts does
 *      NOT close the delegate 'ready' — completion requires the delegate's
 *      own end_preparation call. The round is recorded unverified
 *      (preparation.unverified_round) and the delegate keeps working with a
 *      fresh revision allowance (context-bounded) until it verifies.
 *      (Observed live: two delegates marked complete with zero
 *      end_preparation calls because the safe exit auto-closed them.)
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

const NOTES = 'Opening strategy: lead with prior informed consent and capacity building for importing states; propose testing standards and a registry in the first session; coordinate with exporter bloc members on enforcement cooperation and Basel amendments.';

const RESEARCH = 'The Global Waste Trade committee must regulate plastic waste exports to non-OECD countries through prior informed consent, capacity building, and enforcement cooperation. Importing states need testing standards and registry support while exporting states must track shipments. Basel Convention amendments and regional instruments such as the Bamako Convention guide the negotiation strategy for bloc formation and merger coalitions.';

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

/** Per-delegate scripted provider: every delegate runs the same batch
 * script independently (indexed by delegateId); calls past the script emit
 * empty batches, which the loop treats as a format failure (correction, then
 * safe exit). */
class ScriptedPrepProvider implements ProviderAdapter {
  readonly id = 'scripted-prep';
  private readonly cursor = new Map<string, number>();
  constructor(private readonly script: ScriptedBatch[]) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const cursor = this.cursor.get(input.delegateId) ?? 0;
    this.cursor.set(input.delegateId, cursor + 1);
    const batch = this.script[cursor] ?? [];
    return {
      content: '',
      toolCalls: batch.map((call, index) => ({ id: 'call_scripted_' + input.delegateId + '_' + cursor + '_' + index, ...call })),
      rawRequest: { adapter: 'scripted-prep' },
      rawResponse: { script: cursor },
      usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 },
      finishReason: batch.length ? 'tool_calls' : 'stop',
      providerRequestId: 'scripted_' + input.delegateId + '_' + cursor,
    };
  }
  countTokens(): Promise<{ tokens: number; method: TokenCountMethod }> { return Promise.resolve({ tokens: 0, method: 'byte_estimated' }); }
  probe(): Promise<Record<string, unknown>> { return Promise.resolve({}); }
}

const writeNotes = (content: string, expectedRevision: number): ScriptedCall => ({ name: 'write_conference_notes', arguments: { content, expected_revision: expectedRevision } });
const writeResearch = (content: string, expectedRevision: number): ScriptedCall => ({ name: 'write_research_bank', arguments: { content, expected_revision: expectedRevision } });
const readNotes: ScriptedCall = { name: 'read_conference_notes', arguments: { revision: 'latest' } };
const verify: ScriptedCall = { name: 'end_preparation', arguments: { outcome: 'complete' } };

async function rigScripted(script: ScriptedBatch[], limits: { preparationContinuations: number }) {
  const root = mkdtempSync(join(tmpdir(), 'mun-staged-settle-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new ScriptedPrepProvider(script);
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', mode: 'mock', mockProfile: 'happy_path', seed: 'staged-settle-' + Math.random().toString(36).slice(2, 8), limits: { ...limits, preparationGeneratedTokens: 48_000 } });
  const engine = new SimulationEngine(store, provider);
  return { store, engine, runId: run.id };
}

async function runScripted(script: ScriptedBatch[], limits: { preparationContinuations: number }) {
  const rigged = await rigScripted(script, limits);
  // Runs start paused at 'preparation' and pause after every committed
  // round — the driver keys on the PHASE (preparation_review hold), not
  // the status, exactly like the other prep integration drivers.
  let view = rigged.store.getRun(rigged.runId)!;
  let guard = 0;
  for (;;) {
    view = rigged.store.getRun(rigged.runId)!;
    if (view.status === 'completed' || view.status === 'failed') break;
    if (view.phase === 'preparation_review' && view.status === 'paused') break;
    await leasedAdvance(rigged.store, rigged.engine, rigged.runId);
    guard += 1;
    if (guard > 60) throw new Error('Run did not settle within the step guard.');
  }
  return { store: rigged.store, run: rigged.store.getRun(rigged.runId)!, runId: rigged.runId };
}

describe('§73/§prep-verify: staged writes stay visible and settle honestly', () => {
  it('a read after a staged notes write shows the staged content and revision', async () => {
    // Round 1: staged notes + read (staged overlay) + research terminal.
    // Round 2: paper (allowance edge — unverified, NOT closed).
    // Round 3: the delegate itself verifies with end_preparation.
    const { store, run, runId } = await runScripted([
      [writeNotes(NOTES, 0)],
      [readNotes],
      [writeResearch(RESEARCH, 0)],
      [{ name: 'write_position_paper', arguments: PAPER }],
      [verify],
    ], { preparationContinuations: 4 });

    expect(run.status).not.toBe('failed');
    // Mock mode auto-approves the operator review, so the run may already
    // have moved past it; either way preparation settled cleanly.
    expect(['preparation_review', 'conference_reset'].includes(run.phase)).toBe(true);

    const row = store.db.prepare("SELECT result_json FROM tool_calls WHERE run_id=? AND name='read_conference_notes'").get(runId) as { result_json: string } | undefined;
    expect(row).toBeDefined();
    const result = JSON.parse(row!.result_json) as { ok: boolean; data?: { revision: number; content: string; stagedPending: boolean } };
    expect(result.ok).toBe(true);
    expect(result.data?.revision).toBe(1);
    expect(result.data?.content).toBe(NOTES);
    expect(result.data?.stagedPending).toBe(true);

    // The staged write still commits at the round decision — the delegate's
    // work is never silently erased, even on an allowance-exhausted round.
    const notes = store.db.prepare('SELECT revision, content FROM notebook_revisions WHERE run_id=? AND revision=1').all(runId) as Array<{ revision: number; content: string }>;
    expect(notes.length).toBe(3);
    for (const note of notes) expect(note.content).toBe(NOTES);

    // §prep-verify: the allowance-edge settle after the paper was an
    // unverified round, and completion came only from the delegate's own
    // end_preparation — never a forced close.
    const states = store.db.prepare('SELECT status FROM preparation_delegate_states WHERE run_id=?').all(runId) as Array<{ status: string }>;
    expect(states.every((state) => state.status === 'ready')).toBe(true);
    const events = store.db.prepare("SELECT type FROM trace_events WHERE run_id=? AND type IN ('preparation.delegate_closed','preparation.forced_closed','preparation.unverified_round')").all(runId) as Array<{ type: string }>;
    expect(events.filter((event) => event.type === 'preparation.delegate_closed').length).toBe(3);
    expect(events.filter((event) => event.type === 'preparation.unverified_round').length).toBe(3);
    expect(events.some((event) => event.type === 'preparation.forced_closed')).toBe(false);
  });

  it('an identical rewrite of the pending staged write is confirmed idempotently', async () => {
    const { store, run, runId } = await runScripted([
      [writeNotes(NOTES, 0)],
      [writeNotes(NOTES, 1)],
      [writeResearch(RESEARCH, 0)],
      [{ name: 'write_position_paper', arguments: PAPER }],
      [verify],
    ], { preparationContinuations: 4 });

    expect(run.status).not.toBe('failed');

    // Three delegates run in parallel, so pick ONE delegate's two writes
    // (attributed through the invocation join) and assert the pair.
    const rows = store.db.prepare("SELECT t.result_json, i.delegate_id FROM tool_calls t JOIN invocations i ON i.id=t.invocation_id WHERE t.run_id=? AND t.name='write_conference_notes' ORDER BY t.created_at").all(runId) as Array<{ result_json: string; delegate_id: string }>;
    const byDelegate = new Map<string, Array<{ result_json: string }>>();
    for (const row of rows) byDelegate.set(row.delegate_id, [...(byDelegate.get(row.delegate_id) ?? []), row]);
    const pair = [...byDelegate.values()].find((list) => list.length >= 2);
    expect(pair).toBeDefined();
    const first = JSON.parse(pair![0]!.result_json) as { ok: boolean; data?: { revision: number } };
    const second = JSON.parse(pair![1]!.result_json) as { ok: boolean; data?: { revision: number; alreadyPending?: boolean } };
    expect(first.ok).toBe(true);
    expect(first.data?.revision).toBe(1);
    expect(second.ok).toBe(true);
    expect(second.data?.alreadyPending).toBe(true);
    expect(second.data?.revision).toBe(1);

    const states = store.db.prepare('SELECT status FROM preparation_delegate_states WHERE run_id=?').all(runId) as Array<{ status: string }>;
    expect(states.every((state) => state.status === 'ready')).toBe(true);
  });

  it('a safe settle with complete artifacts does NOT record the delegate ready — it keeps working until it verifies', async () => {
    const { store, engine, runId } = await rigScripted([
      // Round 1: the research write fixes the round (research terminal).
      [writeResearch(RESEARCH, 0)],
      // Round 2: paper + notes staged together…
      [{ name: 'write_position_paper', arguments: PAPER }, writeNotes(NOTES, 0)],
      // …then two failing mutations force the safe exit (correction already
      // used) — the delegate never calls end_preparation in that round,
      // exactly the observed live stall.
      [writeResearch('retry content one', 99)],
      [writeResearch('retry content two', 99)],
      // Round 3: the delegate verifies with its own end_preparation.
      [verify],
    ], { preparationContinuations: 16 });

    // Round 1: research.
    await leasedAdvance(store, engine, runId);
    // Round 2: paper+notes staged, then the safe exit. The artifacts are
    // COMPLETE — but the delegate never called end_preparation, so it must
    // NOT be marked ready and must NOT be closed in any way.
    await leasedAdvance(store, engine, runId);
    const afterSafe = store.state(runId) as { prepared: string[] };
    expect(afterSafe.prepared).toEqual([]);
    const states = store.db.prepare('SELECT delegate_id, status, current_task FROM preparation_delegate_states WHERE run_id=?').all(runId) as Array<{ delegate_id: string; status: string; current_task: string | null }>;
    expect(states.length).toBe(3);
    for (const state of states) expect(state.status).toBe('validation_flagged');
    const runRow = store.db.prepare('SELECT error FROM runs WHERE id=?').get(runId) as { error: string | null };
    expect(runRow.error).toBeNull();
    const closed = store.db.prepare("SELECT type FROM trace_events WHERE run_id=? AND type IN ('preparation.delegate_closed','preparation.forced_closed')").all(runId) as Array<{ type: string }>;
    expect(closed.length).toBe(0);

    // Round 3: each delegate verifies with its own end_preparation call and
    // closes cleanly.
    await leasedAdvance(store, engine, runId);
    const done = store.getRun(runId)!;
    expect(done.status).not.toBe('failed');
    expect(done.phase).toBe('preparation_review');
    const finalStates = store.db.prepare('SELECT delegate_id, status, activity_state FROM preparation_delegate_states WHERE run_id=?').all(runId) as Array<{ delegate_id: string; status: string; activity_state: string }>;
    expect(finalStates.length).toBe(3);
    for (const state of finalStates) expect(state.status).toBe('ready');
    expect(finalStates.every((state) => state.activity_state === 'idle')).toBe(true);

    // The staged notes committed at the round decision with revision 1
    // (the conference reset later adds fresh empty notebook rows).
    const notes = store.db.prepare('SELECT delegate_id, revision, content FROM notebook_revisions WHERE run_id=? AND revision=1').all(runId) as Array<{ delegate_id: string; revision: number; content: string }>;
    expect(notes.length).toBe(3);
    for (const note of notes) { expect(note.revision).toBe(1); expect(note.content).toBe(NOTES); }

    // The event record says delegate_closed (only after verification),
    // never forced_closed.
    const events = store.db.prepare("SELECT type FROM trace_events WHERE run_id=? AND type IN ('preparation.delegate_closed','preparation.forced_closed','preparation.unverified_round')").all(runId) as Array<{ type: string }>;
    expect(events.filter((event) => event.type === 'preparation.delegate_closed').length).toBe(3);
    expect(events.filter((event) => event.type === 'preparation.unverified_round').length).toBe(3);
    expect(events.some((event) => event.type === 'preparation.forced_closed')).toBe(false);
  });

  it('an allowance-exhausted settle with complete artifacts does NOT record the delegate ready', async () => {
    const { store, run, runId } = await runScripted([
      // Round 1: research write fixes the round.
      [writeResearch(RESEARCH, 0)],
      // Round 2: paper + notes staged, then the delegate keeps making
      // SUCCESSFUL (empty) turns until the continuation allowance runs
      // out — no failure ever triggers the safe exit (observed live:
      // research rev 5, paper rev 5, notes rev 2, status still
      // incomplete_budget_exhausted). The round ends unverified.
      [{ name: 'write_position_paper', arguments: PAPER }, writeNotes(NOTES, 0)],
      [],
      [],
      // Round 3: the delegate verifies with its own end_preparation.
      [verify],
    ], { preparationContinuations: 4 });

    expect(run.status).not.toBe('failed');
    expect(['preparation_review', 'conference_reset'].includes(run.phase)).toBe(true);

    const states = store.db.prepare('SELECT delegate_id, status FROM preparation_delegate_states WHERE run_id=?').all(runId) as Array<{ delegate_id: string; status: string }>;
    expect(states.length).toBe(3);
    for (const state of states) expect(state.status).toBe('ready');

    const notes = store.db.prepare('SELECT delegate_id, revision, content FROM notebook_revisions WHERE run_id=? AND revision=1').all(runId) as Array<{ delegate_id: string; revision: number; content: string }>;
    expect(notes.length).toBe(3);
    for (const note of notes) expect(note.content).toBe(NOTES);

    const events = store.db.prepare("SELECT type FROM trace_events WHERE run_id=? AND type IN ('preparation.delegate_closed','preparation.forced_closed','preparation.unverified_round')").all(runId) as Array<{ type: string }>;
    expect(events.filter((event) => event.type === 'preparation.delegate_closed').length).toBe(3);
    expect(events.filter((event) => event.type === 'preparation.unverified_round').length).toBe(3);
    expect(events.some((event) => event.type === 'preparation.forced_closed')).toBe(false);
  });
});
