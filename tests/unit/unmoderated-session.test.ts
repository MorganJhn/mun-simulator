import { describe, expect, it } from 'vitest';
import { unmoderatedCaucusHandler } from '../../packages/application/src/sessions/unmoderated-caucus.js';
import { DEFAULT_ROOM_LIMITS } from '../../packages/domain/src/deliberation-room.js';
import type { UnmoderatedCaucusSession } from '../../packages/domain/src/session.js';
import type { RoomPlanContext } from '../../packages/application/src/deliberation-room-context.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';
import type { RunView } from '../../packages/contracts/src/index.js';

const makeSession = (overrides: Partial<UnmoderatedCaucusSession> = {}): UnmoderatedCaucusSession => ({
  id: 'sess_1',
  kind: 'unmoderated_caucus',
  stage: 'cycle_settlement',
  status: 'active',
  topic: 'Orbital transparency',
  totalSeconds: 300,
  remainingSeconds: 150,
  origin: { type: 'scenario_fallback' },
  suspendedPhase: 'motion_window',
  returnPhase: 'motion_window',
  openedStepSeq: 10,
  purpose: 'Draft the verification annex',
  cycle: 2,
  maxCycles: 2,
  secondsPerCycle: 150,
  activeRoomIds: [],
  dormantRoomIds: [],
  workingPaperIds: [],
  finalCycle: true,
  dispatchedTurnsThisCycle: 0,
  messagesThisCycle: 0,
  roomlessTurnsUsedThisCycle: 0,
  ...overrides,
});

const emptyContext = (cycle: number): RoomPlanContext => ({
  runId: 'run_1',
  sessionId: 'sess_1',
  stepSeq: 40,
  cycle,
  finalCycle: cycle >= 2,
  nowMs: 0,
  runSeed: 'seed',
  maxConcurrentCalls: 2,
  cap: 3,
  limits: DEFAULT_ROOM_LIMITS,
  documentCount: 0,
  rooms: new Map(),
  memberships: new Map(),
  presence: new Map(),
  runtime: new Map(),
  budgets: new Map(),
  latestMessages: new Map(),
  workspaceLinks: [],
  documents: new Map(),
  documentContents: new Map(),
  documentRevisions: new Map(),
  openConflicts: new Map(),
  opportunities: [],
  decisionsThisCycle: 0,
  wakesThisCycle: new Map(),
  delegates: [],
});

const settle = (session: UnmoderatedCaucusSession, cycle: number) => {
  const run = { id: 'run_1', stepSeq: 40, status: 'active' } as unknown as RunView;
  const state: ProceduralState = {
    prepared: [],
    preparationContinuations: {},
    preparationFinalizations: {},
    preparationSourceReads: {},
    motionIds: [],
    orderedMotionIds: [],
    motionCursor: 0,
    selectedMotionId: null,
    activeSession: session,
    sessionCount: 1,
  };
  return unmoderatedCaucusHandler.reduce({
    run,
    state,
    session,
    delegates: [],
    outcomes: [],
    context: {
      pointsEnabled: false,
      latestPublic: 0,
      priorEvents: 0,
      completion: { maxSessions: 1 },
      cotwEmptyFloor: 'allow_one_retry',
      rooms: emptyContext(cycle),
    },
  });
};

