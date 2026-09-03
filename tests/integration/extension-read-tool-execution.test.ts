/**
 * §18 regression: extension tools declaring sideEffect 'read' (the bundled
 * web_search tool) must execute through the extension handler — never the
 * core read-only executor, which knows only core tools.
 *
 * Observed live (provider run run_3871d752a07144d6b7cdf72810f783fb): every
 * preparation round died with "Tool web_search is not read-only." — both
 * rounds were left 'running' with zero round outcomes, every delegate
 * stayed 'not_started', and the run failed twice at the same call. The
 * operator had to keep nudging/resuming because nothing ever committed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { createCoreExtensionRegistry } from '../../packages/extensions/src/index.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';

/** Emits one mixed batch — an extension read (web_search) plus two CORE
 * reads (search_sources, read_research_bank) — on the first preparation
 * opportunity, then delegates to the deterministic preparation script. */
class WebSearchEmittingProvider implements ProviderAdapter {
  readonly id = 'web-search-emitting';
  private emitted = false;
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    if (!this.emitted && (input.reason === 'preparation_research' || input.reason === 'preparation_finalize')) {
      this.emitted = true;
      // §prep-verify: the mixed read batch also stages the research bank
      // (round-0 slot) so the delegate can still reach its own
      // end_preparation and verify — a round that ends without it is no
      // longer auto-closed into readiness.
      return {
        content: '',
        toolCalls: [
          { id: 'call_ws_regression_1', name: 'web_search', arguments: { query: 'synthetic regression query' } },
          { id: 'call_ws_regression_2', name: 'search_sources', arguments: { query: 'synthetic corpus query', max_results: 3 } },
          { id: 'call_ws_regression_3', name: 'read_research_bank', arguments: { revision: 'latest' } },
          { id: 'call_ws_regression_4', name: 'write_research_bank', arguments: { content: 'Research on preventing an arms race in outer space: the Outer Space Treaty requires transparency and verification measures for satellites and orbital activities. New weaponization risks demand confidence-building measures, cooperative monitoring of space debris, and notification protocols between member states.', expected_revision: 0 } },
        ],
        rawRequest: { adapter: 'web-search-emitting' },
        rawResponse: { tool: 'mixed_read_batch' },
        usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 },
        finishReason: 'tool_calls',
        providerRequestId: 'mock_ws_regression',
      };
    }
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

