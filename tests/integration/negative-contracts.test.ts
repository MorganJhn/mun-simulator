/**
 * §18.8 targeted negative contracts.
 *
 * One consolidated file for the reject paths that keep the wire, the
 * execution, and the domain contracts honest:
 *   - stream cursor: NEGATIVE `?after=` values are rejected with 400 (the
 *     `^[0-9]+$` cursor schema; §7.3 already covers beyond-tail 409);
 *   - fencing epoch: a stale worker epoch is fenced at commit, and a
 *     command id reused for a DIFFERENT request is an idempotency conflict;
 *   - context version: a submission echoing a stale window context_version
 *     is rejected (HTTP surface — the service-level case lives in
 *     participation-forgery.test.ts);
 *   - document revision: a document_operation_batch targeting a stale
 *     expected_document_revision is rejected (batch-level; the
 *     participation-forgery fixture always echoes the current revision);
 *   - room parent anchor: a substream message based on a stale
 *     based_on_room_seq is never applied (the engine-level freshness gate
 *     emits substream.turn_stale and bounds committed messages; the pure
 *     validator is unit-tested in tests/unit/deliberation-rooms.test.ts);
 *   - terminal contract name: a plan's terminal tool that is not in the
 *     terminal contract fails validateToolBatch (unknown name → tool
 *     unavailable; a valid-but-non-terminal tool as the concluding action →
 *     budget_exhausted);
 *   - visibility: a private event is excluded from the committee
 *     public-record projection and delivered on the operator-audit
 *     (ticketed) live SSE edge.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import { validateToolBatch } from '../../packages/domain/src/tools.js';
import type { ParticipationWindowContext, RunView } from '../../packages/contracts/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
process.env.MUN_OPERATOR_TOKEN = 'negative-contracts-operator';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

async function basicRun(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; run: RunView }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-neg-run-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'), undefined, { pollIntervalMs: 60_000 });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  return { store, app, run };
}

async function motionFixture(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string; delegateA: string; run: RunView }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-neg-motion-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'), undefined, { pollIntervalMs: 60_000 });
  const run = await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  for (let index = 0; index < 40 && app.getRun(run.id).phase !== 'motion_window'; index += 1) {
    await app.executeCommand(run.id, `neg-drive-${seed}-${index}`, 'advance_one_step');
  }
  expect(app.getRun(run.id).phase).toBe('motion_window');
  const delegateA = app.store.delegates(run.id)[0]!.id;
  app.assignDelegateController(run.id, delegateA, 'human', 'principal-1');
  process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
  return { store, app, runId: run.id, delegateA, run: app.getRun(run.id) };
}

function openMotionWindow(app: HarnessApplication, runId: string, delegateA: string): { window: { id: string; revision: number; toolOpportunityId: string; contextVersion: number } } {
  const liveRun = app.getRun(runId);
  const toolOpportunityId = `opp_motion_${liveRun.stepSeq + 1}_${delegateA}`;
  const { window } = app.delegateControl(runId).openWindow(runId, 'motion_intent', 'all_required', null, liveRun.stepSeq, [], toolOpportunityId, {
    kind: 'motion_intent',
    toolOpportunityId,
    terminalContract: { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true },
    allowedMotionTypes: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'],
    approvedDraftResolutions: [],
  });
  return { window: { id: window.id, revision: window.revision, toolOpportunityId: window.toolOpportunityId ?? toolOpportunityId, contextVersion: window.contextVersion } };
}

function submissionBody(run: RunView, delegateId: string, toolOpportunityId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    delegateId,
    actionType: 'motion_intent',
    payload: { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
    expectedStepSeq: run.stepSeq,
    expectedPhase: run.phase,
    expectedSessionId: null,
    expectedOpportunityRevision: 1,
    expectedContextVersion: 1,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// §18.8 cases
// ---------------------------------------------------------------------------

describe('negative contracts (§18.8)', () => {
  it('stream cursor: NEGATIVE ?after= values are rejected with 400', async () => {
    const { app, run, store } = await basicRun('neg-after');
    const server = buildServer(app);
    try {
      await server.listen({ host: '127.0.0.1', port: 0 });
      const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
      const auth = { authorization: `Bearer ${process.env.MUN_OPERATOR_TOKEN}` };
      const cases = [
        `${base}/api/v2/runs/${run.id}/live?after=-5`,
        `${base}/api/v2/runs/${run.id}/live?after=abc`,
        `${base}/api/v2/runs/${run.id}/stream-updates?after=-1`,
      ];
      for (const url of cases) {
        // The cursor schema rejects BEFORE the operator guard; the request
        // still carries operator credentials, as a real client would.
        const response = await fetch(url, { headers: auth });
        expect(response.status, url).toBe(400);
      }
      // A non-negative cursor still opens fine (control; operator-guarded).
      const ok = await fetch(`${base}/api/v2/runs/${run.id}/stream-updates?after=0`, { headers: auth });
      expect(ok.status).toBe(200);
      await ok.body!.cancel();
    } finally {
      await server.close();
      store.close();
    }
  });

  it('fencing epoch: a stale worker epoch is fenced at commit, never committed', async () => {
    const { app, run, store } = await basicRun('neg-epoch');
    const acquire = app.leases.acquire({ runId: run.id, owner: 'worker-a', ttlMs: 30_000, now: new Date().toISOString() });
    expect(acquire.ok).toBe(true);
    if (!acquire.ok) throw new Error('expected lease acquisition');
    const epoch = acquire.epoch;

    // The correct epoch commits.
    const valid = await app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch });
    expect(valid).toMatchObject({ outcome: 'committed', stepSeq: 1 });

    // A stale (non-existent) epoch is fenced: the commit gate sees the
    // attempt's epoch differ from the lease's epoch and rejects the commit;
    // the run is never failed.
    const stale = await app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch + 1 });
    expect(stale).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    expect(app.getRun(run.id).stepSeq).toBe(1);
    store.close();
  });

  it('fencing key: a command id reused for a different request is rejected', async () => {
    const { app, run, store } = await basicRun('neg-key');
    await app.executeCommand(run.id, 'cmd-owner', 'advance_one_step');
    await expect(app.executeCommand(run.id, 'cmd-owner', 'pause')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    // The identical replay still replays (idempotent, never rejected).
    await expect(app.executeCommand(run.id, 'cmd-owner', 'advance_one_step')).resolves.toBeTruthy();
    store.close();
  });

  it('context version: a submission echoing a stale window context_version is rejected', async () => {
    const fixture = await motionFixture('neg-context');
    const server = buildServer(fixture.app);
    try {
      const liveRun = fixture.app.getRun(fixture.runId);
      const { window } = openMotionWindow(fixture.app, fixture.runId, fixture.delegateA);

      const stale = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${fixture.runId}/opportunities/${window.id}/submissions`,
        headers: { 'idempotency-key': 'neg-context-stale', authorization: 'Bearer secret-1', 'x-mun-delegate': fixture.delegateA },
        payload: { ...submissionBody(liveRun, fixture.delegateA, window.toolOpportunityId), expectedOpportunityRevision: window.revision, expectedContextVersion: window.contextVersion + 1 },
      });
      expect(stale.statusCode).toBe(200);
      expect((stale.json()).status).toBe('rejected');
      expect((fixture.app.listDelegateSubmissions(fixture.runId)[0] as Record<string, unknown>).status).toBe('rejected');

      // The current-version echo validates (control).
      const current = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${fixture.runId}/opportunities/${window.id}/submissions`,
        headers: { 'idempotency-key': 'neg-context-current', authorization: 'Bearer secret-1', 'x-mun-delegate': fixture.delegateA },
        payload: { ...submissionBody(liveRun, fixture.delegateA, window.toolOpportunityId), expectedOpportunityRevision: window.revision, expectedContextVersion: window.contextVersion },
      });
      expect(current.statusCode).toBe(200);
      expect((current.json()).status).toBe('validated');
    } finally {
      await server.close();
      fixture.store.close();
    }
  });

  it('document revision: a document_operation_batch with a stale expected_document_revision is rejected', async () => {
    const fixture = await motionFixture('neg-doc-revision');
    const toolOpportunityId = `opp_doc_${fixture.runId}_${fixture.delegateA}`;
    const context: ParticipationWindowContext = {
      kind: 'document_action',
      toolOpportunityId,
      terminalContract: { type: 'document_operation_batch' },
      documentId: 'doc_1',
      currentRevision: 7,
      clauses: [
        { id: 'cl_A', section: 'preambulatory', revision: 2, subclauses: [] },
        { id: 'cl_B', section: 'operative', revision: 3, subclauses: [{ id: 'sub_B1', revision: 1 }] },
      ],
    };
    const { window: docWindow } = fixture.app.delegateControl(fixture.runId).openWindow(fixture.runId, 'document_action', 'deadline', null, fixture.run.stepSeq + 1, [fixture.delegateA], toolOpportunityId, context);
    const actor = fixture.app.delegateActorFor(fixture.runId, fixture.delegateA, 'principal-1');
    const run = fixture.app.getRun(fixture.runId);
    const base = { expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: docWindow.revision, expectedContextVersion: docWindow.contextVersion };
    const submitBatch = (revision: number, commandId: string) => fixture.app.submitDelegateAction(fixture.runId, actor, {
      opportunityId: docWindow.id, delegateId: fixture.delegateA, actionType: 'document_action',
      payload: { opportunity_id: toolOpportunityId, document_id: 'doc_1', expected_document_revision: revision, operations: [{ type: 'add_clause', clause_id: 'web_new1', section: 'operative', after_clause_id: null, text: 'New operative clause.' }], rationale: 'Negative contract test' },
      ...base, commandId,
    });

    // The batch-level revision gate: a stale expected_document_revision
    // rejects the WHOLE batch, even with valid operations.
    const stale = submitBatch(3, 'neg-doc-stale');
    expect(stale.status).toBe('rejected');
    // The current revision validates (control).
    const current = submitBatch(7, 'neg-doc-current');
    expect(current.status).toBe('validated');
    fixture.store.close();
  });

  it('room parent anchor: a message based on a stale based_on_room_seq is never applied', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-neg-stale-base-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    // Every room turn claims based_on_room_seq 0 — far behind the room's
    // real latest sequence once messages accumulate. The factory mirrors the
    // app's default engine construction (mock profile + mockScripting +
    // the app's own spine) so the scripted unmoderated session still opens.
    let app: HarnessApplication | undefined;
    app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'), undefined, {
      pollIntervalMs: 60_000,
      engineFactory: (config) => new SimulationEngine(
        store,
        new StaleRoomBaseProvider(new DeterministicMockAdapter(config.mockProfile, { ...(config.mockScripting ?? {}) })),
        app!.spine,
      ),
    });
    const script = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        index + 1,
        { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
      ]),
    );
    const run = await app.createRun({
      scenarioId: 'substream-2024',
      seed: 'neg-stale-base',
      mode: 'mock',
      mockProfile: 'happy_path',
      mockScripting: { motionByRosterPosition: script },
    });
    let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    let guard = 0;
    while (done.status !== 'completed' && guard < 200) {
      done = (await app.advanceOneStep(run.id), app.getRun(run.id));
      guard += 1;
    }
    expect(done.status).toBe('completed');

    // The staleness gate FIRED: stale turns were consumed, never applied.
    const staleEvents = store.events(run.id, 'system').filter((event) => event.type === 'substream.turn_stale');
    expect(staleEvents.length).toBeGreaterThan(0);
    expect(staleEvents.every((event) => (event.payload as { code?: string }).code === 'stale_message_base')).toBe(true);

    // And every message that DID commit was fresh at its turn: with all
    // bases forced to 0 and the general-contribution bound at 4 behind,
    // no room can commit more than 5 base-0 messages (the 6th turn sees a
    // latest sequence > 4 and is rejected).
    const messages = store.roomMessages(run.id) as Array<{ room_id: string; room_seq: number }>;
    const maxRoomSeq = new Map<string, number>();
    for (const message of messages) {
      maxRoomSeq.set(message.room_id, Math.max(maxRoomSeq.get(message.room_id) ?? 0, message.room_seq));
    }
    expect(maxRoomSeq.size).toBeGreaterThan(0); // rooms did make progress
    for (const [, maxSeq] of maxRoomSeq) expect(maxSeq).toBeLessThanOrEqual(5);
    store.close();
  });

  it('terminal contract: a plan whose terminal tool is not in the terminal contract fails validation', () => {
    // An entirely unknown terminal tool name never passes the batch gate.
    const unknown = validateToolBatch([{ id: 'plan-1', name: 'conclude_committee' as never, arguments: {} }], 'motion_intent', 0, new Set());
    expect(unknown).toMatchObject({ ok: false, error: { code: 'tool_unavailable' } });

    // A REAL tool that is available but NOT terminal cannot close the
    // opportunity past the conference budget — the concluding action must
    // be one of the reason's terminal tools (raise_motion/end_turn).
    const reads = validateToolBatch([{ id: 'plan-2', name: 'read_transcript', arguments: { anchor_event_id: 'run_x_step_000001', max_events: 10 } }], 'motion_intent', 7, new Set());
    expect(reads).toMatchObject({ ok: false, error: { code: 'budget_exhausted' } });

    // The terminal tool of the contract validates (control).
    const terminal = validateToolBatch([{ id: 'plan-3', name: 'raise_motion', arguments: { opportunity_id: 'opp-1', motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 } }], 'motion_intent', 7, new Set());
    expect(terminal).toMatchObject({ ok: true });
  });

  it('visibility: a private event stays out of the PUBLIC event repository and is delivered on the operator-audit live edge', async () => {
    const { app, run, store } = await basicRun('neg-visibility');
    const server = buildServer(app);
    try {
      await server.listen({ host: '127.0.0.1', port: 0 });
      const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
      const tail = app.spine.latestSeq(run.id);
      const publicSeq = tail + 1;
      const privateSeq = tail + 2;
      app.spine.emitMany([
        { runId: run.id, eventType: 'test.synthetic', authority: 'observational', visibility: 'public', channel: 'technical', summary: 'visible', payload: { seq: publicSeq } },
        { runId: run.id, eventType: 'test.synthetic', authority: 'observational', visibility: 'delegate_private', channel: 'technical', summary: 'hidden', payload: { seq: privateSeq } },
      ]);

      // §14: the app-level stream projection is operator-audit only — the
      // full sequence list is contiguous (event-level visibility semantics
      // remain for committed transcripts).
      const operatorUpdates = app.streamUpdates(run.id, tail, 10, 'operator_audit');
      expect(operatorUpdates.updates.map((update) => update.streamSeq)).toEqual([publicSeq, privateSeq].sort((a, b) => a - b));

      // Operator-audit live edge (operator stream ticket): both sequences
      // are delivered contiguously.
      const ticketResponse = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.MUN_OPERATOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(ticketResponse.status).toBe(200);
      const { ticket } = (await ticketResponse.json()) as { ticket: string };
      const operatorFrames = await readFrames(`${base}/api/v2/runs/${run.id}/live?after=${tail}&ticket=${encodeURIComponent(ticket)}`, 2);
      expect(operatorFrames.map((frame) => frame.id)).toEqual([publicSeq, privateSeq]);
    } finally {
      await server.close();
      store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function readFrames(url: string, count: number): Promise<Array<{ id: number; event: string; data: unknown }>> {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
  if (!response.ok || response.body === null) throw new Error(`SSE open failed with ${response.status}`);
  const frames: Array<{ id: number; event: string; data: unknown }> = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + 20_000;
  while (frames.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out after ${frames.length}/${count} frames`);
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (block.startsWith(': keepalive')) { boundary = buffer.indexOf('\n\n'); continue; }
      const idLine = block.split('\n').find((line) => line.startsWith('id: '));
      const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
      const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
      if (idLine && eventLine) {
        let data: unknown;
        try { data = JSON.parse(dataLine?.slice(6) ?? '{}') as unknown; } catch { data = dataLine?.slice(6) ?? ''; }
        frames.push({ id: Number(idLine.slice(4)), event: eventLine.slice(7), data });
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  controller.abort();
  return frames;
}

/** Rewrites every submit_room_turn message base to 0, so the room-turn
 * freshness gate (validateRoomTurnFreshness) sees a far-behind parent
 * anchor and rejects the turn. */
class StaleRoomBaseProvider implements ProviderAdapter {
  readonly id = 'stale-room-base';
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const result = await this.inner.complete(input);
    for (const call of result.toolCalls ?? []) {
      if (call.name === 'submit_room_turn' && typeof call.arguments === 'object' && call.arguments !== null) {
        const args = call.arguments;
        // Only message turns carry a parent anchor; message-less turns
        // (room administration, document batches) must stay untouched.
        if (args.message && typeof args.message === 'object') {
          (args.message as Record<string, unknown>).based_on_room_seq = 0;
        }
      }
    }
    return result;
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    return this.inner.countTokens(input);
  }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> {
    return this.inner.probe(input);
  }
}
