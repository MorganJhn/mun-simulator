/**
 * Step 4A §5-§8: export determinism under SQLite unordered-scan variance.
 *
 * Every export query must carry a TOTAL order ending in a unique id column
 * or the complete declared composite key, so two exports of one unchanged
 * database are byte-identical even when SQLite's scan direction flips
 * (`reverse_unordered_selects`). The deliberate tied rows below would expose
 * any query that relied on incidental row order:
 *
 * - provider messages sharing one created_at AND one message_order across
 *   two invocations (delegate session traces order by
 *   created_at, message_order, id);
 * - two ballots created in the same step with one delegate voting in both
 *   (votesForRun orders by ballots.created_step_seq, ballots.id,
 *   votes.delegate_id, votes.id);
 * - two rooms opened in the same step plus cycle budgets sharing one cycle
 *   ordinal across rooms, and messages sharing one room_seq across rooms.
 *
 * §8: compare the generated content files (trace.jsonl, transcript.md,
 * run-summary.md, per-delegate files), never manifest.json — its metadata
 * identifies distinct export operations by design.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const TIE_TS = '2026-08-06T00:00:00.000Z';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-export-determinism-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  return { root, store, app };
}

async function completeRun(app: HarnessApplication, runId: string): Promise<void> {
  let done = await app.runToPause(runId);
  let guard = 0;
  while (done.status !== 'completed') {
    done = await app.runToPause(runId);
    if (++guard > 900) throw new Error(`Run ${runId} did not complete; last status ${done.status} phase ${done.phase}`);
  }
}

/** Every content file of an export, manifest.json excluded. */
function exportContent(app: HarnessApplication, runId: string): Map<string, string> {
  const output = app.createExports(runId);
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.name !== 'manifest.json') files.set(relative(output.directory, target), readFileSync(target, 'utf8'));
    }
  };
  walk(output.directory);
  return files;
}

function expectByteEqual(first: Map<string, string>, second: Map<string, string>): void {
  expect([...first.keys()].sort()).toEqual([...second.keys()].sort());
  for (const key of first.keys()) expect(second.get(key)).toBe(first.get(key));
}

interface ExportRecord { record_type: string; data: Record<string, unknown> }

