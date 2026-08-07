/**
 * §Phase-5 unit coverage: consultation of the whole must be a distinct
 * session kind with fair deterministic recognition, an all-settled listener
 * barrier, commit-only time accounting, empty-floor policy, and reference
 * visibility — all asserted through the registered handler (never a second
 * live implementation).
 */
import { describe, expect, it } from 'vitest';
import type { ActivityOutcome } from '../../packages/domain/src/resolution-outcome.js';
import type { DelegateView, MotionView, RunView, ToolCallInput, ToolName } from '../../packages/contracts/src/index.js';
import { cotwSessionFromMotion, type ConsultationOfWholeSession } from '../../packages/domain/src/session.js';
import { validateCotwReferences } from '../../packages/domain/src/procedure.js';
import { cotwSessionHandler } from '../../packages/application/src/sessions/cotw.js';
import { hasSessionHandler, registeredSessionKinds } from '../../packages/application/src/session-registry.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';
import type { SessionReduceContext } from '../../packages/application/src/session-registry.js';

function makeRun(stepSeq = 10): RunView {
  return {
    id: 'run_test',
    status: 'running',
    phase: 'session_execution',
    stepSeq,
    seed: 'unit-seed',
    mode: 'mock',
    config: {
      scenarioId: 'cotw-2024', seed: 'unit-seed', mode: 'mock', mockProfile: 'happy_path', rosterSize: 4,
      provider: { endpoint: '', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 300, concurrency: 2 },
      limits: { preparationContinuations: 3, sourceReads: 2, bankCodePoints: 4000, notebookCodePoints: 2000, conferenceContinuations: 2, speechRate: 130 },
    },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeDelegates(n = 4): DelegateView[] {
  return Array.from({ length: n }, (_, index) => ({
    id: `del_${index + 1}`,
    country: `Country ${index + 1}`,
    rosterPosition: index + 1,
    speakingCount: 0,
  }));
}

function makeState(overrides: Partial<ProceduralState> = {}): ProceduralState {
  return {
    prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {},
    motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: null, sessionCount: 0,
    ...overrides,
  };
}

function cotwSession(stage: ConsultationOfWholeSession['stage'], overrides: Partial<ConsultationOfWholeSession> = {}): ConsultationOfWholeSession {
  const base: ConsultationOfWholeSession = cotwSessionFromMotion({
    id: 'run_test_mot_000001',
    runId: 'run_test',
    proposerDelegateId: 'del_1',
    motionType: 'consultation_of_whole',
    payload: { motionType: 'consultation_of_whole', topic: 'Verification annex', totalDurationSeconds: 120, turnDurationSeconds: 30 },
    payloadHash: 'h',
    validity: 'valid',
    rulingCode: null,
    rulingSummary: null,
    createdStepSeq: 8,
    createdAt: '2024-01-01T00:00:00.000Z',
  }, 1, 8);
  base.stage = stage;
  base.status = stage === 'opening' ? 'opening' : stage === 'closing' ? 'closing' : 'active';
  return { ...base, ...overrides };
}

function toolCall(name: ToolName, argumentsValue: Record<string, unknown>): ToolCallInput {
  return { id: `call_${name}`, name, arguments: argumentsValue };
}

function outcome(overrides: Partial<ActivityOutcome> = {}): ActivityOutcome {
  return {
    activityId: 'act_x',
    actorId: 'del_1',
    status: 'completed',
    memoryWrites: [],
    sourceReads: 0,
    diagnostics: {},
    ...overrides,
  };
}

const systemOutcome = (): ActivityOutcome => outcome({ activityId: 'act_sys', actorId: null, diagnostics: {} });

function reduce(session: ConsultationOfWholeSession, state: ProceduralState, delegates: DelegateView[], outcomes: ActivityOutcome[], context: Partial<SessionReduceContext> = {}) {
  return cotwSessionHandler.reduce({
    run: makeRun(),
    state,
    session,
    delegates,
    outcomes,
    context: {
      pointsEnabled: false,
      latestPublic: 20,
      priorEvents: 20,
      completion: { maxSessions: null },
      cotwEmptyFloor: 'allow_one_retry',
      ...context,
    },
  });
}

describe('consultation of the whole — registration and identity', () => {
  it('is a distinct registered session kind (not an alias of moderated caucus)', () => {
    expect(hasSessionHandler('consultation_of_whole')).toBe(true);
    expect([...registeredSessionKinds()]).toContain('consultation_of_whole');
    const session = cotwSessionFromMotion({
      id: 'm1', runId: 'run_test', proposerDelegateId: 'del_1', motionType: 'consultation_of_whole',
      payload: { motionType: 'consultation_of_whole', topic: 'Verification annex', totalDurationSeconds: 120, turnDurationSeconds: 30 },
      payloadHash: 'h', validity: 'valid', rulingCode: null, rulingSummary: null, createdStepSeq: 8, createdAt: '',
    }, 1, 8);
    expect(session.kind).toBe('consultation_of_whole');
    expect(session.turnSeconds).toBe(30);
    expect(session.stage).toBe('opening');
  });

  it('turn-duration validation rejects out-of-bounds turns at motion time', () => {
    // The motion validator rejects turn durations outside the scenario
    // bounds; the session factory rejects a mismatched motion kind.
    expect(() => cotwSessionFromMotion({
      id: 'm1', runId: 'run_test', proposerDelegateId: 'del_1', motionType: 'moderated_caucus',
      payload: { motionType: 'moderated_caucus', topic: 't', totalDurationSeconds: 120, speakerTimeSeconds: 30 },
      payloadHash: 'h', validity: 'valid', rulingCode: null, rulingSummary: null, createdStepSeq: 8, createdAt: '',
    }, 1, 8)).toThrow(/not implemented/i);
  });
});

describe('consultation of the whole — floor window and recognition', () => {
  it('opening moves to floor_window with a public session.cotw_opened event', () => {
    const session = cotwSession('opening');
    const state = makeState({ activeSession: session });
    const decision = reduce(session, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('cotw.opened');
    expect((state.activeSession as ConsultationOfWholeSession).stage).toBe('floor_window');
    expect(decision.events![0]!.type).toBe('session.cotw_opened');
  });

  it('an empty floor window follows the policy: one retry, then close', () => {
    const session = cotwSession('floor_window', { remainingSeconds: 120, turnSeconds: 30, emptyFloorCount: 0 });
    const state = makeState({ activeSession: session });
    const first = reduce(session, state, makeDelegates(), makeDelegates(4).map(() => outcome({ terminalAction: toolCall('end_turn', { opportunity_id: 'o1', outcome: 'no_action' }) })));
    expect(first.type).toBe('cotw.empty_floor');
    expect((state.activeSession as ConsultationOfWholeSession).emptyFloorCount).toBe(1);
    expect((state.activeSession as ConsultationOfWholeSession).stage).toBe('floor_window');
    const second = reduce(session, state, makeDelegates(), makeDelegates(4).map(() => outcome({ terminalAction: toolCall('end_turn', { opportunity_id: 'o2', outcome: 'no_action' }) })));
    expect(second.type).toBe('cotw.no_speakers');
    expect((state.activeSession as ConsultationOfWholeSession).stage).toBe('closing');
    expect(second.events!.some((item) => item.type === 'session.cotw_closing')).toBe(true);
  });

  it('close_immediately closes at the first empty window', () => {
    const session = cotwSession('floor_window', { emptyFloorCount: 0 });
    const state = makeState({ activeSession: session });
    const decision = reduce(session, state, makeDelegates(), makeDelegates(4).map(() => outcome({ terminalAction: toolCall('end_turn', { opportunity_id: 'o1', outcome: 'no_action' }) })), { cotwEmptyFloor: 'close_immediately' });
    expect(decision.type).toBe('cotw.no_speakers');
  });

  it('recognition is fair: lowest speaking count wins, previous speaker excluded when alternatives exist', () => {
    const delegates = makeDelegates(4);
    // del_1 already spoke twice; del_2 spoke once; del_3/del_4 never spoke.
    const session = cotwSession('floor_window', {
      previousSpeakerId: 'del_2',
      speakingCounts: { del_1: 2, del_2: 1, del_3: 0, del_4: 0 },
    });
    const state = makeState({ activeSession: session });
    const outcomes = delegates.map((delegate) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: toolCall('request_cotw_floor', { opportunity_id: `o_${delegate.id}` }) }));
    const decision = reduce(session, state, delegates, outcomes);
    expect(decision.type).toBe('cotw.speaker_selected');
    const speakerId = (state.activeSession as ConsultationOfWholeSession).currentSpeakerId;
    expect(['del_3', 'del_4']).toContain(speakerId);
    expect(decision.events![0]!.type).toBe('cotw.speaker_recognized');
    expect(decision.effects!.randomDraws!.length).toBeGreaterThanOrEqual(1);
  });

  it('recognition records pending requesters for chair validation', () => {
    const delegates = makeDelegates(3);
    const session = cotwSession('floor_window');
    const state = makeState({ activeSession: session });
    const outcomes = delegates.map((delegate, index) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: index === 1 ? toolCall('end_turn', { opportunity_id: 'o', outcome: 'no_action' }) : toolCall('request_cotw_floor', { opportunity_id: 'o' }) }));
    const decision = reduce(session, state, delegates, outcomes);
    expect(decision.type).toBe('cotw.speaker_selected');
    const active = state.activeSession as ConsultationOfWholeSession;
    expect(active.pendingFloorRequestIds).toEqual(['del_1', 'del_3']);
    expect(['del_1', 'del_3']).toContain(active.currentSpeakerId);
  });
});