describe('cycle settlement routing', () => {
  it('decrements the parent clock exactly once per committed settlement', () => {
    const session = makeSession({ cycle: 1, maxCycles: 2, remainingSeconds: 300, stage: 'cycle_settlement' });
    const decision = settle(session, 1);
    expect(decision.type).toBe('substream.cycle_settled');
    expect(session.remainingSeconds).toBe(150);
    expect(session.stage).toBe('cycle_open');
    expect(session.cycle).toBe(2);
    // The final cycle's constraints apply during the cycle: the flag flips
    // when the last cycle OPENS, not at its settlement.
    expect(session.finalCycle).toBe(true);
  });

  it('routes the final settlement to final consolidation', () => {
    const session = makeSession({ cycle: 2, maxCycles: 2, remainingSeconds: 150, dispatchedTurnsThisCycle: 1 });
    const decision = settle(session, 2);
    expect(decision.type).toBe('substream.cycle_settled');
    expect(session.remainingSeconds).toBe(0);
    expect(session.stage).toBe('final_consolidation');
    expect(session.finalCycle).toBe(true);
  });

  it('closes early when a settled cycle from the second one on had no dispatches and no messages', () => {
    const session = makeSession({ cycle: 2, maxCycles: 2, remainingSeconds: 150, dispatchedTurnsThisCycle: 0, messagesThisCycle: 0 });
    const decision = settle(session, 2);
    expect(decision.type).toBe('substream.cycle_idle_closed');
    expect(session.stage).toBe('closing');
    // Idle closure must NOT consume parent simulated time.
    expect(session.remainingSeconds).toBe(150);
  });

  it('does not idle-close cycle one (the roomless creation cycle)', () => {
    const session = makeSession({ cycle: 1, maxCycles: 2, remainingSeconds: 300, dispatchedTurnsThisCycle: 0, messagesThisCycle: 0 });
    const decision = settle(session, 1);
    expect(decision.type).toBe('substream.cycle_settled');
    expect(session.stage).toBe('cycle_open');
  });

  it('closes into a fresh motion window when completion policy allows more sessions', () => {
    const session = makeSession({ stage: 'closing', status: 'closing', cycle: 2 });
    const run = { id: 'run_1', stepSeq: 60, status: 'active' } as unknown as RunView;
    const state: ProceduralState = {
      prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {},
      motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: session, sessionCount: 1,
    };
    const decision = unmoderatedCaucusHandler.reduce({
      run, state, session, delegates: [], outcomes: [],
      context: { pointsEnabled: false, latestPublic: 0, priorEvents: 0, completion: { maxSessions: null }, cotwEmptyFloor: 'allow_one_retry', rooms: emptyContext(2) },
    });
    expect(decision.type).toBe('session.closed');
    expect(decision.phase).toBe('motion_window');
    expect(state.activeSession).toBeNull();
    // The parent session row update rides the close effect.
    expect(decision.effects?.sessionCloses).toEqual([{ sessionId: 'sess_1', reason: 'session.closed', finalStateJson: expect.stringContaining('"status":"closed"') }]);
  });

  it('completes the run when the explicit completion policy is reached', () => {
    const session = makeSession({ stage: 'closing', status: 'closing', cycle: 2 });
    const run = { id: 'run_1', stepSeq: 60, status: 'active' } as unknown as RunView;
    const state: ProceduralState = {
      prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {},
      motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: session, sessionCount: 1,
    };
    const decision = unmoderatedCaucusHandler.reduce({
      run, state, session, delegates: [], outcomes: [],
      context: { pointsEnabled: false, latestPublic: 0, priorEvents: 0, completion: { maxSessions: 1 }, cotwEmptyFloor: 'allow_one_retry', rooms: emptyContext(2) },
    });
    expect(decision.type).toBe('run.completed');
    expect(decision.status).toBe('completed');
  });

  it('expires open opportunities at the boundary', () => {
    const session = makeSession({ cycle: 1, maxCycles: 2, remainingSeconds: 300 });
    const run = { id: 'run_1', stepSeq: 40, status: 'active' } as unknown as RunView;
    const state: ProceduralState = {
      prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {},
      motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: session, sessionCount: 1,
    };
    const context = emptyContext(1);
    context.opportunities = [
      { id: 'opp_room_run_1_step_0000000030_room_run_1_0000000020_0001_del_1', runId: 'run_1', windowId: 'win_run_1_000006_000030', delegateId: 'del_1', actionKind: 'substream_room_turn', contextSnapshotId: 'snap_1', contextHash: 'h', status: 'open', cycle: 1, roomId: 'room_run_1_0000000020_0001', createdStepSeq: 30, submissionJson: null },
    ];
    const decision = unmoderatedCaucusHandler.reduce({
      run, state, session, delegates: [], outcomes: [],
      context: { pointsEnabled: false, latestPublic: 0, priorEvents: 0, completion: { maxSessions: 1 }, cotwEmptyFloor: 'allow_one_retry', rooms: context },
    });
    expect(decision.effects?.opportunityUpdates).toEqual([{ id: 'opp_room_run_1_step_0000000030_room_run_1_0000000020_0001_del_1', runId: 'run_1', status: 'expired', stepSeq: 41 }]);
  });
});
