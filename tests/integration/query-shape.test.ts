/**
 * §audit §10.3 / instruction §52: query-shape assertions.
 *
 * The bounded-query rule (instruction §3.3) is enforced at the repository
 * boundary: a query for "current", "latest", "one page" or "after cursor"
 * must not first load the complete run history. Each assertion pins one
 * PERF remediation by (a) observing the returned row bound and (b) counting
 * the statements the store issues — the full-history scans the fixes removed
 * would show up as extra prepares or unbounded row sets.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

/** Prepare-call counter: patches db.prepare for the duration of one call. */
function counted<T>(store: HarnessDatabase, fn: () => T): { result: T; prepares: number } {
  const db = store.db as unknown as { prepare: (sql: string) => unknown };
  const original = db.prepare;
  let prepares = 0;
  db.prepare = ((sql: string) => { prepares += 1; return original.call(db, sql); });
  try {
    return { result: fn(), prepares };
  } finally {
    db.prepare = original;
  }
}

async function boot(): Promise<{ store: HarnessDatabase; runId: string; stepId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-query-shape-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'qshape' });
  // A committed step exists so NOT NULL committed_step_id FKs can be satisfied.
  await app.executeCommand(run.id, `qshape-${Date.now()}`, 'advance_one_step');
  const stepId = store.latestCommittedStepId(run.id) as string;
  return { store, runId: run.id, stepId };
}

function insertPublicEvent(store: HarnessDatabase, runId: string, stepId: string, eventSeq: number, publicSeq: number): void {
  const now = new Date().toISOString();
  store.db.prepare('INSERT INTO trace_events(id,run_id,step_id,event_seq,public_seq,visibility,type,actor_id,content,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(`evt_${eventSeq}`, runId, stepId, eventSeq, publicSeq, 'public', 'proceeding', null, `Event ${eventSeq}`, '{}', now);
}

function insertRoom(store: HarnessDatabase, runId: string, stepId: string, id: string, status: string, parentSessionId = 'sess_qshape'): void {
  const delegates = store.delegates(runId);
  const now = new Date().toISOString();
  store.db.prepare(
    "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,1,NULL,'committed',?)",
  ).run(id, runId, 'negotiation', id, 'purpose', 'open', 'persistent', status, delegates[0]!.id, delegates[0]!.id, parentSessionId, null, 4, 10, now);
  const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId;
  store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,1,0,0,NULL,NULL)')
    .run(runId, branchId, id, status);
  store.db.prepare(
    "INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
  ).run(`msg_${id}`, runId, branchId, id, 1, delegates[0]!.id, `message in ${id}`, `hash-${id}`, 0, stepId, now);
}

