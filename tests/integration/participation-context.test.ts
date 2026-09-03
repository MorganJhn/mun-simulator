/**
 * §corrective S5: the participation window carries the TERMINAL-TOOL
 * opportunity identity and the AUTHORITATIVE typed execution context.
 *
 * Proves:
 * - the durable window id and the tool opportunity id are distinct;
 * - the motion window context exposes allowed motion types and approved
 *   draft resolutions;
 * - a submission whose PAYLOAD uses the context tool opportunity id (while
 *   ADDRESSING the durable window id) validates and commits;
 * - the procedural-vote window context carries the REAL ballot id — the
 *   'ballot_current' placeholder is gone;
 * - room-turn context binds room identity from committed state.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import type { ParticipationWindowContext } from '../../packages/contracts/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

async function freshRun(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; engine: SimulationEngine; runId: string; delegateA: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-s5ctx-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
  return { store, app, engine, runId, delegateA: app.store.delegates(runId)[0]!.id };
}

async function advanceToMotionWindow(app: HarnessApplication, store: HarnessDatabase, engine: SimulationEngine, runId: string): Promise<void> {
  for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
    const result = await leasedAdvance(store, engine, runId);
    if (result.outcome === 'deferred') throw new Error('Run deferred before the motion window.');
  }
  if (app.getRun(runId).phase !== 'motion_window') throw new Error('Run did not reach the motion window.');
}

const motionPayload = { motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 };

describe('participation window context (§corrective S5)', () => {
  it('the tool opportunity id is distinct from the durable window id and the motion context is authoritative', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('s5-motion-context');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.id === windowId);
    expect(window).toBeDefined();
    // §7.1: the terminal-tool opportunity id is a SEPARATE identity.
    expect(window!.toolOpportunityId).not.toBe(windowId);
    expect(window!.toolOpportunityId).toMatch(/^opp_/);
    expect(window!.contextVersion).toBe(1);
    expect(window!.context).not.toBeNull();
    const context = window!.context as Extract<ParticipationWindowContext, { kind: 'motion_intent' }>;
    expect(context.kind).toBe('motion_intent');
    expect(context.toolOpportunityId).toBe(window!.toolOpportunityId);
    expect(context.allowedMotionTypes).toContain('moderated_caucus');
    expect(context.allowedMotionTypes).toContain('consultation_of_whole');
    // §corrective S5: a submission ADDRESSING the window id whose PAYLOAD
    // carries the tool opportunity id validates and commits the motion.
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: windowId,
      delegateId: delegateA,
      actionType: 'motion_intent',
      payload: { ...motionPayload, opportunity_id: context.toolOpportunityId },
      expectedStepSeq: run.stepSeq,
      expectedPhase: run.phase,
      expectedSessionId: null,
      expectedOpportunityRevision: window!.revision,
      expectedContextVersion: window!.contextVersion,
      commandId: 's5-sub-1',
    });
    expect(submitted.status).toBe('validated');
    const committed = await leasedAdvance(store, engine, runId);
    expect(committed.outcome).toBe('committed');
    const motion = (store.db.prepare('SELECT motion_type, payload_json FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').get(runId, delegateA) as { motion_type: string; payload_json: string } | undefined);
    expect(motion).toBeDefined();
    // The persisted motion is the canonical camelCase form; the submission
    // carrying the tool opportunity id was accepted and validated.
    expect(motion!.motion_type).toBe('moderated_caucus');
    expect(JSON.parse(motion!.payload_json)).toMatchObject({ topic: 'Security' });
    store.close();
  });

  it('the procedural-vote window context carries the REAL ballot id, not ballot_current', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('s5-ballot-context');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
    await leasedAdvance(store, engine, runId); // defers
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.id === windowId)!;
    expect(app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent', payload: { ...motionPayload, opportunity_id: window.toolOpportunityId! },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: window.revision, expectedContextVersion: window.contextVersion, commandId: 's5-sub-2',
    }).status).toBe('validated');
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('committed');
    // Validation step (mechanical) then the ballot phase opens.
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('committed');
    expect(app.getRun(runId).phase).toBe('motion_ballot');
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    const voteWindow = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'procedural_vote');
    expect(voteWindow).toBeDefined();
    const voteContext = voteWindow!.context as Extract<ParticipationWindowContext, { kind: 'procedural_vote' }>;
    expect(voteContext.kind).toBe('procedural_vote');
    expect(voteContext.ballotId).toBe(`${runId}_bal_${String(app.getRun(runId).stepSeq + 1).padStart(6, '0')}`);
    expect(voteContext.ballotId).not.toContain('ballot_current');
    expect(voteContext.motionId).not.toBe('');
    // A vote addressing the window id with the real ballot in the payload validates.
    const voteActor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const vote = app.submitDelegateAction(runId, voteActor, {
      opportunityId: voteWindow!.id, delegateId: delegateA, actionType: 'procedural_vote',
      payload: { opportunity_id: voteWindow!.toolOpportunityId!, ballot_id: voteContext.ballotId, choice: 'yes' },
      expectedStepSeq: app.getRun(runId).stepSeq, expectedPhase: 'motion_ballot', expectedSessionId: null, expectedOpportunityRevision: voteWindow!.revision, expectedContextVersion: voteWindow!.contextVersion, commandId: 's5-sub-3',
    });
    expect(vote.status).toBe('validated');
    store.close();
  });

  it('the room-turn window context binds room identity from committed state', async () => {
    // An unmoderated caucus with one human-controlled delegate: the human's
    // motion + vote are submitted manually (the agent delegates are
    // scripted), the ballot passes, and the room-turn dispatch defers on
    // the human with a substream_room_turn window carrying the room context.
    const root = mkdtempSync(join(tmpdir(), 'mun-s5ctx-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const scripting: Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }> = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [index + 1, { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 }]),
    );
    const run = await app.createRun({ scenarioId: 'substream-2024', seed: 's5-room-1', mode: 'mock', mockProfile: 'happy_path', mockScripting: { motionByRosterPosition: scripting } });
    const delegateA = store.delegates(run.id)[0]!.id;
    app.assignDelegateController(run.id, delegateA, 'human', 'principal-1');

    // Advance to the motion window; the human's motion window opens.
    let done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id));
    let guard = 0;
    while (app.getRun(run.id).phase !== 'motion_window' && guard < 120) { done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id)); guard += 1; }
    expect(app.getRun(run.id).phase).toBe('motion_window');
    const runView = app.getRun(run.id);
    const motionWindowId = `win_${run.id}_motion_intent_${runView.stepSeq + 1}`;
    done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id)); // defers on the human's motion
    const motionWindow = app.listParticipationWindows(run.id, 'open').find((item) => item.id === motionWindowId)!;
    const motionContext = motionWindow.context as Extract<ParticipationWindowContext, { kind: 'motion_intent' }>;
    const actor = app.delegateActorFor(run.id, delegateA, 'principal-1');
    expect(app.submitDelegateAction(run.id, actor, {
      opportunityId: motionWindowId, delegateId: delegateA, actionType: 'motion_intent',
      payload: { motion_type: 'unmoderated_caucus', purpose: 'Draft the verification annex', total_duration_seconds: 300, opportunity_id: motionContext.toolOpportunityId },
      expectedStepSeq: app.getRun(run.id).stepSeq, expectedPhase: 'motion_window', expectedSessionId: null, expectedOpportunityRevision: motionWindow.revision, expectedContextVersion: motionWindow.contextVersion, commandId: 's5-room-sub-1',
    }).status).toBe('validated');
    done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id)); // motion step commits
    done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id)); // validation step commits → motion_ballot
    expect(app.getRun(run.id).phase).toBe('motion_ballot');
    done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id)); // defers on the human's vote
    const voteWindow = app.listParticipationWindows(run.id, 'open').find((item) => item.kind === 'procedural_vote')!;
    const voteContext = voteWindow.context as Extract<ParticipationWindowContext, { kind: 'procedural_vote' }>;
    expect(app.submitDelegateAction(run.id, actor, {
      opportunityId: voteWindow.id, delegateId: delegateA, actionType: 'procedural_vote',
      payload: { opportunity_id: voteWindow.toolOpportunityId!, ballot_id: voteContext.ballotId, choice: 'yes' },
      expectedStepSeq: app.getRun(run.id).stepSeq, expectedPhase: 'motion_ballot', expectedSessionId: null, expectedOpportunityRevision: voteWindow.revision, expectedContextVersion: voteWindow.contextVersion, commandId: 's5-room-sub-2',
    }).status).toBe('validated');
    // The ballot commits; the unmoderated caucus session opens; the room
    // turn dispatch defers on the human delegate (the dispatch is a
    // deterministic ranking per (seed, step) — 's5-room-1' places the
    // human in the cycle-1 roomless pool). Scan step by step so the open
    // window is never skipped by a multi-step advance.
    done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id));
    guard = 0;
    let roomWindow;
    while (guard < 60) {
      roomWindow = app.listParticipationWindows(run.id, 'open').find((item) => item.kind === 'substream_room_turn');
      if (roomWindow !== undefined) break;
      if (app.getRun(run.id).status === 'completed') break;
      done = (app.applyControl(run.id, 'play_next'), await app.coordinator.waitForIdle(run.id), app.getRun(run.id));
      guard += 1;
    }
    expect(roomWindow).toBeDefined();
    if (!roomWindow) throw new Error('expected an open substream_room_turn window');
    const roomContext = roomWindow.context as Extract<ParticipationWindowContext, { kind: 'substream_room_turn' }>;
    expect(roomContext.kind).toBe('substream_room_turn');
    expect(roomContext.roomId).not.toBe('');
    expect(roomContext.parentSessionId).not.toBe('');
    expect(roomContext.allowedTerminalActions.length).toBeGreaterThan(0);
    expect(roomContext.latestRoomSeq).toBeGreaterThanOrEqual(0);
    expect(roomWindow.toolOpportunityId).not.toBe(roomWindow.id);
    done; // unused guard against lint
    store.close();
  });
});
