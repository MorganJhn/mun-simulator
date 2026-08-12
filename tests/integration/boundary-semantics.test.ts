/**
 * §audit CTRL-04 (§14): `run boundary` means the same thing per session kind.
 * control-service.isNaturalBoundary delegates to the ACTIVE session's own
 * handler predicate; the hard-coded step-type list is demoted to the
 * non-session procedural fallback. Unit tests pin the wiring per kind; the
 * coordinator e2e drives boundary mode to a real pause inside a moderated,
 * an unmoderated, and a consultation-of-the-whole session.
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

describe('§14 boundary semantics per session kind (CTRL-04)', () => {
  it('delegates to the active session handler for every registered kind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-bound-unit-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'bound-unit', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    // Direct predicate check: craft the persisted state's activeSession per
    // kind/stage and assert the SAME handler semantics control execution uses.
    const cases: Array<{ kind: string; stage: string; expected: boolean }> = [
      { kind: 'moderated_caucus', stage: 'opening', expected: false },
      { kind: 'moderated_caucus', stage: 'floor_window', expected: true },
      { kind: 'moderated_caucus', stage: 'closing', expected: true },
      { kind: 'unmoderated_caucus', stage: 'cycle_settlement', expected: true },
      { kind: 'unmoderated_caucus', stage: 'speaking', expected: false },
      { kind: 'consultation_of_whole', stage: 'floor_window', expected: true },
      { kind: 'consultation_of_whole', stage: 'speaking', expected: false },
      { kind: 'draft_resolution_presentation', stage: 'question_window', expected: true },
      { kind: 'draft_resolution_presentation', stage: 'closing', expected: true },
      { kind: 'draft_resolution_presentation', stage: 'presenting', expected: false },
    ];
    for (const entry of cases) {
      store.db.prepare("UPDATE runs SET state_json = ? WHERE id = ?").run(
        JSON.stringify({ activeSession: { id: `s_${entry.kind}`, kind: entry.kind, stage: entry.stage, status: 'running', topic: 'x', totalSeconds: 300, remainingSeconds: 300, origin: { type: 'motion' }, suspendedPhase: 'motion_validation', returnPhase: 'motion_window', openedStepSeq: 1 } }),
        runId,
      );
      expect(app.controlView(runId) !== undefined && app.isNaturalBoundaryFor(runId)).toBe(entry.expected);
    }
    store.close();
  });

  it('non-session procedural boundaries still pause in boundary mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-bound-ns-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: 'bound-ns', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    store.db.prepare("UPDATE runs SET state_json = ? WHERE id = ?").run(JSON.stringify({ activeSession: null }), runId);
    // preparation.completed / motion.ordered remain procedural boundaries.
    for (const type of ['preparation.completed', 'motion.ordered', 'caucus.fallback', 'motion.ballot_closed']) {
      store.db.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(`${runId}_step_bnd`, runId, 1, type, 'committed', type, new Date().toISOString(), new Date().toISOString());
      expect(app.isNaturalBoundaryFor(runId)).toBe(true);
      store.db.prepare('DELETE FROM resolution_steps WHERE id=?').run(`${runId}_step_bnd`);
    }
    store.close();
  });
});

/** Domain-form motion payloads for the three e2e session kinds. */
function motionFor(kind: string, opportunityId: string): Record<string, unknown> {
  if (kind === 'moderated_caucus') return { opportunity_id: opportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 };
  if (kind === 'unmoderated_caucus') return { opportunity_id: opportunityId, motion_type: 'unmoderated_caucus', purpose: 'Informal exchange', total_duration_seconds: 300 };
  return { opportunity_id: opportunityId, motion_type: 'consultation_of_whole', topic: 'Outer space', total_duration_seconds: 300, turn_duration_seconds: 60 };
}

