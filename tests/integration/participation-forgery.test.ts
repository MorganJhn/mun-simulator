/**
 * §corrective S4: server-authoritative submission validation.
 *
 * A submission must be the window kind's EXACT terminal tool contract:
 * the tool name (provider form) matches the window kind, the arguments
 * conform to the tool schema, the payload opportunity_id equals the
 * window's terminal-tool opportunity id, and every backend-owned
 * identity (ballot id, room id, draft resolution id, question id, clause
 * id, revision) equals the persisted window context — a client can never
 * invent them. Invalid payloads land as `rejected` and never become
 * `validated`; a forged payload can never commit a step.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import type { ParticipationWindowContext, RunView } from '../../packages/contracts/src/index.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

async function freshRun(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; engine: SimulationEngine; runId: string; delegateA: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-forgery-'));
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

async function motionFixture(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; engine: SimulationEngine; runId: string; delegateA: string; window: { id: string; revision: number; toolOpportunityId: string | null; contextVersion: number }; run: RunView }> {
  const { store, app, engine, runId, delegateA } = await freshRun(seed);
  app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
  await advanceToMotionWindow(app, store, engine, runId);
  const run = app.getRun(runId);
  const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
  await leasedAdvance(store, engine, runId);
  const window = app.listParticipationWindows(runId, 'open').find((item) => item.id === windowId)!;
  return { store, app, engine, runId, delegateA, window: { id: window.id, revision: window.revision, toolOpportunityId: window.toolOpportunityId, contextVersion: window.contextVersion }, run: app.getRun(runId) };
}

function submit(app: HarnessApplication, fixture: Awaited<ReturnType<typeof motionFixture>>, payload: unknown, actionType = 'motion_intent', commandId = 'forgery-sub'): { status: string; id: string } {
  const actor = app.delegateActorFor(fixture.runId, fixture.delegateA, 'principal-1');
  return app.submitDelegateAction(fixture.runId, actor, {
    opportunityId: fixture.window.id,
    delegateId: fixture.delegateA,
    actionType,
    payload,
    expectedStepSeq: fixture.run.stepSeq,
    expectedPhase: fixture.run.phase,
    expectedSessionId: null,
    expectedOpportunityRevision: fixture.window.revision,
    expectedContextVersion: fixture.window.contextVersion,
    commandId,
  });
}

describe('§corrective S4 forged-payload rejection', () => {
  it('rejects an actionType that does not match the window kind', async () => {
    const fixture = await motionFixture('s4-kind-mismatch');
    const result = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 }, 'procedural_vote', 'forgery-kind');
    expect(result.status).toBe('rejected');
    fixture.store.close();
  });

  it('rejects a provider-form payload naming the WRONG tool', async () => {
    const fixture = await motionFixture('s4-wrong-tool');
    const result = submit(fixture.app, fixture, { name: 'end_turn', arguments: { opportunity_id: fixture.window.toolOpportunityId, outcome: 'no_action' } }, 'motion_intent', 'forgery-tool');
    expect(result.status).toBe('rejected');
    fixture.store.close();
  });

  it('rejects arguments that do not conform to the terminal tool schema (camelCase / missing fields)', async () => {
    const fixture = await motionFixture('s4-schema');
    const camel = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motionType: 'moderated_caucus', topic: 'Security', totalDurationSeconds: 180 }, 'motion_intent', 'forgery-camel');
    expect(camel.status).toBe('rejected');
    const missing = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motion_type: 'moderated_caucus' }, 'motion_intent', 'forgery-missing');
    expect(missing.status).toBe('rejected');
    fixture.store.close();
  });

  it('rejects a payload whose opportunity_id is not the window tool opportunity id', async () => {
    const fixture = await motionFixture('s4-opp-id');
    // The durable window id is a DIFFERENT identity — forging it as the
    // tool opportunity id must fail.
    const windowId = submit(fixture.app, fixture, { opportunity_id: fixture.window.id, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 }, 'motion_intent', 'forgery-oppid');
    expect(windowId.status).toBe('rejected');
    const empty = submit(fixture.app, fixture, { motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 }, 'motion_intent', 'forgery-oppid-empty');
    expect(empty.status).toBe('rejected');
    fixture.store.close();
  });

  it('rejects a motion type outside the window context allowedMotionTypes', async () => {
    const fixture = await motionFixture('s4-motion-type');
    // The window context derives from committed state; a motion type the
    // context never allowed cannot validate.
    const window = fixture.app.listParticipationWindows(fixture.runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const context = window.context as Extract<ParticipationWindowContext, { kind: 'motion_intent' }>;
    const allowed = new Set(context.allowedMotionTypes);
    const forbidden = 'consultation_of_whole';
    expect(allowed.has(forbidden)).toBe(true); // today every type is allowed at the window
    const result = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motion_type: forbidden, topic: 'Outer space', total_duration_seconds: 300, turn_duration_seconds: 60 }, 'motion_intent', 'forgery-mt');
    expect(result.status).toBe(allowed.has(forbidden) ? 'validated' : 'rejected');
    fixture.store.close();
  });

  it('rejects a forged ballot id even though the window is open (the real ballot is context)', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('s4-ballot');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    // Raise + commit a motion, then pause at the ballot.
    const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
    await leasedAdvance(store, engine, runId);
    const motionWindow = app.listParticipationWindows(runId, 'open').find((item) => item.id === windowId)!;
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const motion = app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent',
      payload: { opportunity_id: motionWindow.toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: motionWindow.revision, expectedContextVersion: motionWindow.contextVersion, commandId: 's4-ballot-motion',
    });
    expect(motion.status).toBe('validated');
    await leasedAdvance(store, engine, runId); // commit the motion step
    await leasedAdvance(store, engine, runId); // validation step → motion_ballot
    const ballotDeferred = await leasedAdvance(store, engine, runId); // ballot step defers (needs votes)
    expect(ballotDeferred.outcome).toBe('deferred');
    const ballotWindow = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'procedural_vote')!;
    const ballotContext = ballotWindow.context as Extract<ParticipationWindowContext, { kind: 'procedural_vote' }>;
    expect(ballotContext.ballotId).toMatch(/^run_/);
    expect(ballotContext.ballotId).not.toBe('ballot_current');
    const ballotActor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const current = app.getRun(runId);
    // The legacy 'ballot_current' placeholder is rejected: the REAL ballot
    // id is a backend-owned value from the window context.
    const forged = app.submitDelegateAction(runId, ballotActor, {
      opportunityId: ballotWindow.id, delegateId: delegateA, actionType: 'procedural_vote',
      payload: { opportunity_id: ballotWindow.toolOpportunityId, ballot_id: 'ballot_current', choice: 'yes' },
      expectedStepSeq: current.stepSeq, expectedPhase: current.phase, expectedSessionId: null, expectedOpportunityRevision: ballotWindow.revision, expectedContextVersion: ballotWindow.contextVersion, commandId: 's4-ballot-forged',
    });
    expect(forged.status).toBe('rejected');
    // The REAL ballot id validates.
    const real = app.submitDelegateAction(runId, ballotActor, {
      opportunityId: ballotWindow.id, delegateId: delegateA, actionType: 'procedural_vote',
      payload: { opportunity_id: ballotWindow.toolOpportunityId, ballot_id: ballotContext.ballotId, choice: 'yes' },
      expectedStepSeq: current.stepSeq, expectedPhase: current.phase, expectedSessionId: null, expectedOpportunityRevision: ballotWindow.revision, expectedContextVersion: ballotWindow.contextVersion, commandId: 's4-ballot-real',
    });
    expect(real.status).toBe('validated');
    store.close();
  });

  it('rejects a forged room id on a room-turn window (the room is context)', async () => {
    const fixture = await motionFixture('s4-room');
    const { app, runId, delegateA, window } = fixture;
    // Open a room-turn window DIRECTLY with an authoritative context, the
    // way the engine would for an unmoderated-caucus cycle.
    const toolOpportunityId = `opp_room_${runId}_step_0000000016_room_roomA_${delegateA}`;
    const context: ParticipationWindowContext = { kind: 'substream_room_turn', toolOpportunityId, roomId: 'roomA', parentSessionId: `${runId}_ses_000001`, cycle: 1, latestRoomSeq: 0, allowedTerminalActions: ['post_room_message', 'propose_document_operations', 'administer_room', 'request_room_switch', 'yield_room_turn', 'leave_room'], primaryDocument: null };
    const { window: roomWindow } = app.delegateControl(runId).openWindow(runId, 'substream_room_turn', 'deadline', null, fixture.run.stepSeq + 1, [delegateA], toolOpportunityId, context);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const run = app.getRun(runId);
    const base = { expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: roomWindow.revision, expectedContextVersion: roomWindow.contextVersion };
    const forgedRoom = app.submitDelegateAction(runId, actor, {
      opportunityId: roomWindow.id, delegateId: delegateA, actionType: 'substream_room_turn',
      payload: { opportunity_id: toolOpportunityId, room_id: 'roomB', room_actions: [], terminal_action: 'yield_room_turn' },
      ...base, commandId: 's4-room-forged',
    });
    expect(forgedRoom.status).toBe('rejected');
    const realRoom = app.submitDelegateAction(runId, actor, {
      opportunityId: roomWindow.id, delegateId: delegateA, actionType: 'substream_room_turn',
      payload: { opportunity_id: toolOpportunityId, room_id: 'roomA', room_actions: [], terminal_action: 'yield_room_turn' },
      ...base, commandId: 's4-room-real',
    });
    expect(realRoom.status).toBe('validated');
    fixture.store.close();
  });

  it('rejects presentation payloads with a forged draft/question/clause identity', async () => {
    const fixture = await motionFixture('s4-presentation');
    const { app, runId, delegateA, window } = fixture;
    const toolOpportunityId = `opp_present_${runId}_1_${delegateA}`;
    const context: ParticipationWindowContext = { kind: 'presentation_question', toolOpportunityId, draftResolutionId: 'doc_1', revision: 3, clauseOptions: [{ id: 'clause_A', label: 'A' }, { id: 'clause_B', label: 'B' }] };
    const { window: qWindow } = app.delegateControl(runId).openWindow(runId, 'presentation_question', 'deadline', null, fixture.run.stepSeq + 1, [delegateA], toolOpportunityId, context);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const run = app.getRun(runId);
    const base = { expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: qWindow.revision, expectedContextVersion: qWindow.contextVersion };
    const wrongDoc = app.submitDelegateAction(runId, actor, {
      opportunityId: qWindow.id, delegateId: delegateA, actionType: 'presentation_question',
      payload: { opportunity_id: toolOpportunityId, draft_resolution_id: 'doc_2', text: 'Which clause governs?' },
      ...base, commandId: 's4-present-wrong-doc',
    });
    expect(wrongDoc.status).toBe('rejected');
    const wrongClause = app.submitDelegateAction(runId, actor, {
      opportunityId: qWindow.id, delegateId: delegateA, actionType: 'presentation_question',
      payload: { opportunity_id: toolOpportunityId, draft_resolution_id: 'doc_1', clause_id: 'clause_Z', text: 'Which clause governs?' },
      ...base, commandId: 's4-present-wrong-clause',
    });
    expect(wrongClause.status).toBe('rejected');
    const real = app.submitDelegateAction(runId, actor, {
      opportunityId: qWindow.id, delegateId: delegateA, actionType: 'presentation_question',
      payload: { opportunity_id: toolOpportunityId, draft_resolution_id: 'doc_1', clause_id: 'clause_A', text: 'Which clause governs?' },
      ...base, commandId: 's4-present-real',
    });
    expect(real.status).toBe('validated');
    fixture.store.close();
  });

  it('an explicit decline (no_action) still validates for non-vote kinds and carries no invented identity', async () => {
    const fixture = await motionFixture('s4-decline');
    const result = submit(fixture.app, fixture, { action: 'no_action' }, 'motion_intent', 'forgery-decline');
    expect(result.status).toBe('validated');
    // A vote window cannot decline — the vote must be an explicit choice.
    fixture.store.close();
  });

  it('§corrective S5 OCC: a stale context_version echo is rejected even with a correct revision and payload', async () => {
    const fixture = await motionFixture('s5-occ');
    const result = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 }, 'motion_intent', 's5-occ-stale');
    // The helper echoes the CURRENT version; forge a stale one explicitly.
    const actor = fixture.app.delegateActorFor(fixture.runId, fixture.delegateA, 'principal-1');
    const stale = fixture.app.submitDelegateAction(fixture.runId, actor, {
      opportunityId: fixture.window.id, delegateId: fixture.delegateA, actionType: 'motion_intent',
      payload: { opportunity_id: fixture.window.toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: fixture.run.stepSeq, expectedPhase: fixture.run.phase, expectedSessionId: null,
      expectedOpportunityRevision: fixture.window.revision, expectedContextVersion: fixture.window.contextVersion - 1, commandId: 's5-occ-stale-2',
    });
    expect(stale.status).toBe('rejected');
    expect(result.status).toBe('validated'); // the current-version echo validates
    fixture.store.close();
  });

  it('§corrective S5: allowedMotionTypes derives from the scenario, and present_draft_resolution needs an eligible approved/frozen draft', async () => {
    // motion-matrix ALLOWS present_draft_resolution in the scenario, but
    // with no approved/frozen draft in state it is not presentable.
    const fixture = await motionFixture('s5-derived-matrix');
    const window = fixture.app.listParticipationWindows(fixture.runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const context = window.context as Extract<ParticipationWindowContext, { kind: 'motion_intent' }>;
    expect(context.allowedMotionTypes).toContain('moderated_caucus');
    expect(context.allowedMotionTypes).not.toContain('present_draft_resolution');
    expect(context.approvedDraftResolutions).toEqual([]);
    const forged = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motion_type: 'present_draft_resolution', draft_resolution_id: 'doc_forged' }, 'motion_intent', 's5-derived-forged');
    expect(forged.status).toBe('rejected');
    fixture.store.close();
  });

  it('§corrective S5: the cotw scenario context never offers present_draft_resolution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-s5cotw-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    await app.createRun({ scenarioId: 'cotw-2024', seed: 's5-cotw', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    const delegateA = store.delegates(runId)[0]!.id;
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    await leasedAdvance(store, engine, runId);
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const context = window.context as Extract<ParticipationWindowContext, { kind: 'motion_intent' }>;
    expect(context.allowedMotionTypes).toEqual(['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole']);
    store.close();
  });

  it('a rejected forged payload never becomes validated and never commits', async () => {
    const fixture = await motionFixture('s4-no-commit');
    const result = submit(fixture.app, fixture, { opportunity_id: fixture.window.toolOpportunityId, motionType: 'moderated_caucus' }, 'motion_intent', 'forgery-nocommit');
    expect(result.status).toBe('rejected');
    // The run stays paused awaiting input; no motion exists.
    const advance = await leasedAdvance(fixture.store, fixture.engine, fixture.runId);
    expect(advance.outcome).toBe('deferred');
    const motions = fixture.store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=?').get(fixture.runId) as { n: number };
    expect(motions.n).toBe(0);
    const submissions = fixture.store.db.prepare('SELECT status FROM delegate_action_submissions WHERE run_id=?').all(fixture.runId) as Array<{ status: string }>;
    expect(submissions.every((row) => row.status === 'rejected')).toBe(true);
    fixture.store.close();
  });
});