afterEach(() => {
  delete process.env.EXA_API_KEY;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('§18: extension read-side tools execute through the extension handler', () => {
  it('a preparation web_search call completes and preparation finishes instead of failing the run', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      results: [{ title: 'Synthetic source', url: 'https://example.test/source', publishedDate: '2025-01-01T00:00:00Z', highlights: ['synthetic highlight'], text: 'Synthetic page text' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    process.env.EXA_API_KEY = 'sk-exa';

    const root = mkdtempSync(join(tmpdir(), 'mun-ext-read-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new WebSearchEmittingProvider(new DeterministicMockAdapter('happy_path'));
    const registry = createCoreExtensionRegistry();
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
      extensions: registry,
      engineFactory: () => new SimulationEngine(store, provider, undefined, undefined, registry),
    });
    const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', mode: 'mock', mockProfile: 'happy_path', seed: 'ext-read-regression' });
    for (let guard = 0; guard < 40; guard += 1) {
      if (app.getRun(run.id).status === 'completed') break;
      app.applyControl(run.id, 'start_auto', 'boundary');
      await app.coordinator.waitForIdle(run.id);
      const view = app.getRun(run.id);
      if (view.status !== 'paused') break;
      if (view.phase === 'preparation_review') {
        const overview = app.store.preparation.overview(run.id);
        const settled = new Set(['ready', 'incomplete_budget_exhausted', 'accepted_incomplete', 'validation_flagged', 'blocked_provider', 'paused', 'coverage_met', 'prepared']);
        const notReady = overview.delegates.filter((d) => d.status !== 'ready' && d.status !== 'accepted_incomplete');
        if (notReady.some((d) => !settled.has(d.status))) break;
        for (const d of notReady) app.store.preparation.setDelegateStatus(run.id, d.delegateId, 'accepted_incomplete', null);
        app.store.preparation.queueIntervention({ runId: run.id, delegateId: null, kind: 'continue', commandId: `ext-approve-${guard}` });
      } else if (view.phase === 'session_hold') {
        const st = app.store.state(run.id) as { scheduleCursor?: number; scheduledSession?: { instanceId: string | null } | null };
        const sched = app.store.scenario(run.id).conferenceSchedule.sessions;
        const tg = { expectedStepSeq: view.stepSeq, expectedPhase: view.phase, expectedActiveBranchId: view.activeBranchId ?? '', expectedScheduledSessionInstanceId: st.scheduledSession?.instanceId ?? null };
        if ((st.scheduleCursor ?? 0) >= sched.length) app.timeline.complete(run.id, tg); else app.timeline.continue(run.id, tg);
      } else break;
    }

    // The run survived the web_search call and reached the operator review.
    const row = store.db.prepare('SELECT status, error FROM runs WHERE id=?').get(run.id) as { status: string; error: string | null };
    expect(row.status).not.toBe('failed');
    expect(row.error).toBeNull();

    // The web_search call executed through the extension handler...
    const call = store.db.prepare("SELECT status, result_json FROM tool_calls WHERE run_id=? AND name='web_search'").get(run.id) as { status: string; result_json: string } | undefined;
    expect(call).toBeDefined();
    expect(call!.status).toBe('completed');
    const result = JSON.parse(call!.result_json) as { ok: boolean; data?: { results?: Array<{ title: string }> } };
    expect(result.ok).toBe(true);
    expect(result.data?.results?.[0]?.title).toBe('Synthetic source');

    // Core reads in the SAME batch must still run through the core executor
    // (registry catalogs include core tools, but they have no extension
    // handler — routing them to the extension handler broke every corpus
    // read in the live run).
    for (const name of ['search_sources', 'read_research_bank']) {
      const coreCall = store.db.prepare('SELECT status, result_json FROM tool_calls WHERE run_id=? AND name=?').get(run.id, name) as { status: string; result_json: string } | undefined;
      expect(coreCall).toBeDefined();
      expect(coreCall!.status).toBe('completed');
      const coreResult = JSON.parse(coreCall!.result_json) as { ok: boolean };
      expect(coreResult.ok).toBe(true);
    }

    // ... and the deterministic script then finished preparation normally:
    // every delegate is prepared and the round committed its outcomes. The
    // first delegate's initial opportunity was consumed by the mixed
    // web_search batch above, so it completes one round later — completion
    // order is not a contract, only the set of prepared delegates.
    const preparedIds = store.state(run.id).prepared as string[];
    const rosterIds = store.delegates(run.id).map((delegate) => delegate.id);
    expect([...preparedIds].sort()).toEqual([...rosterIds].sort());
    const rounds = store.db.prepare('SELECT status, completed_at FROM preparation_rounds WHERE run_id=?').all(run.id) as Array<{ status: string; completed_at: string | null }>;
    expect(rounds.length).toBeGreaterThan(0);
    expect(rounds.every((round) => round.status === 'completed' && round.completed_at !== null)).toBe(true);
    const outcomes = store.db.prepare('SELECT COUNT(*) AS n FROM preparation_round_outcomes WHERE run_id=?').get(run.id) as { n: number };
    expect(outcomes.n).toBeGreaterThan(0);
    store.close();
  });
});
/**
 * §prep regression: staged memory writes must survive safe resolutions and
 * allowance exhaustion. Observed live (provider run run_66179a40...): a
 * delegate staged conference notes at revision 1 ("staged":true returned to
 * the model), then a later batch failure ended the opportunity in a SAFE
 * resolution that returned memoryWrites: [] — the notes silently vanished,
 * end_preparation kept rejecting, and the delegate burned its whole
 * allowance redoing the same work (incomplete_budget_exhausted). The same
 * loss happened when an activity hit the continuation cap (budgetExhausted).
 * NOTE: the staged write here is a NOTEBOOK write — a research write ends
 * the activity through the researchStaged shortcut, so it would never be
 * dropped and the test would not discriminate.
 */
const notesContent = '# Regression notes\n\nSubstantive conference notes for the staged-write retention regression test, containing enough code points to satisfy the notebook requirement.';

// §prep-verify: the drop delegate must still be able to verify with its
// own end_preparation — the script below completes the artifacts with
// vocabulary shared with notesContent so the semantic screen stays quiet.
const DROP_RESEARCH = 'Substantive regression research for the staged-write retention test: conference notes must survive safe resolutions and budget settlements without losing staged revisions. The regression test records notebook revision one across the settlement paths and requires enough code points to satisfy the notebook requirement.';

const DROP_PAPER = {
  expected_revision: 0,
  title: 'Staged Write Retention',
  topic: 'Substantive regression coverage for the staged-write retention test in conference notebooks.',
  preambulatory_clauses: ['Noting that the staged-write retention regression test requires substantive conference notes with enough code points to satisfy the notebook requirement,'],
  operative_clauses: [
    'Calls for the conference notebook to retain its staged revision across safe resolutions and budget settlements in the regression test,',
    'Requests that the substantive research record and the position paper share salient vocabulary with the conference notes so the semantic readiness screen stays quiet,',
  ],
};


const callFor = (input: ProviderCallInput, name: string, args: Record<string, unknown>): ProviderCallResult => ({
  content: '', toolCalls: [{ id: `call_${input.continuation}_${name}`, name, arguments: args }],
  rawRequest: { adapter: 'staged-write-drop' }, rawResponse: { tool: name },
  usage: { inputTokens: 100, outputTokens: 40, cachedTokens: 0 }, finishReason: 'tool_calls', providerRequestId: `mock_${input.continuation}`,
});

/** First delegate: stage a notebook write, then force the settlement under
 * test ('safe' = two consecutive invalid batches; 'budget' = burn the
 * continuation allowance on valid reads). The script then completes the
 * artifacts and the delegate verifies with its OWN end_preparation —
 * §prep-verify: a round that ends without it is an unverified round, never
 * a close. Other delegates follow the deterministic script. The per-
 * delegate stage counter (not input.continuation, which restarts on
 * fresh revision allowances) drives the script. */
class StagedWriteDropProvider implements ProviderAdapter {
  readonly id = 'staged-write-drop';
  private readonly stage = new Map<string, number>();
  constructor(private readonly inner: ProviderAdapter, private readonly mode: 'safe' | 'budget') {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const target = input.delegateId.endsWith('_0001');
    if (target && (input.reason === 'preparation_research' || input.reason === 'preparation_finalize')) {
      const n = this.stage.get(input.delegateId) ?? 0;
      this.stage.set(input.delegateId, n + 1);
      if (this.mode === 'safe') {
        // 0: staged notes. 1-2: two invalid writes (correction, then the
        // safe exit with the staged notes pending). Then research, paper,
        // and the delegate's own end_preparation.
        if (n === 0) return callFor(input, 'write_conference_notes', { content: notesContent, expected_revision: 0 });
        if (n === 1 || n === 2) return callFor(input, 'write_research_bank', { content: 12345 });
        if (n === 3) return callFor(input, 'write_research_bank', { content: DROP_RESEARCH, expected_revision: 0 });
        if (n === 4) return callFor(input, 'write_position_paper', DROP_PAPER);
        return callFor(input, 'end_preparation', { outcome: 'complete' });
      }
      // budget: 0: staged notes. 1-15: valid reads burn the allowance (the
      // settlement under test). Then research, paper, and verification.
      if (n === 0) return callFor(input, 'write_conference_notes', { content: notesContent, expected_revision: 0 });
      if (n >= 1 && n <= 15) return callFor(input, 'read_research_bank', { revision: 'latest' });
      if (n === 16) return callFor(input, 'write_research_bank', { content: DROP_RESEARCH, expected_revision: 0 });
      if (n === 17) return callFor(input, 'write_position_paper', DROP_PAPER);
      return callFor(input, 'end_preparation', { outcome: 'complete' });
    }
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function runWithDropProvider(mode: 'safe' | 'budget'): Promise<{ store: HarnessDatabase; runId: string; delegateId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-drop-' + mode + '-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new StagedWriteDropProvider(new DeterministicMockAdapter('happy_path'), mode);
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    engineFactory: () => new SimulationEngine(store, provider),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'drop-' + mode });
  for (let guard = 0; guard < 40; guard += 1) {
      if (app.getRun(run.id).status === 'completed') break;
      app.applyControl(run.id, 'start_auto', 'boundary');
      await app.coordinator.waitForIdle(run.id);
      const view = app.getRun(run.id);
      if (view.status !== 'paused') break;
      if (view.phase === 'preparation_review') {
        const overview = app.store.preparation.overview(run.id);
        const settled = new Set(['ready', 'incomplete_budget_exhausted', 'accepted_incomplete', 'validation_flagged', 'blocked_provider', 'paused', 'coverage_met', 'prepared']);
        const notReady = overview.delegates.filter((d) => d.status !== 'ready' && d.status !== 'accepted_incomplete');
        if (notReady.some((d) => !settled.has(d.status))) break;
        for (const d of notReady) app.store.preparation.setDelegateStatus(run.id, d.delegateId, 'accepted_incomplete', null);
        app.store.preparation.queueIntervention({ runId: run.id, delegateId: null, kind: 'continue', commandId: `ext-approve-${guard}` });
      } else if (view.phase === 'session_hold') {
        const st = app.store.state(run.id) as { scheduleCursor?: number; scheduledSession?: { instanceId: string | null } | null };
        const sched = app.store.scenario(run.id).conferenceSchedule.sessions;
        const tg = { expectedStepSeq: view.stepSeq, expectedPhase: view.phase, expectedActiveBranchId: view.activeBranchId ?? '', expectedScheduledSessionInstanceId: st.scheduledSession?.instanceId ?? null };
        if ((st.scheduleCursor ?? 0) >= sched.length) app.timeline.complete(run.id, tg); else app.timeline.continue(run.id, tg);
      } else break;
    }
  const delegateId = (store.delegates(run.id).find((delegate) => delegate.id.endsWith('_0001')) as { id: string }).id;
  return { store, runId: run.id, delegateId };
}

describe('§prep: staged memory writes survive safe and budget settlements', () => {
  it('keeps a staged notebook write across a safe resolution', async () => {
    const { store, runId, delegateId } = await runWithDropProvider('safe');
    const revisions = store.db.prepare('SELECT MAX(revision) AS r FROM notebook_revisions WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as { r: number };
    // The committed revision must match the tool result the model saw
    // ("staged":true, revision 1) — otherwise end_preparation keeps
    // rejecting committed notes and the delegate loops until exhausted.
    expect(revisions.r).toBeGreaterThanOrEqual(1);
    expect(store.state(runId).prepared).toContain(delegateId);
    const row = store.db.prepare('SELECT status, error FROM runs WHERE id=?').get(runId) as { status: string; error: string | null };
    expect(row.status).not.toBe('failed');
    expect(row.error).toBeNull();
    store.close();
  });

  it('keeps a staged notebook write when the continuation allowance is exhausted', async () => {
    const { store, runId, delegateId } = await runWithDropProvider('budget');
    const revisions = store.db.prepare('SELECT MAX(revision) AS r FROM notebook_revisions WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as { r: number };
    expect(revisions.r).toBeGreaterThanOrEqual(1);
    const row = store.db.prepare('SELECT status, error FROM runs WHERE id=?').get(runId) as { status: string; error: string | null };
    expect(row.status).not.toBe('failed');
    expect(row.error).toBeNull();
    store.close();
  });
});