function parseTrace(app: HarnessApplication, runId: string): ExportRecord[] {
  const output = app.createExports(runId);
  return readFileSync(join(output.directory, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ExportRecord);
}

describe('export determinism (Step 4A §5-§8)', () => {
  it('exports byte-identical content files with reverse_unordered_selects OFF and ON', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'determinism-base' });
    await completeRun(app, run.id);

    store.db.pragma('reverse_unordered_selects = OFF');
    const first = exportContent(app, run.id);
    store.db.pragma('reverse_unordered_selects = ON');
    const second = exportContent(app, run.id);
    store.db.pragma('reverse_unordered_selects = OFF');
    expectByteEqual(first, second);
    store.close();
  });

  it('resolves deliberate ties deterministically under the pragma flip', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'determinism-ties' });
    await completeRun(app, run.id);
    const delegates = store.delegates(run.id);
    const delegate = delegates[0]!;
    const secondDelegate = delegates[1]!;
    const stepSeq = store.getRun(run.id)!.stepSeq;
    const committedStep = (store.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(run.id) as { id: string }).id;

    // Ties: same created_at + same message_order across two invocations.
    const invocationIds = ['inv_tie_a', 'inv_tie_b'];
    const insertInvocation = store.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,payload_json,created_at) VALUES(?,?,?,?,?,?,?)');
    insertInvocation.run(invocationIds[0], run.id, delegate.id, 'substream_room_turn', 'committed', '{}', TIE_TS);
    insertInvocation.run(invocationIds[1], run.id, delegate.id, 'substream_room_turn', 'committed', '{}', TIE_TS);
    const insertMessage = store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,raw_request_json,raw_response_json,created_at) VALUES(?,?,NULL,?,?,?,?,NULL,NULL,?)');
    insertMessage.run('pm_tie_a', run.id, invocationIds[0], 7, 'tool', '{"kind":"tie_a"}', TIE_TS);
    insertMessage.run('pm_tie_b', run.id, invocationIds[1], 7, 'tool', '{"kind":"tie_b"}', TIE_TS);

    // Ties: same created_step_seq ballots + the SAME delegate voting in both.
    const ballotIds = ['ballot_tie_a', 'ballot_tie_b'];
    const insertBallot = store.db.prepare('INSERT INTO ballots(id,run_id,motion_id,required_yes,yes_count,passed,created_step_seq) VALUES(?,?,NULL,?,?,?,?)');
    insertBallot.run(ballotIds[0], run.id, 2, 2, 1, stepSeq);
    insertBallot.run(ballotIds[1], run.id, 2, 2, 1, stepSeq);
    const insertVote = store.db.prepare('INSERT INTO votes(id,ballot_id,delegate_id,choice,valid) VALUES(?,?,?,?,1)');
    insertVote.run('vote_tie_a', ballotIds[0], delegate.id, 'yes');
    insertVote.run('vote_tie_b', ballotIds[1], delegate.id, 'yes');
    insertVote.run('vote_tie_c', ballotIds[0], secondDelegate.id, 'yes');

    // Ties: two rooms opened in the same step, budgets sharing one cycle
    // ordinal across rooms, messages sharing one room_seq across rooms.
    const roomIds = [`room_${run.id}_${String(stepSeq).padStart(10, '0')}_000001`, `room_${run.id}_${String(stepSeq).padStart(10, '0')}_000002`];
    const insertRoom = store.db.prepare(
      'INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,NULL,?,?)',
    );
    insertRoom.run(roomIds[0], run.id, 'negotiation', 'Tie room A', 'Determinism tie.', 'open', 'ephemeral', 'active', delegate.id, delegate.id, 3, 1, 0, 10, 0, stepSeq, 'staged', TIE_TS);
    insertRoom.run(roomIds[1], run.id, 'bloc', 'Tie room B', 'Determinism tie.', 'open', 'ephemeral', 'active', delegate.id, delegate.id, 3, 1, 0, 10, 0, stepSeq, 'staged', TIE_TS);
    const insertBudget = store.db.prepare('INSERT INTO deliberation_room_cycle_budgets(id,run_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq) VALUES(?,?,?,?,?,?,?,?)');
    insertBudget.run('budget_tie_a', run.id, roomIds[0], 3, 4, 1, 0, stepSeq);
    insertBudget.run('budget_tie_b', run.id, roomIds[1], 3, 4, 0, 0, stepSeq);
    const insertRoomMessage = store.db.prepare(
      'INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,text,text_hash,controller_type,invocation_id,user_command_id,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,NULL,?,?,?,0,?,?,?,NULL,NULL,?,?,?)',
    );
    const branchId = store.timelines.activeBranch(run.id)!.id;
    const addressed = JSON.stringify([secondDelegate.id]);
    insertRoomMessage.run(`rmsg_${roomIds[0]}_0000000001`, run.id, branchId, roomIds[0], 1, delegate.id, 0, addressed, '[]', '[]', 'Tie message A.', createHash('sha256').update('Tie message A.').digest('hex'), 'agent', committedStep, 'staged', TIE_TS);
    insertRoomMessage.run(`rmsg_${roomIds[1]}_0000000001`, run.id, branchId, roomIds[1], 1, delegate.id, 0, addressed, '[]', '[]', 'Tie message B.', createHash('sha256').update('Tie message B.').digest('hex'), 'agent', committedStep, 'staged', TIE_TS);

    store.db.pragma('reverse_unordered_selects = OFF');
    const first = exportContent(app, run.id);
    store.db.pragma('reverse_unordered_selects = ON');
    const second = exportContent(app, run.id);
    store.db.pragma('reverse_unordered_selects = OFF');
    expectByteEqual(first, second);

    // The tied rows actually reached the export.
    const trace = readFileSync(join(app.createExports(run.id).directory, 'trace.jsonl'), 'utf8');
    for (const id of ['pm_tie_a', 'pm_tie_b', 'vote_tie_a', 'vote_tie_b', 'vote_tie_c', ...roomIds, 'budget_tie_a', 'budget_tie_b']) {
      expect(trace).toContain(id);
    }
    // The same-delegate trace file carries both tied messages in a stable order.
    const sessionTrace = readFileSync(join(app.createExports(run.id).directory, 'delegates', delegate.id, 'session-trace.jsonl'), 'utf8');
    expect(sessionTrace).toContain('pm_tie_a');
    expect(sessionTrace).toContain('pm_tie_b');
    store.close();
  });

  it('keeps every run-scoped row inside its own run export', async () => {
    const { store, app } = setup();
    const first = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'isolation-a' });
    const second = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'isolation-b' });
    await completeRun(app, first.id);
    await completeRun(app, second.id);
    const delegatesA = store.delegates(first.id);
    const delegatesB = store.delegates(second.id);
    const stepSeq = store.getRun(first.id)!.stepSeq;
    const committedStep = (store.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(first.id) as { id: string }).id;
    const insertRoom = store.db.prepare(
      'INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,NULL,?,?)',
    );
    const insertMembership = store.db.prepare('INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,NULL,?,NULL,?)');
    const insertMessage = store.db.prepare(
      'INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,text,text_hash,controller_type,invocation_id,user_command_id,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,NULL,?,?,?,0,?,?,?,NULL,NULL,?,?,?)',
    );
    const insertOpportunity = store.db.prepare(
      'INSERT INTO delegate_action_opportunities(id,run_id,window_id,delegate_id,action_kind,context_snapshot_id,context_hash,status,cycle,room_id,created_step_seq,updated_step_seq,submission_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,NULL)',
    );
    for (const run of [first, second]) {
      const delegates = run.id === first.id ? delegatesA : delegatesB;
      const roomId = `room_${run.id}_${String(stepSeq).padStart(10, '0')}_000001`;
      insertRoom.run(roomId, run.id, 'negotiation', `Room ${run.id}`, 'Isolation.', 'open', 'ephemeral', 'active', delegates[0]!.id, delegates[0]!.id, 3, 1, 0, 10, 0, stepSeq, 'staged', TIE_TS);
      insertMembership.run(`rmem_${roomId}_${delegates[0]!.id}`, roomId, delegates[0]!.id, 'host', 'active', 1, TIE_TS);
      insertMessage.run(`rmsg_${roomId}_0000000001`, run.id, store.timelines.activeBranch(run.id)!.id, roomId, 1, delegates[0]!.id, 0, JSON.stringify([delegates[1]!.id]), '[]', '[]', `Message in ${run.id}.`, createHash('sha256').update(`Message in ${run.id}.`).digest('hex'), 'agent', committedStep, 'staged', TIE_TS);
      insertOpportunity.run(`opp_room_${run.id}_step_${String(stepSeq).padStart(10, '0')}_room_${roomId}_${delegates[0]!.id}`, run.id, `win_${run.id}_${String(stepSeq).padStart(10, '0')}`, delegates[0]!.id, 'substream_room_turn', 'ctx_snap', 'ctx_hash', 'open', 1, roomId, stepSeq, TIE_TS);
    }

    // Export run A only; the run B rows inserted above must not appear.
    const records = parseTrace(app, first.id);
    for (const record of records) {
      if (typeof record.data.run_id === 'string') {
        expect(record.data.run_id).toBe(first.id);
      }
    }
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(`room_${second.id}`);
    expect(serialized).not.toContain(`opp_room_${second.id}`);
    expect(serialized).not.toContain(`rmem_room_${second.id}`);
    // Votes carry no run_id — every vote's ballot belongs to run A.
    const ballotIds = new Set(records.filter((record) => record.record_type === 'ballot').map((record) => String(record.data.id)));
    for (const record of records.filter((item) => item.record_type === 'vote')) {
      expect(ballotIds.has(String(record.data.ballot_id))).toBe(true);
    }
    store.close();
  });
});
