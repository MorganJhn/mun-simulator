/**
 * §corrective S9 (§11.6): the blocking predicate must stay bounded over
 * long runs — 100k historical submissions, thousands of closed windows,
 * and 1-3 open windows. The acceptance criteria PIN THE QUERY SHAPE
 * (index-driven lookups via EXPLAIN QUERY PLAN), not elapsed milliseconds:
 * the predicate may never scan the run's full submission history.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

describe('§corrective S9: bounded blockingStateFor', () => {
  it('reads only current rows: 100k historical submissions + 3k closed windows do not disturb one open window', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-block-scale-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'block-scale', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').get() as { id: string }).id;
    const delegateIds = store.delegates(runId).map((delegate) => delegate.id);
    const delegateA = delegateIds[0]!;

    // Seed INSIDE one transaction: 3,000 closed windows, 100,000 consumed
    // historical submissions across them, and 10,000 open-opportunity rows
    // (responder sets) for closed windows.
    const insertWindow = store.db.prepare("INSERT INTO participation_windows(id,run_id,kind,phase,session_id,settlement_policy,status,opened_step_id,revision,required_delegate_ids,tool_opportunity_id,context_version,context_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const insertSubmission = store.db.prepare("INSERT INTO delegate_action_submissions(id,run_id,opportunity_id,delegate_id,action_type,payload_json,payload_hash,expected_step_seq,expected_phase,expected_session_id,expected_opportunity_revision,principal_id,command_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const insertOpportunity = store.db.prepare("INSERT INTO delegate_action_opportunities(id,run_id,window_id,delegate_id,action_kind,context_snapshot_id,context_hash,status,cycle,room_id,created_step_seq,updated_step_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)");
    store.transaction(() => {
      for (let w = 0; w < 3000; w += 1) {
        const windowId = `win_closed_${w}`;
        insertWindow.run(windowId, runId, 'motion_intent', 'closed', null, 'all_required', 'settled', null, 1, '[]', null, 1, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      }
      for (let i = 0; i < 100_000; i += 1) {
        const delegateId = delegateIds[i % delegateIds.length]!;
        const windowId = `win_closed_${i % 3000}`;
        insertSubmission.run(`sub_hist_${i}`, runId, windowId, delegateId, 'motion_intent', '{}', `hash_${i % 1000}`, 1, 'motion_window', null, 0, 'principal-hist', `cmd_hist_${i}`, 'consumed', '2026-01-01T00:00:00Z');
        if (i % 10 === 0) {
          insertOpportunity.run(`opp_hist_${i}`, runId, windowId, delegateId, 'substream_room_turn', 'ctx_hist', 'ctxhash', 'open', 1, null, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        }
      }
    });

    // ONE open window with an outstanding opportunity for delegateA.
    const windowId = 'win_open_1';
    insertWindow.run(windowId, runId, 'substream_room_turn', 'open', null, 'all_required', 'open', null, 1, JSON.stringify([delegateA]), null, 1, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    insertOpportunity.run('opp_open_1', runId, windowId, delegateA, 'substream_room_turn', 'ctx_open', 'ctxhash', 'open', 1, null, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    app.changeDelegateController(runId, delegateA, 'human', 0, 'principal-scale');

    // The predicate sees ONLY the open window: delegateA is waiting.
    let blocking = app.blockingStateFor(runId);
    expect(blocking).toMatchObject({ kind: 'awaiting_delegate_input', windowId, delegateIds: [delegateA] });

    // The consumed response clears the block — 100k historical rows are
    // irrelevant to the outcome.
    insertSubmission.run('sub_open_1', runId, windowId, delegateA, 'substream_room_turn', '{}', 'hash_open', 1, 'session_execution', null, 0, 'principal-scale', 'cmd_open_1', 'consumed', '2026-01-02T00:00:00Z');
    blocking = app.blockingStateFor(runId);
    expect(blocking).toEqual({ kind: 'none' });

    // PIN THE QUERY SHAPE: the consumed-responders and open-opportunity
    // lookups must be index searches, never table scans.
    const submissionPlan = store.db.prepare("EXPLAIN QUERY PLAN SELECT opportunity_id, delegate_id FROM delegate_action_submissions WHERE run_id=? AND opportunity_id=? AND status='consumed'").all(runId, windowId) as Array<{ detail: string }>;
    expect(submissionPlan.map((row) => row.detail).join('\n')).toContain('idx_submissions_opportunity_status_delegate');
    const opportunityPlan = store.db.prepare("EXPLAIN QUERY PLAN SELECT window_id, delegate_id FROM delegate_action_opportunities WHERE run_id=? AND window_id=? AND status='open'").all(runId, windowId) as Array<{ detail: string }>;
    expect(opportunityPlan.map((row) => row.detail).join('\n')).toContain('idx_opportunities_window_status_delegate');
    store.close();
  });
});