// §corrective S4: payloads carry the window's terminal-tool opportunity id
// and backend-owned ids from the persisted window context (never the durable
// window id, never placeholders).
function sessionPayloadFor(window: Record<string, unknown>): Record<string, unknown> {
  const toolOpportunityId = String(window.tool_opportunity_id ?? '');
  let context: Record<string, unknown> = {};
  try { context = JSON.parse(String(window.context_json ?? '{}')) as Record<string, unknown>; } catch { context = {}; }
  switch (String(window.kind)) {
    case 'motion_intent': return { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 };
    case 'recognized_speech': return { opportunity_id: toolOpportunityId, text: 'Remarks.' };
    case 'floor_request': return { opportunity_id: toolOpportunityId };
    case 'procedural_vote': return { opportunity_id: toolOpportunityId, ballot_id: typeof context.ballotId === 'string' ? context.ballotId : 'ballot_current', choice: 'yes' };
    case 'substream_room_turn': return { opportunity_id: toolOpportunityId, room_id: typeof context.roomId === 'string' ? context.roomId : '', room_actions: [], terminal_action: 'yield_room_turn' };
    default: return { opportunity_id: toolOpportunityId };
  }
}

describe('§14 coordinator boundary pauses per session kind (CTRL-04 e2e)', () => {
  it.each([
    ['moderated_caucus', ['floor_window', 'closing']],
    ['unmoderated_caucus', ['cycle_settlement', 'closing']],
    ['consultation_of_whole', ['floor_window', 'closing']],
  ] as [string, string[]][])('boundary mode pauses inside the %s session', { timeout: 100_000 }, async (motionType, boundaryStages) => {
    const root = mkdtempSync(join(tmpdir(), 'mun-bound-e2e-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'motion-matrix', seed: `bound-e2e-${motionType}`, mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    const delegateA = store.delegates(runId)[0]!.id;
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) await leasedAdvance(store, engine, runId);
    // Submit the motion of the desired kind (the only motion raised → it wins).
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    const run = app.getRun(runId);
    const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
    const motionWindow = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent', payload: motionFor(motionType, motionWindow.toolOpportunityId!),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: motionWindow.contextVersion, commandId: `bound-${motionType}`,
    });
    expect(submitted.status).toBe('validated');
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('committed');
    expect(app.getRun(runId).phase).toBe('motion_validation');

    // Boundary mode from here; drive through deferrals and non-session
    // boundary pauses until the run pauses INSIDE the session.
    app.applyControl(runId, 'start_auto', 'boundary');
    let found: string | null = null;
    let submissions = 0;
    for (let i = 0; i < 400 && found === null; i += 1) {
      // Pace the poll: the coordinator reacts to the persisted intent
      // asynchronously; a tight spin never lets it start the next step.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      const control = app.controlView(runId);
      const current = app.getRun(runId);
      if (current.status === 'completed' || current.status === 'failed') break;
      if (control.desiredState !== 'paused') continue;
      const state = store.state(runId) as { activeSession: { kind: string; stage: string } | null };
      const session = state.activeSession;
      if (session && boundaryStages.includes(session.stage)) {
        found = session.stage;
        break;
      }
      if (control.blockingReason === 'awaiting_delegate_input') {
        // A human deferral (ballot, floor, speech — inside or before the
        // session): submit the domain-form payload, then keep going.
        const windows = store.participationWindowRows(runId, 'open');
        const window = windows.find((row) => {
          const required = JSON.parse(String(row.required_delegate_ids ?? '[]')) as string[];
          return required.includes(delegateA);
        });
        if (!window) throw new Error('Paused awaiting input without an open window for A');
        submissions += 1;
        const actor2 = app.delegateActorFor(runId, delegateA, 'principal-1');
        app.submitDelegateAction(runId, actor2, {
          opportunityId: String(window.id), delegateId: delegateA, actionType: String(window.kind), payload: sessionPayloadFor(window),
          expectedStepSeq: current.stepSeq, expectedPhase: current.phase,
          expectedSessionId: (store.state(runId) as { activeSession: { id: string } | null }).activeSession?.id ?? null,
          expectedOpportunityRevision: Number(window.revision ?? 1),
          expectedContextVersion: Number(window.context_version ?? 1), commandId: `bound-sub-${submissions}`,
        });
      }
      // Continue boundary execution toward the session (a non-session pause
      // such as motion.ordered, or a deferral, is not the target).
      app.applyControl(runId, 'start_auto', 'boundary');
    }
    expect(found).not.toBeNull();
    expect(boundaryStages).toContain(found);
    store.close();
  });
});