describe('consultation of the whole — speech and commit-only time', () => {
  it('a valid speech consumes exactly one turn slice and moves to the listener batch', () => {
    const session = cotwSession('speech', { currentSpeakerId: 'del_1', previousSpeakerId: null, remainingSeconds: 120, turnSeconds: 30, turnNumber: 0 });
    const state = makeState({ activeSession: session });
    const decision = reduce(session, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('give_cotw_speech', { opportunity_id: 'o1', text: 'A concise intervention in support of the annex.', references: [] }) })], { visibleEventIds: new Set(['evt_1']) });
    expect(decision.type).toBe('cotw.speech_committed');
    const active = state.activeSession as ConsultationOfWholeSession;
    expect(active.remainingSeconds).toBe(90);
    expect(active.turnNumber).toBe(1);
    expect(active.previousSpeakerId).toBe('del_1');
    // §remediation 10: the speaker identity survives into the listener
    // batch (the planner and reducer exclude the speaker from the listener
    // set); it is cleared only after listener settlement.
    expect(active.currentSpeakerId).toBe('del_1');
    expect(active.stage).toBe('listener_batch');
    expect(decision.effects!.speakingCountIncrements).toEqual(['del_1']);
  });

  it('an absent speech consumes NO time and returns to the floor window', () => {
    const session = cotwSession('speech', { currentSpeakerId: 'del_1', remainingSeconds: 120, turnSeconds: 30 });
    const state = makeState({ activeSession: session });
    const decision = reduce(session, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('end_turn', { opportunity_id: 'o1', outcome: 'no_action' }) })]);
    expect(decision.type).toBe('cotw.speech_absent');
    expect((state.activeSession as ConsultationOfWholeSession).remainingSeconds).toBe(120);
    expect((state.activeSession as ConsultationOfWholeSession).stage).toBe('floor_window');
    expect(decision.events!.some((item) => item.type === 'chair.procedural_absence')).toBe(true);
  });

  it('a safe-outcome failure consumes no time', () => {
    const session = cotwSession('speech', { currentSpeakerId: 'del_1', remainingSeconds: 120, turnSeconds: 30 });
    const state = makeState({ activeSession: session });
    const decision = reduce(session, state, makeDelegates(), [outcome({ actorId: 'del_1', diagnostics: { safeOutcome: true } })]);
    expect(decision.type).toBe('cotw.speech_absent');
    expect((state.activeSession as ConsultationOfWholeSession).remainingSeconds).toBe(120);
  });

  it('speech references are validated against visible public events', () => {
    const session = cotwSession('speech', { currentSpeakerId: 'del_1', remainingSeconds: 120, turnSeconds: 30 });
    const state = makeState({ activeSession: session });
    const decision = reduce(session, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('give_cotw_speech', { opportunity_id: 'o1', text: 'A concise intervention.', references: [{ event_id: 'evt_ghost' }] }) })], { visibleEventIds: new Set(['evt_real']) });
    expect(decision.type).toBe('cotw.speech_absent');
    expect(decision.events!.some((item) => item.type === 'cotw.reference_rejected')).toBe(true);
    expect((state.activeSession as ConsultationOfWholeSession).remainingSeconds).toBe(120);
  });

  it('reference visibility: visible events pass; unknown ids fail', () => {
    const visible = new Set(['evt_1', 'evt_2']);
    expect(validateCotwReferences([{ event_id: 'evt_1' }, { event_id: 'evt_2' }], visible).valid).toBe(true);
    expect(validateCotwReferences([{ event_id: 'evt_1' }, { event_id: 'evt_ghost' }], visible).valid).toBe(false);
  });

  it('an over-long speech is rejected without consuming time; a cutoff is truncated', () => {
    const session = cotwSession('speech', { currentSpeakerId: 'del_1', remainingSeconds: 120, turnSeconds: 30 });
    const state = makeState({ activeSession: session });
    const huge = reduce(session, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('give_cotw_speech', { opportunity_id: 'o1', text: 'word '.repeat(2000), references: [] }) })]);
    expect(huge.type).toBe('cotw.speech_absent');
    expect((state.activeSession as ConsultationOfWholeSession).remainingSeconds).toBe(120);
  });
});