describe('query shape (§52): bounded repository reads', () => {
  it('latestPublicEvents returns only the requested tail — never the full history', async () => {
    const { store, runId, stepId } = await boot();
    // event_seq is unique per run - the boot advance already committed low
    // sequences, so the fixture range starts high.
    for (let seq = 1000; seq < 1050; seq += 1) insertPublicEvent(store, runId, stepId, seq, seq);
    const { result, prepares } = counted(store, () => store.latestPublicEvents(runId, 12));
    expect(result).toHaveLength(12);
    expect(result.map((event) => event.publicSeq)).toEqual([1038, 1039, 1040, 1041, 1042, 1043, 1044, 1045, 1046, 1047, 1048, 1049]);
    // Two statements: the §timeline-062 lineage lookup (bounded point
    // reads, never a scan) + the LIMIT query — no scan-then-filter pass.
    expect(prepares).toBe(2);
  });

  it('publicEventsAfter is a bounded cursor page', async () => {
    const { store, runId, stepId } = await boot();
    for (let seq = 1000; seq < 1050; seq += 1) insertPublicEvent(store, runId, stepId, seq, seq);
    const { result, prepares } = counted(store, () => store.publicEventsAfter(runId, 1010, 5));
    expect(result.map((event) => event.publicSeq)).toEqual([1011, 1012, 1013, 1014, 1015]);
    expect(prepares).toBe(2);
    // The page past the tail is short — no filler rows.
    expect(store.publicEventsAfter(runId, 1048, 5)).toHaveLength(1);
  });

  it('submissionResponderSets resolves every window in one grouped query', async () => {
    const { store, runId, stepId } = await boot();
    const delegates = store.delegates(runId);
    const now = new Date().toISOString();
    const insert = store.db.prepare(
      "INSERT INTO delegate_action_submissions(id,run_id,opportunity_id,delegate_id,action_type,payload_json,payload_hash,expected_step_seq,expected_phase,expected_opportunity_revision,principal_id,command_id,status,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    const submit = (opportunityId: string, index: number, delegateId: string): void => {
      insert.run(`sub_${opportunityId}_${index}`, runId, opportunityId, delegateId, 'raise_motion', '{}', `hash-${opportunityId}-${index}`, 1, 'motion_window', 1, delegateId, `cmd_${index}`, 'validated', stepId, now);
    };
    submit('win_a', 1, delegates[0]!.id);
    submit('win_a', 2, delegates[1]!.id);
    submit('win_b', 1, delegates[1]!.id);
    submit('win_c', 1, delegates[2]!.id);
    const { result, prepares } = counted(store, () => store.submissionResponderSets(runId));
    // One statement serves all three windows (PERF-02: no per-window scan);
    // §13.4 hoists preparation to the repository constructor, so the call
    // itself prepares nothing (0) or at most one statement (1).
    expect(prepares).toBeLessThanOrEqual(1);
    expect(result.get('win_a')).toEqual([delegates[0]!.id, delegates[1]!.id]);
    expect(result.get('win_b')).toEqual([delegates[1]!.id]);
    expect(result.get('win_c')).toEqual([delegates[2]!.id]);
  });

  it('loadUnmoderatedCycleSnapshot never loads closed or dormant rooms', async () => {
    const { store, runId, stepId } = await boot();
    // The sessions exist so parent_session_id satisfies its FK.
    const shapeBranch = store.timelines.activeBranch(runId)!.id;
    store.db.prepare("INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,config_json,created_at) VALUES('sess_qshape',?,?,?,?,?,?,?,?,?,'none','none','{}',?)").run(runId, shapeBranch, 'unmoderated_caucus', 'closed', 'cycle_open', 'Fixture session', 600, 600, 'motion', new Date().toISOString());
    store.db.prepare("INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,config_json,created_at) VALUES('sess_other',?,?,?,?,?,?,?,?,?,'none','none','{}',?)").run(runId, shapeBranch, 'unmoderated_caucus', 'closed', 'cycle_open', 'Other session', 600, 600, 'motion', new Date().toISOString());
    insertRoom(store, runId, stepId, 'room_active', 'active');
    insertRoom(store, runId, stepId, 'room_forming', 'forming');
    insertRoom(store, runId, stepId, 'room_idle', 'idle_for_cycle');
    insertRoom(store, runId, stepId, 'room_closed', 'closed');
    insertRoom(store, runId, stepId, 'room_dormant', 'dormant');
    // A room from ANOTHER session must also stay out of the snapshot.
    insertRoom(store, runId, stepId, 'room_other_session', 'active', 'sess_other');
    const { result, prepares } = counted(store, () => store.loadUnmoderatedCycleSnapshot(runId, 'sess_qshape', 1));
    // Session + active-scope rooms only (PERF-03): closed/dormant rows and
    // other sessions' rooms — and their message history — never enter the
    // snapshot. One latest message per room only.
    expect(result.rooms.map((row) => row.id as string).sort()).toEqual(['room_active', 'room_forming', 'room_idle']);
    const messageRooms = new Set(result.latestMessages.map((row) => row.room_id as string));
    expect(messageRooms).toEqual(new Set(['room_active', 'room_forming', 'room_idle']));
    expect(result.latestMessages).toHaveLength(3);
    expect(result.budgets).toHaveLength(0);
    expect(result.schedulerDecisionCount).toBe(0);
    expect(result.wakes).toHaveLength(0);
    // The run-wide document count is a single COUNT — no per-room scans.
    expect(result.documentCount).toBe(0);
    // Bounded: fixed per-family statements + one §timeline-062 lineage
    // lookup each; never a per-room query (rooms are 3; a per-room N+1
    // would push this far past the ceiling).
    expect(prepares).toBeLessThanOrEqual(18);
  });

  it('roomMessagesAfter is a bounded cursor page (PERF-04)', async () => {
    const { store, runId, stepId } = await boot();
    const delegates = store.delegates(runId);
    const now = new Date().toISOString();
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,1,NULL,'committed',?)",
  ).run('room_msgs', runId, 'negotiation', 'Room', 'purpose', 'open', 'persistent', 'active', delegates[0]!.id, delegates[0]!.id, null, null, 4, 10, now);
    const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId;
    store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,500,0,0,NULL,NULL)')
      .run(runId, branchId, 'room_msgs', 'active');
    const insert = store.db.prepare(
      "INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
    );
    for (let seq = 1; seq <= 500; seq += 1) {
      insert.run(`msg_${seq}`, runId, branchId, 'room_msgs', seq, delegates[0]!.id, `message ${seq}`, `hash-${seq}`, 0, stepId, now);
    }
    const { result, prepares } = counted(store, () => store.roomMessagesAfter(runId, 'room_msgs', 100, 200));
    expect(result).toHaveLength(200);
    expect(result[0]!.room_seq).toBe(101);
    expect(result[199]!.room_seq).toBe(300);
    // Lineage lookup + the bounded LIMIT query — never a full-thread scan.
    expect(prepares).toBe(2);
  });
});
