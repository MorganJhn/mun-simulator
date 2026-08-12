/**
 * §audit CTRL-03 (§13): the participation surface is executable end to end —
 * a single human delegate carries a full run across every durable
 * opportunity the motion-matrix scenario opens (motion window, session
 * speeches/floor requests, procedural ballots), submitting domain-form
 * payloads at each deferral. The run must COMPLETE.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

/** §corrective S4: tool arguments per window kind (the same payloads the web
 * participation forms build — pinned by the unit schema tests). The payload
 * carries the window's terminal-tool opportunity id and backend-owned ids
 * from the persisted window context — never the durable window id, never
 * placeholders. */
function payloadFor(window: Record<string, unknown>): Record<string, unknown> {
  const toolOpportunityId = String(window.tool_opportunity_id ?? '');
  let context: Record<string, unknown> = {};
  try { context = JSON.parse(String(window.context_json ?? '{}')) as Record<string, unknown>; } catch { context = {}; }
  switch (String(window.kind)) {
    case 'motion_intent':
      return { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 };
    case 'recognized_speech':
      return { opportunity_id: toolOpportunityId, text: 'Distinguished delegates, we must act on transparency and verification.' };
    case 'floor_request':
      return { opportunity_id: toolOpportunityId };
    case 'procedural_vote':
      return { opportunity_id: toolOpportunityId, ballot_id: typeof context.ballotId === 'string' ? context.ballotId : 'ballot_current', choice: 'yes' };
    case 'substream_room_turn':
      return { opportunity_id: toolOpportunityId, room_id: typeof context.roomId === 'string' ? context.roomId : '', room_actions: [], terminal_action: 'yield_room_turn' };
    default:
      return { opportunity_id: toolOpportunityId };
  }
}

describe('§13 executable participation surface (CTRL-03)', () => {
  it('a human delegate completes the run by submitting at every deferral', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-forms-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'forms-e2e', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    const delegateA = store.delegates(runId)[0]!.id;

    // Reach the motion window with agents, then switch A to human.
    for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
      const result = await leasedAdvance(store, engine, runId);
      if (result.outcome === 'deferred') throw new Error('deferred before the motion window');
    }
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');

    const consumed = new Map<string, number>();
    let advances = 0;
    let submissions = 0;
    while (advances < 160) {
      const run = app.getRun(runId);
      if (run.status === 'completed' || run.status === 'failed') break;
      const control = app.controlView(runId);
      if (control.desiredState === 'paused' && control.blockingReason === 'awaiting_delegate_input') {
        // A deferral is pending: submit for A against the open window that
        // names A. The next advance consumes the submission (the same
        // resume path the server route uses — no explicit resume needed).
        const windows = store.participationWindowRows(runId, 'open');
        const window = windows.find((row) => {
          const required = JSON.parse(String(row.required_delegate_ids ?? '[]')) as string[];
          return required.includes(delegateA);
        });
        if (!window) throw new Error('Run paused on delegate input but no window names the human delegate');
        const opportunityId = String(window.id);
        const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
        submissions += 1;
        const submitted = app.submitDelegateAction(runId, actor, {
          opportunityId,
          delegateId: delegateA,
          actionType: String(window.kind),
          payload: payloadFor(window),
          expectedStepSeq: run.stepSeq,
          expectedPhase: run.phase,
          expectedSessionId: (store.state(runId) as { activeSession: { id: string } | null }).activeSession?.id ?? null,
          expectedOpportunityRevision: Number(window.revision ?? 1),
          expectedContextVersion: Number(window.context_version ?? 1),
          commandId: `forms-${submissions}`,
        });
        expect(submitted.status).toBe('validated');
      }
      const result = await leasedAdvance(store, engine, runId);
      advances += 1;
      if (result.outcome === 'committed') {
        // Tally consumed submissions by their original window kind.
        const consumedRows = store.db.prepare("SELECT action_type FROM delegate_action_submissions WHERE run_id=? AND status='consumed'").all(runId) as Array<{ action_type: string }>;
        for (const row of consumedRows) consumed.set(row.action_type, (consumed.get(row.action_type) ?? 0) + 1);
      }
    }

    const run = app.getRun(runId);
    expect(run.status).toBe('completed');
    // The human's motion and ballot vote were consumed (the authoritative
    // outcomes of the run).
    expect(consumed.get('motion_intent') ?? 0).toBeGreaterThanOrEqual(1);
    expect(consumed.get('procedural_vote') ?? 0).toBeGreaterThanOrEqual(1);
    // The human's ballot choice is the committed one.
    const motion = store.db.prepare('SELECT payload_json FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').all(runId, delegateA) as Array<{ payload_json: string }>;
    expect(motion.length).toBeGreaterThan(0);
    expect(JSON.parse(motion[0]!.payload_json)).toMatchObject({ motionType: 'moderated_caucus', topic: 'Security' });
    // At least one human speech or floor request was consumed along the way.
    const speechOrFloor = (consumed.get('recognized_speech') ?? 0) + (consumed.get('floor_request') ?? 0);
    expect(speechOrFloor).toBeGreaterThan(0);
    store.close();
  });
});
