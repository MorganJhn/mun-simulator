/**
 * Unit tests for the resolution reducers and the session kernel
 * (revision directive §15.2, §23.1; phase 1 session kernel):
 * pure reduction must be deterministic, validate inputs, and produce the
 * exact decision the engine commits. Moderated-caucus stage reduction runs
 * through the session handler — never a second live implementation.
 */
import { describe, expect, it } from 'vitest';
import { deterministicPick } from '../../packages/domain/src/prng.js';
import { committeeCompletionReached, type CommitteeCompletionPolicy, type ModeratedCaucusSession } from '../../packages/domain/src/session.js';
import type { ActivityOutcome } from '../../packages/domain/src/resolution-outcome.js';
import type { DelegateView, MotionType, RunView, ToolCallInput, ToolName } from '../../packages/contracts/src/index.js';
import { DEFAULT_PRECEDENCE, DEFAULT_PROCEDURE_CONFIGURATION, type MotionPrecedenceRule, type MotionValidationContext } from '../../packages/domain/src/motions.js';
import {
  drawEffect,
  openSession,
  reduceBallot,
  reduceMotionValidation,
  reduceMotionWindow,
  reducePreparation,
  reduceReset,
  resetMotionWindowState,
} from '../../packages/application/src/resolution-reducer.js';
import { hasSessionHandler, registeredSessionKinds, sessionHandlerFor } from '../../packages/application/src/session-registry.js';
import { moderatedCaucusHandler } from '../../packages/application/src/sessions/moderated-caucus.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';