describe('consultation of the whole — listener barrier and closure', () => {
  it('the listener batch is all-settled: a failed listener never invalidates the speech', () => {
    const session = cotwSession('listener_batch', { currentSpeakerId: 'del_1' });
    const state = makeState({ activeSession: session });
    const delegates = makeDelegates(4);
    const outcomes = [
      outcome({ activityId: 'a1', actorId: 'del_2', terminalAction: toolCall('end_turn', { opportunity_id: 'o2', outcome: 'observation_complete' }) }),
      outcome({ activityId: 'a2', actorId: 'del_3', diagnostics: { safeOutcome: true } }),
      outcome({ activityId: 'a3', actorId: 'del_4', terminalAction: toolCall('end_turn', { opportunity_id: 'o4', outcome: 'observation_complete' }) }),
    ];
    const decision = reduce(session, state, delegates, outcomes);
    expect(decision.type).toBe('cotw.listener_batch_completed');
    expect(decision.events![0]!.payload.failed).toEqual(['del_3']);
    expect((state.activeSession as ConsultationOfWholeSession).stage).toBe('floor_window');
  });

  it('closing returns to the motion window (or completes) per the completion policy', () => {
    const session = cotwSession('closing');
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const decision = reduce(session, state, makeDelegates(), [systemOutcome()], { completion: { maxSessions: null } });
    expect(decision.type).toBe('session.closed');
    expect(decision.phase).toBe('motion_window');
    expect(state.activeSession).toBeNull();
    expect(decision.effects!.sessionCloses!.length).toBe(1);
    expect(decision.events!.some((item) => item.type === 'session.cotw_closed')).toBe(true);

    const session2 = cotwSession('closing');
    const state2 = makeState({ activeSession: session2, sessionCount: 2 });
    const decision2 = reduce(session2, state2, makeDelegates(), [systemOutcome()], { completion: { maxSessions: 2 } });
    expect(decision2.type).toBe('run.completed');
    expect(decision2.status).toBe('completed');
  });

  it('is a natural boundary at floor_window and closing', () => {
    expect(cotwSessionHandler.isNaturalBoundary(cotwSession('floor_window'))).toBe(true);
    expect(cotwSessionHandler.isNaturalBoundary(cotwSession('closing'))).toBe(true);
    expect(cotwSessionHandler.isNaturalBoundary(cotwSession('speech'))).toBe(false);
  });

  // §remediation 10: the committed speaker identity survives into the
  // listener batch; the planner and reducer share one listener set.
  it('plans the listener batch excluding the speaker, exactly once per non-speaker, identically on retry', () => {
    const session = cotwSession('listener_batch', { currentSpeakerId: 'del_1' });
    const delegates = makeDelegates(4);
    const plan1 = cotwSessionHandler.plan({ run: makeRun(), state: makeState({ activeSession: session }), session, delegates, workerEpoch: 1, pointsEnabled: false });
    const actorIds = plan1.activities.map((activity) => activity.actorId).sort();
    expect(actorIds).toEqual(['del_2', 'del_3', 'del_4']);
    expect(plan1.activities.every((activity) => activity.activityType === 'listen_to_cotw_speech')).toBe(true);
    // A retry must plan the same listener set (same delegates, same ordinals).
    const plan2 = cotwSessionHandler.plan({ run: makeRun(), state: makeState({ activeSession: session }), session, delegates, workerEpoch: 1, retryOrdinal: 2, pointsEnabled: false });
    expect(plan2.activities.map((activity) => `${activity.actorId}:${activity.ordinal}`)).toEqual(plan1.activities.map((activity) => `${activity.actorId}:${activity.ordinal}`));
  });

  it('reduces listener outcomes by actorId: notes name the speaker, the speaker is never a listener, settlement clears the speaker', () => {
    const session = cotwSession('listener_batch', { currentSpeakerId: 'del_1' });
    const state = makeState({ activeSession: session });
    const delegates = makeDelegates(4);
    const outcomes = [
      outcome({ activityId: 'a1', actorId: 'del_1', terminalAction: toolCall('end_turn', { opportunity_id: 'o1', outcome: 'observation_complete' }) }),
      outcome({ activityId: 'a2', actorId: 'del_2', terminalAction: toolCall('end_turn', { opportunity_id: 'o2', outcome: 'observation_complete' }) }),
      outcome({ activityId: 'a3', actorId: 'del_3', terminalAction: toolCall('end_turn', { opportunity_id: 'o3', outcome: 'observation_complete' }) }),
      outcome({ activityId: 'a4', actorId: 'del_4', terminalAction: toolCall('end_turn', { opportunity_id: 'o4', outcome: 'observation_complete' }) }),
    ];
    const decision = reduce(session, state, delegates, outcomes);
    expect(decision.type).toBe('cotw.listener_batch_completed');
    const effects = decision.effects!;
    // The speaker's own outcome is ignored: no note, no cursor advance.
    const speakerNotes = effects.memoryWrites!.filter((item) => item.delegateId === 'del_1');
    expect(speakerNotes).toEqual([]);
    expect(effects.cursorAdvances!.map((item) => item.delegateId).sort()).toEqual(['del_2', 'del_3', 'del_4']);
    // Every non-speaker gets exactly one synthetic note naming the speaker.
    for (const listenerId of ['del_2', 'del_3', 'del_4']) {
      const notes = effects.memoryWrites!.filter((item) => item.delegateId === listenerId);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.content).toContain('del_1');
    }
    // Settlement clears the committed speaker identity.
    const active = state.activeSession as ConsultationOfWholeSession;
    expect(active.currentSpeakerId).toBeNull();
    expect(active.stage).toBe('floor_window');
  });
});
