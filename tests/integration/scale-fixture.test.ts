/**
 * §audit §10.2 / instruction §51: deterministic scale fixture.
 *
 * ONE synthetic long run (no provider network calls) approximating the
 * audit volumes: ~6,000 trace events, 2,000 invocations, 10,000+
 * provider/tool rows, 1,000 room messages, 100 participation windows,
 * multiple documents and revisions. The read paths the remediation pass
 * reworked must complete on it within generous bounds and return bounded
 * shapes — the O(history²)/N+1 patterns the audit removed would blow
 * these bounds.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SubstreamService } from '../../packages/application/src/substream-service.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const now = (): string => new Date().toISOString();

const TRACE_EVENTS = 6_000;
const INVOCATIONS = 2_000;
const TOOL_CALLS = 10_000;
const ROOM_MESSAGES = 1_000;
const WINDOWS = 100;

function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: unknown[], effects: unknown): void {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    store.commitStep(runId, type, summary, { phase: run.phase, state: store.state(runId), events: events as never[], effects: effects as never, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

async function buildScaleRun(): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string; stepId: string; start: number; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-scale-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'scale' });
  await app.executeCommand(run.id, `scale-${Date.now()}`, 'advance_one_step');
  const stepId = store.latestCommittedStepId(run.id) as string;
  const delegates = store.delegates(run.id);
  const startedAt = performance.now();

  // ~6,000 trace events across visibilities (public dominates).
  {
    const insert = store.db.prepare('INSERT INTO trace_events(id,run_id,step_id,event_seq,public_seq,visibility,type,actor_id,content,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    store.db.transaction(() => {
      // public_seq is unique per run; the boot advance already committed
      // low sequences, so the fixture range starts high.
      let publicSeq = 10_000;
      for (let seq = 1000; seq < 1000 + TRACE_EVENTS; seq += 1) {
        const visibility = seq % 37 === 0 ? 'system' : seq % 53 === 0 ? 'delegate_private' : 'public';
        const publicSeqFor = visibility === 'public' ? ++publicSeq : null;
        insert.run(`evt_${seq}`, run.id, stepId, seq, publicSeqFor, visibility, visibility === 'system' ? 'technical.notice' : 'proceeding', delegates[seq % delegates.length]!.id ?? null, `Scale event ${seq}`, '{}', now());
      }
    })();
  }

  // 2,000 invocations, 10,000 tool calls, 2,000 provider messages.
  {
    store.db.transaction(() => {
      for (let i = 0; i < INVOCATIONS; i += 1) {
        const invocationId = `inv_scale_${i}`;
        const delegateId = delegates[i % delegates.length]!.id;
        store.upsertInvocation(invocationId, run.id, delegateId, 'motion_intent', 'committed', null, null, JSON.stringify({ opportunityId: `opp_${i}` }), now());
        store.saveProviderMessage(`pmsg_${invocationId}`, run.id, null, invocationId, 0, 'assistant', `Provider response ${i}`, JSON.stringify({ role: 'assistant', content: `Provider response ${i}` }), null, null, null, null, 'committed', now());
        store.saveContextTelemetry(`ctx_${invocationId}`, run.id, delegateId, null, invocationId, 40_000, 'normal', 1, 'byte_estimated', null, null, 'committed', now());
        for (let call = 0; call < 5; call += 1) {
          const callId = `call_${i}_${call}`;
          store.insertToolCall(`tool_${i}_${call}`, run.id, invocationId, callId, call % 2 === 0 ? 'read_research_bank' : 'end_turn', '{"revision":"latest"}', '{"ok":true}', 'completed', `hash-${callId}`, null, null, 'committed', now());
        }
      }
    })();
  }

  // 1,000 room messages in one open room.
  {
    // §corrective S11: the room belongs to a session (parent_session_id FK).
    store.db.prepare("INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,config_json,created_at) VALUES('sess_scale',?,?,?,?,?,?,?,?,?,'none','none','{}',?)").run(run.id, store.timelines.activeBranch(run.id)!.id, 'unmoderated_caucus', 'closed', 'cycle_open', 'Scale session', 600, 600, 'motion', now());
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,1,NULL,'committed',?)",
    ).run('room_scale', run.id, 'negotiation', 'Scale room', 'Purpose', 'open', 'persistent', 'active', delegates[0]!.id, delegates[0]!.id, 'sess_scale', null, 4, 10, now());
    store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,?,0,0,NULL,NULL)')
      .run(run.id, store.timelines.activeBranch(run.id)!.id, 'room_scale', 'active', ROOM_MESSAGES);
    const insert = store.db.prepare(
      "INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
    );
    store.db.transaction(() => {
      for (let seq = 1; seq <= ROOM_MESSAGES; seq += 1) {
        insert.run(`msg_${seq}`, run.id, store.timelines.activeBranch(run.id)!.id, 'room_scale', seq, delegates[seq % delegates.length]!.id, `Room message ${seq}`, `hash-${seq}`, 0, stepId, now());
      }
    })();
  }

  // 100 participation windows with validated submissions (2 per window).
  {
    const control = app.delegateControl(run.id);
    const submissions = store.db.prepare(
      "INSERT INTO delegate_action_submissions(id,run_id,opportunity_id,delegate_id,action_type,payload_json,payload_hash,expected_step_seq,expected_phase,expected_opportunity_revision,principal_id,command_id,status,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    store.db.transaction(() => {
      for (let w = 0; w < WINDOWS; w += 1) {
        const window = control.openWindow(run.id, 'motion_intent', 'deadline', null, w);
        const opportunityId = window.window.id;
        for (let s = 0; s < 2; s += 1) {
          const delegateId = delegates[(w + s) % delegates.length]!.id;
          submissions.run(`sub_${w}_${s}`, run.id, opportunityId, delegateId, 'raise_motion', '{}', `hash-${w}-${s}`, 1, 'motion_window', 1, delegateId, `cmd-${w}-${s}`, 'validated', stepId, now());
        }
      }
    })();
  }

  // Five documents with revisions (public/committee/private mix).
  {
    for (const [documentType, title] of [['draft_resolution', 'Scale resolution'], ['working_paper', 'Scale working paper'], ['position_paper', 'Scale position'], ['draft_resolution', 'Second resolution'], ['working_paper', 'Second paper']] as const) {
      const doc = app.documents.createDocument({ runId: run.id, delegateId: delegates[0]!.id, documentType, title, topic: title, context: 'preparation' });
      commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
    }
  }

  return { store, app, runId: run.id, stepId, start: startedAt, root };
}

describe('scale fixture (§10.2/#51): synthetic long run read paths', () => {
  it('builds the fixture and serves bounded reads at scale', async () => {
    const { store, app, runId } = await buildScaleRun();
    expect(store.countEvents(runId)).toBeGreaterThanOrEqual(TRACE_EVENTS);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM invocations WHERE run_id=?').get(runId) as { n: number }).n).toBeGreaterThanOrEqual(INVOCATIONS);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=?').get(runId) as { n: number }).n).toBeGreaterThanOrEqual(TOOL_CALLS);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM deliberation_room_messages WHERE run_id=?').get(runId) as { n: number }).toMatchObject({ n: ROOM_MESSAGES });

    // Bounded "latest" read: still 12 rows with a 6k-event history.
    expect(store.latestPublicEvents(runId, 12)).toHaveLength(12);
    // Page reads stay bounded.
    expect(store.publicEventsAfter(runId, store.latestPublicSeq(runId) - 100, 50)).toHaveLength(50);
    // The participation view resolves 100 windows with responders (one
    // grouped query, not 100 scans).
    const responderSets = store.submissionResponderSets(runId);
    expect(responderSets.size).toBe(WINDOWS);
    expect([...responderSets.values()][0]).toHaveLength(2);
    // Trace parsing over the full event history completes (pre-indexed,
    // not quadratic).
    const traceStart = performance.now();
    const traces = app.traces(runId);
    expect(traces.length).toBeGreaterThan(0);
    expect(performance.now() - traceStart).toBeLessThan(10_000);
    store.close();
  });

  it('stream catch-up, substream pagination and room planning stay bounded', async () => {
    const { store, app, runId } = await buildScaleRun();
    // Workspace initial payload: state + steps + the first stream window.
    const payloadStart = performance.now();
    const state = app.getState(runId);
    expect(state).toBeTruthy();
    expect(app.listSteps(runId).length).toBeGreaterThanOrEqual(1);
    const window = app.streamSnapshot(runId, { limit: 200 }, 'operator_audit');
    expect((window.moments as unknown[]).length).toBeGreaterThan(0);
    expect(performance.now() - payloadStart).toBeLessThan(2_000);
    // Stream catch-up from the start of history (not from the watermark).
    const catchUpStart = performance.now();
    let after = 0;
    let total = 0;
    for (let pages = 0; pages < 40; pages += 1) {
      const page = app.streamUpdates(runId, after, 200, 'operator_audit');
      total += page.updates.length;
      if (!page.hasMore) break;
      after = page.nextAfter;
    }
    expect(total).toBeGreaterThan(0);
    expect(performance.now() - catchUpStart).toBeLessThan(5_000);
    // Substream paging over a 1,000-message room: each page is bounded.
    const substream = new SubstreamService(app.store);
    const pagingStart = performance.now();
    let roomAfter = 0;
    let messages = 0;
    for (let pages = 0; pages < 40; pages += 1) {
      const page = substream.listMessagesPage(runId, 'room_scale', 'operator_audit', undefined, { after: roomAfter, limit: 100 });
      messages += page.messages.length;
      if (!page.hasNewer) break;
      roomAfter = page.nextAfter;
    }
    expect(messages).toBe(ROOM_MESSAGES);
    expect(performance.now() - pagingStart).toBeLessThan(5_000);
    // §corrective S11: the planning snapshot is session/cycle scoped and
    // carries ONE latest message per room — the 1,000-message thread is
    // never materialized into the plan.
    const planningStart = performance.now();
    const plan = store.loadUnmoderatedCycleSnapshot(runId, 'sess_scale', 1);
    expect(plan.rooms.length).toBeGreaterThanOrEqual(1);
    expect(plan.latestMessages).toHaveLength(1);
    expect(plan.latestMessages[0]!.room_seq).toBe(ROOM_MESSAGES);
    expect(plan.budgets.length).toBeLessThanOrEqual(plan.rooms.length);
    expect(performance.now() - planningStart).toBeLessThan(2_000);
    store.close();
  });

  it('twenty completed runs coexist with the long run in one database', async () => {
    const { store, app, runId } = await buildScaleRun();
    const runs = [runId];
    for (let r = 0; r < 20; r += 1) {
      const extra = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: `scale-${r}` });
      await app.executeCommand(extra.id, `scale-extra-${r}`, 'advance_one_step');
      runs.push(extra.id);
    }
    const healthStart = performance.now();
    for (const id of runs) expect(app.fastHealth(id).ok).toBe(true);
    expect(performance.now() - healthStart).toBeLessThan(5_000);
    const integrityStart = performance.now();
    void app.integrity(runId);
    expect(performance.now() - integrityStart).toBeLessThan(10_000);
    store.close();
  });

  it('the operator export and stream projection complete at scale', async () => {
    const { store, app, runId, root, start } = await buildScaleRun();
    const exportStart = performance.now();
    const output = app.createExports(runId, join(root, 'exports'), 'operator_audit');
    expect(output.files.length).toBeGreaterThan(0);
    const exportMs = performance.now() - exportStart;
    const buildMs = exportStart - start;
    expect(exportMs).toBeLessThan(15_000);
    const snapshotStart = performance.now();
    const snapshot = app.streamSnapshot(runId, { limit: 200 }, 'operator_audit');
    expect((snapshot.moments as unknown[]).length).toBeGreaterThan(0);
    expect(performance.now() - snapshotStart).toBeLessThan(2_000);
    // Integrity semantics are covered by the committed-record suite at
    // normal size; synthetic bypass rows are not committed-step artifacts,
    // so only the export/snapshot convergence bounds are asserted here.
    store.close();
    console.log(`[scale] fixture build ${buildMs.toFixed(0)}ms; operator export ${exportMs.toFixed(0)}ms; snapshot ${(performance.now() - snapshotStart).toFixed(0)}ms`);
  });

  it('the scale export is bounded-memory streaming with deterministic hashes and no privacy regressions (§16.10)', async () => {
    const { store, app, runId, root } = await buildScaleRun();
    const boom = (): never => { throw new Error('createExports must stream rows — the materializing array API was called'); };
    const storeAsAny = store as unknown as { tableRows: unknown; publicEventLines: unknown; votesForRun: unknown; sourceDocuments: unknown };
    const original = {
      tableRows: storeAsAny.tableRows, publicEventLines: storeAsAny.publicEventLines,
      votesForRun: storeAsAny.votesForRun, sourceDocuments: storeAsAny.sourceDocuments,
    };
    const exportContent = (): Map<string, string> => {
      const output = app.createExports(runId, join(root, 'exports'), 'operator_audit');
      const files = new Map<string, string>();
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const target = join(dir, entry.name);
          if (entry.isDirectory()) walk(target);
          else if (entry.name !== 'manifest.json') files.set(entry.name, readFileSync(target, 'utf8'));
        }
      };
      walk(output.directory);
      return files;
    };
    let first: Map<string, string>;
    try {
      storeAsAny.tableRows = boom;
      storeAsAny.publicEventLines = boom;
      storeAsAny.votesForRun = boom;
      storeAsAny.sourceDocuments = boom;
      // The whole ~19k-row export must succeed with the array APIs dead —
      // bounded-memory streaming, not a records array.
      first = exportContent();
    } finally {
      storeAsAny.tableRows = original.tableRows;
      storeAsAny.publicEventLines = original.publicEventLines;
      storeAsAny.votesForRun = original.votesForRun;
      storeAsAny.sourceDocuments = original.sourceDocuments;
    }
    // Deterministic hashes: a second export is byte-identical per file.
    const second = exportContent();
    expect([...first.keys()].sort()).toEqual([...second.keys()].sort());
    for (const key of first.keys()) expect(second.get(key)).toBe(first.get(key));
    // Same record ordering: the audit trace is identical line for line.
    expect(first.get('trace.jsonl')).toBe(second.get('trace.jsonl'));
    const traceLines = first.get('trace.jsonl')!.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { record_type: string; ordinal: number });
    expect(traceLines.length).toBeGreaterThan(10_000);
    const ordinals = traceLines.map((line) => line.ordinal);
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
    // No privacy regressions: the public export never carries provider,
    // attempt, activity, submission, assignment, or private document rows.
    const publicOutput = app.createExports(runId, join(root, 'exports'), 'public');
    const publicTrace = readFileSync(join(publicOutput.directory, 'trace.jsonl'), 'utf8');
    for (const forbidden of ['provider_message', 'invocation', 'tool_call', 'step_attempt', '"activity"', 'delegate_action_submission', 'delegate_control_assignment', 'deliberation_room', 'research_revision', 'notebook_revision', 'source_access', 'run_control', 'agent_session', 'private coordination']) {
      expect(publicTrace, `public export must not contain ${forbidden}`).not.toContain(forbidden);
    }
    expect(publicTrace).toContain('"record_type":"event"');
    store.close();
  });
});