function makeRun(overrides: Partial<RunView> = {}): RunView {
  return {
    id: 'run_test',
    status: 'running',
    phase: 'session_execution',
    stepSeq: 1,
    seed: 'unit-seed',
    mode: 'mock',
    config: {
      scenarioId: 'smoke-paros', seed: 'unit-seed', mode: 'mock', mockProfile: 'happy_path', rosterSize: 4,
      provider: { endpoint: '', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 300, concurrency: 2 },
      limits: { preparationContinuations: 3, sourceReads: 2, bankCodePoints: 4000, notebookCodePoints: 2000, conferenceContinuations: 2, speechRate: 130 },
    },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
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

const VALIDATION_CONTEXT: MotionValidationContext = {
  allowedMotionTypes: new Set<MotionType>(['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution']),
  activeSessionId: null,
  approvedDraftResolutionIds: new Set(['res_1']),
  implementedSessionKinds: new Set(['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'draft_resolution_presentation']),
  configuration: DEFAULT_PROCEDURE_CONFIGURATION,
};

function motionView(overrides: Partial<import('../../packages/contracts/src/index.js').MotionView> = {}): import('../../packages/contracts/src/index.js').MotionView {
  return {
    id: 'del_1',
    runId: 'run_test',
    proposerDelegateId: 'del_1',
    motionType: 'moderated_caucus',
    payload: { motionType: 'moderated_caucus', topic: 'Cyber', totalDurationSeconds: 20, speakerTimeSeconds: 5 },
    payloadHash: 'h',
    validity: 'valid',
    rulingCode: null,
    rulingSummary: null,
    createdStepSeq: 2,
    createdAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** A session in the given stage with the given clock. */
function makeSession(stage: ModeratedCaucusSession['stage'], overrides: Partial<ModeratedCaucusSession> = {}): ModeratedCaucusSession {
  return {
    id: 'run_test_ses_000001',
    kind: 'moderated_caucus',
    stage,
    status: stage === 'opening' ? 'opening' : stage === 'closing' ? 'closing' : 'active',
    topic: 'Cyber',
    totalSeconds: 20,
    remainingSeconds: 20,
    origin: { type: 'passed_motion', motionId: 'del_1' },
    suspendedPhase: 'motion_ballot',
    returnPhase: 'motion_window',
    openedStepSeq: 1,
    speakerSeconds: 5,
    priorSpeakerId: null,
    currentSpeakerId: null,
    ...overrides,
  };
}

function toolCall(name: ToolName, argumentsValue: Record<string, unknown>): ToolCallInput {
  return { id: `call_${name}`, name, arguments: argumentsValue };
}

/** A settled activity outcome; terminalAction omitted unless given. */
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

function reduceStage(session: ModeratedCaucusSession, state: ProceduralState, delegates: DelegateView[], outcomes: ActivityOutcome[], context: { pointsEnabled?: boolean; latestPublic?: number; priorEvents?: number; completion?: CommitteeCompletionPolicy } = {}) {
  return moderatedCaucusHandler.reduce({
    run: makeRun(),
    state,
    session,
    delegates,
    outcomes,
    context: { pointsEnabled: context.pointsEnabled ?? true, latestPublic: context.latestPublic ?? 5, completion: context.completion ?? { maxSessions: null }, cotwEmptyFloor: 'allow_one_retry' },
  });
}

describe('session registry', () => {
  it('§remediation: exposes registry capabilities without leaking the mutable map', () => {
    expect(hasSessionHandler('moderated_caucus')).toBe(true);
    // §Phase-4: the unmoderated-caucus stage machine is registered.
    expect(hasSessionHandler('unmoderated_caucus')).toBe(true);
    // §Phase-5: the consultation-of-the-whole stage machine is registered.
    expect(hasSessionHandler('consultation_of_whole')).toBe(true);
    // §Phase-6: the draft-resolution presentation stage machine is registered.
    expect(hasSessionHandler('draft_resolution_presentation')).toBe(true);
    expect(registeredSessionKinds()).toEqual(new Set(['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'draft_resolution_presentation']));
  });

  it('returns the moderated-caucus handler for the registered kind', () => {
    const handler = sessionHandlerFor('moderated_caucus');
    expect(handler.kind).toBe('moderated_caucus');
    expect(handler.plan).toBeTypeOf('function');
    expect(handler.reduce).toBeTypeOf('function');
    const presentation = sessionHandlerFor('draft_resolution_presentation');
    expect(presentation.kind).toBe('draft_resolution_presentation');
    expect(presentation.plan).toBeTypeOf('function');
    expect(presentation.reduce).toBeTypeOf('function');
  });

  it('plans each stage deterministically with roster-ordered ordinals', () => {
    const delegates = makeDelegates();
    const planFor = (stage: ModeratedCaucusSession['stage'], extra: Partial<ModeratedCaucusSession> = {}, pointsEnabled = true) =>
      moderatedCaucusHandler.plan({ run: makeRun(), state: makeState(), session: makeSession(stage, extra), delegates, workerEpoch: 1, retryOrdinal: 1, pointsEnabled });
    expect(planFor('opening').activities).toHaveLength(1);
    expect(planFor('recognition').activities).toHaveLength(1);
    expect(planFor('closing').activities).toHaveLength(1);
    const floor = planFor('floor_window');
    expect(floor.activities).toHaveLength(4);
    expect(floor.activities.every((a) => a.activityType === 'request_floor')).toBe(true);
    // Expired caucus: no delegate work — one chair ruling.
    const expired = planFor('floor_window', { remainingSeconds: 4 });
    expect(expired.activities).toHaveLength(1);
    expect(expired.activities[0]!.actorId).toBeNull();
    const speech = planFor('speech', { currentSpeakerId: 'del_2' });
    expect(speech.activities).toHaveLength(1);
    expect(speech.activities[0]).toMatchObject({ actorId: 'del_2', activityType: 'deliver_speech' });
    const listeners = planFor('listener_batch', { currentSpeakerId: 'del_2' });
    expect(listeners.activities).toHaveLength(3);
    expect(listeners.activities.every((a) => a.actorId !== 'del_2')).toBe(true);
    expect(planFor('formal_point_window').activities.every((a) => a.activityType === 'raise_point')).toBe(true);
    expect(planFor('formal_point_window', {}, false).activities[0]!.actorId).toBeNull();
    const response = planFor('point_response', {}, true);
    expect(response.activities).toHaveLength(1);
    expect(response.activities[0]!.actorId).toBeNull(); // no pending point
    const pending = makeState({ pendingPoint: { eventId: 'evt_1', delegateId: 'del_1', target: 'del_2', pointType: 'point_of_information', content: 'Q' } });
    const responsePending = moderatedCaucusHandler.plan({ run: makeRun(), state: pending, session: makeSession('point_response'), delegates, workerEpoch: 1, retryOrdinal: 1, pointsEnabled: true });
    expect(responsePending.activities[0]).toMatchObject({ actorId: 'del_2', activityType: 'answer_point' });
  });

  it('natural-boundary detection pauses at the floor window and closing', () => {
    expect(moderatedCaucusHandler.isNaturalBoundary(makeSession('floor_window'))).toBe(true);
    expect(moderatedCaucusHandler.isNaturalBoundary(makeSession('closing'))).toBe(true);
    expect(moderatedCaucusHandler.isNaturalBoundary(makeSession('speech'))).toBe(false);
    expect(moderatedCaucusHandler.isNaturalBoundary(makeSession('opening'))).toBe(false);
  });
});

describe('resolution reduction order', () => {
  it('reduceMotionWindow validates raised motions and keeps valid ones for validation', () => {
    const run = makeRun({ phase: 'motion_window' });
    const state = makeState();
    const delegates = makeDelegates();
    const answers = [
      { content: '', toolCalls: [toolCall('raise_motion', { motion_type: 'moderated_caucus', topic: 'Cyber', total_duration_seconds: 240, speaker_time_seconds: 60 })], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: false }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false },
      { content: '', toolCalls: [toolCall('raise_motion', { motion_type: 'moderated_caucus', topic: 'Bad', total_duration_seconds: -5, speaker_time_seconds: 5 })], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: false }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false },
      { content: '', toolCalls: [toolCall('end_turn', {})], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: false }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false },
      { content: '', toolCalls: [], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: true }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false },
    ];
    const decision = reduceMotionWindow(run, state, delegates, answers, VALIDATION_CONTEXT);
    expect(decision.type).toBe('motion.window_closed');
    expect(decision.phase).toBe('motion_validation');
    // §D4: motion ids embed the run hash, the motion-window step, and the
    // delegate ordinal so repeated windows never collide.
    expect(state.motionIds).toEqual(['mot_run_test_0000000002_000001']);
    expect(decision.events[0]).toMatchObject({ type: 'motion.submitted', actorId: 'del_1' });
  });

  it('reduceMotionValidation orders longest first and records the selected motion id', () => {
    const run = makeRun({ phase: 'motion_validation' });
    const state = makeState({ motionIds: ['del_1', 'del_2'] });
    const rows = [
      motionView({ id: 'del_2', payload: { motionType: 'moderated_caucus', topic: 'B', totalDurationSeconds: 30, speakerTimeSeconds: 5 } }),
      motionView({ id: 'del_1', payload: { motionType: 'moderated_caucus', topic: 'A', totalDurationSeconds: 10, speakerTimeSeconds: 5 } }),
    ];
    const decision = reduceMotionValidation(run, state, rows, { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, DEFAULT_PRECEDENCE, 1);
    expect(decision.type).toBe('motion.ordered');
    expect(state.orderedMotionIds).toEqual(['del_2', 'del_1']);
    expect(state.selectedMotionId).toBe('del_2');
    expect(decision.phase).toBe('motion_ballot');
  });

  it('§remediation: every ordering draw is committed with a distinct purpose', () => {
    const run = makeRun({ phase: 'motion_validation' });
    const state = makeState({ motionIds: ['m1', 'm2', 'm3'] });
    const rows = [1, 2, 3].map((n) => motionView({ id: `mot_run_test_0000000002_${String(n).padStart(6, '0')}`, payload: { motionType: 'moderated_caucus', topic: `T${n}`, totalDurationSeconds: 300, speakerTimeSeconds: 60 } }));
    const precedence: MotionPrecedenceRule[] = [{ motionType: 'moderated_caucus', priority: 200, tieBreak: 'deterministic_draw' }];
    const decision = reduceMotionValidation(run, state, rows, { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, precedence, 1);
    const draws = decision.effects?.randomDraws ?? [];
    expect(draws).toHaveLength(2);
    expect(draws.map((draw) => draw.purpose)).toEqual(['motion_order_tie_break_g001_p001', 'motion_order_tie_break_g001_p002']);
    expect(new Set(draws.map((draw) => draw.id)).size).toBe(2);
    // Each draw persists its own eligible candidate set: the full group
    // first, then the group minus the previous pick's result.
    expect(draws[0]!.candidates).toHaveLength(3);
    expect(draws[1]!.candidates).toHaveLength(2);
    expect(draws[1]!.candidates).toEqual(draws[0]!.candidates.filter((id) => id !== draws[0]!.result));
    // The persisted picks plus the final candidate reconstruct the order.
    expect([draws[0]!.result, draws[1]!.result]).toEqual(state.orderedMotionIds.slice(0, 2));
    expect(new Set(state.orderedMotionIds)).toEqual(new Set(rows.map((row) => row.id)));
    // Replay with each persisted purpose + candidate set reproduces it.
    for (const draw of draws) {
      const replay = deterministicPick(run.seed, draw.purpose, 2, draw.candidates);
      expect(replay).toEqual({ result: draw.result, seed: draw.seed });
    }
  });

  it('reduceMotionValidation opens the fallback session when no motion is valid', () => {
    const run = makeRun({ phase: 'motion_validation' });
    const state = makeState();
    const decision = reduceMotionValidation(run, state, [], { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, DEFAULT_PRECEDENCE, 1);
    expect(decision.type).toBe('caucus.fallback');
    expect(decision.phase).toBe('session_execution');
    expect(decision.effects?.sessionOpens?.[0]?.session).toMatchObject({
      id: 'run_test_ses_000001', kind: 'moderated_caucus', stage: 'opening', status: 'opening',
      topic: 'Fallback', totalSeconds: 15, remainingSeconds: 15, speakerSeconds: 5,
      origin: { type: 'scenario_fallback' }, returnPhase: 'motion_window', openedStepSeq: 2,
    });
    expect(state.sessionCount).toBe(1);
    expect(state.activeSession?.id).toBe('run_test_ses_000001');
  });

  it('reduceBallot counts valid votes, applies the majority threshold, and opens a session on failure', () => {
    const run = makeRun({ phase: 'motion_ballot', seed: 'ballot-seed' });
    const state = makeState({ motionIds: ['del_1'], orderedMotionIds: ['del_1'], motionCursor: 0, selectedMotionId: 'del_1' });
    const delegates = makeDelegates();
    const choices = ['yes', 'yes', 'no', 'invalid'];
    const decision = reduceBallot(run, state, delegates, choices, (id) => (id === 'del_1' ? motionView() : undefined), { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, 1);
    expect(decision.type).toBe('motion.ballot_closed');
    expect(decision.effects?.ballots?.[0]).toMatchObject({ motionId: 'del_1', requiredYes: 3, yesCount: 2, passed: false });
    // No motions remain: the fallback session opens, phase session_execution.
    expect(decision.phase).toBe('session_execution');
    expect(decision.effects?.sessionOpens?.[0]?.session).toMatchObject({ origin: { type: 'scenario_fallback' }, topic: 'Fallback', totalSeconds: 15 });
    expect(state.sessionCount).toBe(1);
  });

  it('reduceBallot returns to gsl when all motions fail and approved-unspoken speakers remain', () => {
    const run = makeRun({ phase: 'motion_ballot', seed: 'ballot-seed' });
    const state = makeState({ motionIds: ['del_1'], orderedMotionIds: ['del_1'], motionCursor: 0, selectedMotionId: 'del_1' });
    const delegates = makeDelegates();
    const decision = reduceBallot(run, state, delegates, ['yes', 'yes', 'no', 'invalid'], (id) => (id === 'del_1' ? motionView() : undefined), { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, 1, undefined, ['del_2']);
    expect(decision.type).toBe('motion.ballot_closed');
    expect(decision.effects?.ballots?.[0]).toMatchObject({ motionId: 'del_1', requiredYes: 3, yesCount: 2, passed: false });
    // No motions remain, but the speakers list still has an approved-unspoken
    // delegate: the floor returns to gsl (same queue), not the fallback caucus.
    expect(decision.phase).toBe('gsl');
    expect(state.activeSession).toBeNull();
    expect(state.sessionCount).toBe(0);
  });

  it('reduceBallot opens the fallback caucus when all motions fail and the gsl queue is exhausted', () => {
    const run = makeRun({ phase: 'motion_ballot', seed: 'ballot-seed' });
    const state = makeState({ motionIds: ['del_1'], orderedMotionIds: ['del_1'], motionCursor: 0, selectedMotionId: 'del_1' });
    const delegates = makeDelegates();
    const decision = reduceBallot(run, state, delegates, ['yes', 'yes', 'no', 'invalid'], (id) => (id === 'del_1' ? motionView() : undefined), { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, 1, undefined, []);
    expect(decision.phase).toBe('session_execution');
    expect(decision.effects?.sessionOpens?.[0]?.session).toMatchObject({ origin: { type: 'scenario_fallback' }, topic: 'Fallback', totalSeconds: 15 });
  });

  it('reduceBallot opens a passed-motion session when the threshold is met', () => {
    const run = makeRun({ phase: 'motion_ballot', seed: 'ballot-seed' });
    const state = makeState({ motionIds: ['del_1'], orderedMotionIds: ['del_1'], motionCursor: 0, selectedMotionId: 'del_1' });
    const delegates = makeDelegates();
    const decision = reduceBallot(run, state, delegates, ['yes', 'yes', 'yes', 'yes'], (id) => (id === 'del_1' ? motionView() : undefined), { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 }, 1);
    expect(decision.effects?.ballots?.[0]).toMatchObject({ passed: true });
    expect(decision.phase).toBe('session_execution');
    expect(decision.effects?.sessionOpens?.[0]?.session).toMatchObject({
      origin: { type: 'passed_motion', motionId: 'del_1' },
      topic: 'Cyber', totalSeconds: 20, speakerSeconds: 5, suspendedPhase: 'motion_ballot',
    });
  });

  it('the session opening step transitions to the floor window with the opening event', () => {
    const state = makeState({ activeSession: makeSession('opening'), sessionCount: 1 });
    const decision = reduceStage(state.activeSession as ModeratedCaucusSession, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('caucus.opened');
    expect(decision.phase).toBe('session_execution');
    expect(decision.events[0]).toMatchObject({ type: 'chair.caucus_opened' });
    expect(state.activeSession).toMatchObject({ stage: 'floor_window', status: 'active' });
    expect(decision.effects?.sessionUpdates?.[0]).toMatchObject({ sessionId: 'run_test_ses_000001', stage: 'floor_window', status: 'active', remainingSeconds: 20 });
  });

  it('reduceSpeech publishes the evaluated utterance and applies the time budget', () => {
    const session = makeSession('speech', { currentSpeakerId: 'del_1' });
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const delegates = makeDelegates();
    const speech = outcome({ actorId: 'del_1', terminalAction: toolCall('give_speech', { text: 'Thank you for yielding. Our delegation supports the resolution.' }) });
    const decision = reduceStage(session, state, delegates, [speech]);
    expect(decision.type).toBe('speech.delivered');
    expect(decision.events[0]).toMatchObject({ type: 'speech.delivered', actorId: 'del_1' });
    expect(decision.effects?.speakingCountIncrements).toEqual(['del_1']);
    expect(session.priorSpeakerId).toBe('del_1');
    expect(session.remainingSeconds).toBe(15);
    expect(session.stage).toBe('listener_batch');
    expect(decision.phase).toBe('session_execution');
  });

  it('an absent speech consumes the budget but returns to the floor', () => {
    const session = makeSession('speech', { currentSpeakerId: 'del_1' });
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const decision = reduceStage(session, state, makeDelegates(), [outcome({ actorId: 'del_1', diagnostics: { safeOutcome: true } })]);
    expect(decision.type).toBe('speech.absent');
    expect(decision.effects?.speakingCountIncrements).toEqual(['del_1']);
    expect(session.remainingSeconds).toBe(15);
    expect(session.stage).toBe('floor_window');
  });

  it('reducePreparation routes continuations, finalizations, and completion', () => {
    const run = makeRun({ phase: 'preparation' });
    const delegate = makeDelegates(1)[0]!;
    const state = makeState();
    const continued = reducePreparation({ run, state, delegate, continuation: 1, reason: 'preparation_research', result: { content: '', toolCalls: [toolCall('search_sources', {})], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: false }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false } });
    expect(continued.type).toBe('preparation.continuation');
    expect(continued.phase).toBe('preparation');
    expect(state.preparationContinuations).toEqual({ del_1: 1 });
    const finalized = reducePreparation({ run, state, delegate, finalization: 1, reason: 'preparation_finalize', result: { content: '', toolCalls: [toolCall('end_preparation', {})], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: false }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false } });
    expect(finalized.type).toBe('preparation.continuation');
    expect(state.prepared).toEqual(['del_1']);
    expect(finalized.events[0]).toMatchObject({ type: 'preparation.delegate_closed' });
    // §prep-verify: a SYNTHESIZED end_preparation (the tool loop's
    // safe/allowance exit, safeOutcome === true) is not a completion — the
    // delegate stays in preparation and is never pushed into prepared or
    // force-closed, even when the result claims budget exhaustion.
    const state2 = makeState();
    const unverified = reducePreparation({ run, state: state2, delegate, finalization: 1, reason: 'preparation_finalize', result: { content: '', toolCalls: [toolCall('end_preparation', {})], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: true }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: true } });
    expect(unverified.type).toBe('preparation.continuation');
    expect(state2.prepared).toEqual([]);
    expect(state2.preparationFinalizations).toEqual({ del_1: 1 });
    expect(unverified.events[0]).toMatchObject({ type: 'preparation.unverified_round' });
    const completed = reducePreparation({ run, state, delegate: undefined, result: { content: '', toolCalls: [], rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: true }, usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false } });
    expect(completed.type).toBe('preparation.completed');
    expect(completed.phase).toBe('conference_reset');
  });

  it('reduceReset clears the procedural session and emits a reset event', () => {
    const state = makeState({ motionIds: ['mot_old'], orderedMotionIds: ['mot_old'], selectedMotionId: 'mot_old' });
    const decision = reduceReset(state, [{ id: 'del_1', country: 'C1', rosterPosition: 1, speakingCount: 2 }]);
    expect(decision.type).toBe('conference.reset_completed');
    expect(decision.events[0]).toMatchObject({ type: 'conference.reset_completed' });
    // conference_reset enters a FRESH motion window: prior-window ids are gone.
    expect(state.motionIds).toEqual([]);
    expect(state.selectedMotionId).toBeNull();
  });

  it('an expired floor window closes the caucus (system outcome, no requests)', () => {
    const session = makeSession('floor_window', { remainingSeconds: 4 });
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('caucus.time_expired');
    expect(decision.events[0]).toMatchObject({ type: 'chair.caucus_closed' });
    expect(session.stage).toBe('closing');
    expect(session.status).toBe('closing');
    expect(decision.phase).toBe('session_execution');
  });

  it('records each speaker-selection stage separately with its own seed (§18.2)', () => {
    const delegates = makeDelegates();
    delegates[0] = { ...delegates[0]!, speakingCount: 1 };
    const session = makeSession('floor_window');
    const state = makeState({ activeSession: session, sessionCount: 1 });
    // All four request the floor; the fairness filter keeps only the lowest
    // speakers, minus the prior speaker.
    const outcomes = delegates.map((_, index) => outcome({ activityId: `act_${index}`, actorId: delegates[index]!.id, terminalAction: toolCall('request_floor', {}) }));
    session.priorSpeakerId = 'del_2';
    const decision = reduceStage(session, state, delegates, outcomes);
    const draws = decision.effects?.randomDraws ?? [];
    expect(draws.length).toBeGreaterThanOrEqual(1);
    // Stage 1 is always recorded with its own seed + full requester list.
    const stage1 = draws[0]!;
    expect(stage1.purpose).toBe('speaker_selection');
    expect(stage1.candidates).toEqual(['del_1', 'del_2', 'del_3', 'del_4']);
    const replayed1 = deterministicPick('unit-seed', 'speaker_selection', 2, stage1.candidates);
    expect(replayed1.result).toBe(stage1.result);
    expect(replayed1.seed).toBe(stage1.seed);
    // When the fairness filter overruled stage 1, stage 2 is recorded
    // separately — never a stage-2 result under stage-1's seed.
    const filteredCandidates = ['del_3', 'del_4'];
    if (draws.length === 2) {
      expect(filteredCandidates).not.toContain(stage1.result);
      const stage2 = draws[1]!;
      expect(stage2.purpose).toBe('speaker_selection_filtered');
      expect(stage2.candidates).toEqual(filteredCandidates);
      const replayed2 = deterministicPick('unit-seed', 'speaker_selection_filtered', 2, stage2.candidates);
      expect(replayed2.result).toBe(stage2.result);
      expect(replayed2.seed).toBe(stage2.seed);
      expect(stage2.seed).not.toBe(stage1.seed);
      expect(stage2.id).not.toBe(stage1.id);
    } else {
      expect(filteredCandidates).toContain(stage1.result);
    }
    // The recognized speaker is the final draw's result.
    const speaker = decision.events.find((item) => item.type === 'chair.speaker_recognized')?.actorId;
    expect(speaker).toBe(draws[draws.length - 1]!.result);
    expect(session.currentSpeakerId).toBe(speaker);
    expect(session.stage).toBe('recognition');
    expect(speaker).not.toBe('del_1');
    expect(speaker).not.toBe('del_2');
  });

  it('reduceFormalPoints routes a valid directed point to the target delegate', () => {
    const session = makeSession('formal_point_window');
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const delegates = makeDelegates();
    const outcomes = [outcome({ actorId: 'del_1', terminalAction: toolCall('raise_point', { point_type: 'point_of_information', target: 'del_2', content: 'Question?' }) })];
    const decision = reduceStage(session, state, delegates, outcomes, { priorEvents: 0 });
    expect(decision.type).toBe('point.window_closed');
    expect(decision.events[0]).toMatchObject({ type: 'point.raised', actorId: 'del_1' });
    expect(state.pendingPoint).toMatchObject({ delegateId: 'del_1', target: 'del_2', pointType: 'point_of_information' });
    expect(session.stage).toBe('point_response');
  });

  it('reduceFormalPoints with points disabled returns to the floor', () => {
    const session = makeSession('formal_point_window');
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()], { pointsEnabled: false });
    expect(decision.type).toBe('points.disabled');
    expect(decision.events).toEqual([]);
    expect(session.stage).toBe('floor_window');
  });

  it('reducePointResponse accepts the exact targeted answer and clears the pending point', () => {
    const session = makeSession('point_response');
    const state = makeState({ activeSession: session, sessionCount: 1, pendingPoint: { eventId: 'evt_1', delegateId: 'del_1', target: 'del_2', pointType: 'point_of_information', content: 'Q' } });
    const delegates = makeDelegates();
    const decision = reduceStage(session, state, delegates, [outcome({ actorId: 'del_2', terminalAction: toolCall('answer_point', { point_event_id: 'evt_1', text: 'Answer' }) })]);
    expect(decision.type).toBe('point.answered');
    expect(state.pendingPoint).toBeUndefined();
    expect(decision.events[0]).toMatchObject({ type: 'point.answered', actorId: 'del_2' });
    expect(session.stage).toBe('floor_window');
  });

  it('reducePointResponse with no pending point is a no-op', () => {
    const session = makeSession('point_response');
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('point.response_not_required');
    expect(decision.events).toEqual([]);
    expect(session.stage).toBe('floor_window');
  });

  it('the closing stage closes the session row and returns to the motion window', () => {
    const session = makeSession('closing', { status: 'closing' });
    const state = makeState({ activeSession: session, sessionCount: 1 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('session.closed');
    expect(decision.phase).toBe('motion_window');
    expect(decision.events[0]).toMatchObject({ type: 'session.closed' });
    expect(decision.effects?.sessionCloses?.[0]).toMatchObject({ sessionId: 'run_test_ses_000001', reason: 'session.closed' });
    const closed = JSON.parse(decision.effects!.sessionCloses![0]!.finalStateJson) as { status: string };
    expect(closed.status).toBe('closed');
    expect(state.activeSession).toBeNull();
  });

  it('the default completion policy never completes on session count and resets the window', () => {
    const session = makeSession('closing', { status: 'closing' });
    const state = makeState({ activeSession: session, sessionCount: 2 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('session.closed');
    expect(decision.phase).toBe('motion_window');
    expect(decision.status).toBeUndefined();
    expect(decision.effects?.sessionCloses).toHaveLength(1);
    expect(state.activeSession).toBeNull();
    // A fresh window starts clean: historical motions stay in persistence.
    expect(state.motionIds).toEqual([]);
    expect(state.orderedMotionIds).toEqual([]);
    expect(state.motionCursor).toBe(0);
    expect(state.selectedMotionId).toBeNull();
  });

  it('the default policy closes a third session back into the motion window', () => {
    const session = makeSession('closing', { status: 'closing' });
    const state = makeState({ activeSession: session, sessionCount: 3, motionIds: ['mot_old_1'], selectedMotionId: 'mot_old_1' });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('session.closed');
    expect(decision.phase).toBe('motion_window');
    expect(state.motionIds).toEqual([]);
  });

  it('maxSessions: 2 completes after the second closed session', () => {
    const session = makeSession('closing', { status: 'closing' });
    const state = makeState({ activeSession: session, sessionCount: 2 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()], { completion: { maxSessions: 2 } });
    expect(decision.type).toBe('run.completed');
    expect(decision.phase).toBe('run_complete');
    expect(decision.status).toBe('completed');
    expect(decision.events[0]).toMatchObject({ type: 'run.completed' });
    expect(decision.effects?.sessionCloses).toHaveLength(1);
    expect(state.activeSession).toBeNull();
  });

  it('maxSessions: 3 does not complete after two closed sessions', () => {
    const session = makeSession('closing', { status: 'closing' });
    const state = makeState({ activeSession: session, sessionCount: 2 });
    const decision = reduceStage(session, state, makeDelegates(), [systemOutcome()], { completion: { maxSessions: 3 } });
    expect(decision.type).toBe('session.closed');
    expect(decision.phase).toBe('motion_window');
  });

  it('committeeCompletionReached is a pure policy decision', () => {
    expect(committeeCompletionReached(0, { maxSessions: null })).toBe(false);
    expect(committeeCompletionReached(2, { maxSessions: null })).toBe(false);
    expect(committeeCompletionReached(1, { maxSessions: 2 })).toBe(false);
    expect(committeeCompletionReached(2, { maxSessions: 2 })).toBe(true);
    expect(committeeCompletionReached(3, { maxSessions: 2 })).toBe(true);
  });

  it('resetMotionWindowState clears every current-window field only', () => {
    const state = makeState({ motionIds: ['a'], orderedMotionIds: ['a'], motionCursor: 1, selectedMotionId: 'a', activeSession: makeSession('opening'), sessionCount: 2 });
    resetMotionWindowState(state);
    expect(state).toMatchObject({ motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null });
    expect(state.activeSession).not.toBeNull();
    expect(state.sessionCount).toBe(2);
  });

  it('openSession enforces one active session per run (second open replaces only with explicit consent — rows are guarded by the unique index)', () => {
    const run = makeRun({ phase: 'motion_ballot' });
    const state = makeState();
    const first = openSession(run, state, { topic: 'A', totalSeconds: 20, speakerSeconds: 5, origin: { type: 'scenario_fallback' }, suspendedPhase: 'motion_ballot' }, 1);
    const second = openSession(run, state, { topic: 'B', totalSeconds: 20, speakerSeconds: 5, origin: { type: 'scenario_fallback' }, suspendedPhase: 'motion_ballot' }, 2);
    expect(first.id).toBe('run_test_ses_000001');
    expect(second.id).toBe('run_test_ses_000002');
    expect(state.sessionCount).toBe(2);
    expect(state.activeSession?.id).toBe('run_test_ses_000002');
  });

  it('drawEffect produces deterministic audit records', () => {
    const draw = drawEffect('run_x', 3, 'ballot_tie', ['a', 'b'], 'seed-1', 'b');
    expect(draw).toMatchObject({ purpose: 'ballot_tie', algorithm: 'xoshiro128**-v1', seed: 'seed-1', candidates: ['a', 'b'], result: 'b' });
    expect(draw.id).toBe('run_x_draw_000003_ballot_tie_seed-1');
  });
});
