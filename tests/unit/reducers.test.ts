/**
 * Phase 7: unit tests for the resolution reducers
 * (revision directive §15.2, §23.1 "resolution reduction order"):
 * pure per-phase reduction must be deterministic, validate inputs, and
 * produce the exact decision the engine commits.
 */
import { describe, expect, it } from 'vitest';
import { deterministicPick } from '../../packages/domain/src/prng.js';
import type { DelegateView, RunView } from '../../packages/contracts/src/index.js';
import {
  drawEffect,
  fallbackMotion,
  reduceBallot,
  reduceFloorWindow,
  reduceFormalPoints,
  reduceMotionValidation,
  reduceMotionWindow,
  reducePointResponse,
  reducePreparation,
  reduceReset,
  reduceSpeech,
} from '../../packages/application/src/resolution-reducer.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';

function makeRun(overrides: Partial<RunView> = {}): RunView {
  return {
    id: 'run_test',
    status: 'running',
    phase: 'preparation',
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
    motionIds: [], orderedMotionIds: [], motionCursor: 0, caucusRemaining: 0, priorSpeaker: null, currentSpeaker: null,
    ...overrides,
  };
}

function toolCall(name: string, argumentsValue: Record<string, unknown>) {
  return { id: `call_${name}`, name, arguments: argumentsValue };
}

function answer(toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [], safe = false) {
  return {
    content: '', toolCalls, rawRequest: { adapter: 'test' }, rawResponse: { safeOutcome: safe },
    usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 0, sourceReads: 0, memoryWrites: [], budgetExhausted: false,
  };
}

describe('resolution reduction order', () => {
  it('reduceMotionWindow validates raised motions and keeps valid ones for validation', () => {
    const run = makeRun({ phase: 'motion_window' });
    const state = makeState();
    const delegates = makeDelegates();
    const answers = [
      answer([toolCall('raise_motion', { motion_type: 'moderated_caucus', topic: 'Cyber', total_duration_seconds: 240, speaker_time_seconds: 60 })]),
      answer([toolCall('raise_motion', { motion_type: 'moderated_caucus', topic: 'Bad', total_duration_seconds: -5, speaker_time_seconds: 5 })]),
      answer([toolCall('something_else', {})]),
      answer([]),
    ];
    const decision = reduceMotionWindow(run, state, delegates, answers);
    expect(decision.type).toBe('motion.window_closed');
    expect(decision.phase).toBe('motion_validation');
    // §D4: motion ids embed the run hash, the motion-window step, and the
    // delegate ordinal so repeated windows never collide.
    expect(state.motionIds).toEqual(['mot_run_test_0000000002_000001']);
    expect(decision.events[0]).toMatchObject({ type: 'motion.submitted', actorId: 'del_1' });
  });

  it('reduceMotionValidation orders longest first and falls back to the scenario caucus', () => {
    const run = makeRun({ phase: 'motion_validation' });
    const state = makeState({ motionIds: ['del_1', 'del_2'] });
    const rows = [
      { id: 'del_2', topic: 'B', total_seconds: 30, speaker_seconds: 5 },
      { id: 'del_1', topic: 'A', total_seconds: 10, speaker_seconds: 5 },
    ];
    const decision = reduceMotionValidation(run, state, rows, { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 });
    expect(decision.type).toBe('motion.ordered');
    expect(state.orderedMotionIds).toEqual(['del_2', 'del_1']);
    expect(state.selectedMotion).toEqual({ id: 'del_2', topic: 'B', totalSeconds: 30, speakerSeconds: 5, fallback: false });
  });

  it('reduceMotionValidation falls back deterministically when no motion is valid', () => {
    const run = makeRun({ phase: 'motion_validation' });
    const state = makeState();
    const decision = reduceMotionValidation(run, state, [], { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 });
    expect(decision.type).toBe('caucus.fallback');
    expect(state.selectedMotion).toEqual({ id: 'fallback', topic: 'Fallback', totalSeconds: 15, speakerSeconds: 5, fallback: true });
    expect(state.caucusRemaining).toBe(15);
  });

  it('reduceBallot counts valid votes, applies the majority threshold, and records the draw', () => {
    const run = makeRun({ phase: 'motion_ballot', seed: 'ballot-seed' });
    const state = makeState({ motionIds: ['del_1'], orderedMotionIds: ['del_1'], motionCursor: 0, selectedMotion: { id: 'del_1', topic: 'Cyber', totalSeconds: 20, speakerSeconds: 5, fallback: false } });
    const delegates = makeDelegates();
    const choices = ['yes', 'yes', 'no', 'invalid'];
    const decision = reduceBallot(run, state, delegates, choices, (id) => (id === 'del_1' ? { id: 'del_1', topic: 'Cyber', total_seconds: 20, speaker_seconds: 5 } : undefined), { topic: 'Fallback', totalDurationSeconds: 15, speakerTimeSeconds: 5 });
    expect(decision.type).toBe('motion.ballot_closed');
    expect(decision.effects?.ballots?.[0]).toMatchObject({ motionId: 'del_1', requiredYes: 3, yesCount: 2, passed: false });
    expect(decision.phase).toBe('caucus_open');
    expect(state.selectedMotion).toEqual({ id: 'fallback', topic: 'Fallback', totalSeconds: 15, speakerSeconds: 5, fallback: true });
  });

  it('reduceSpeech publishes the evaluated utterance and applies the time budget', () => {
    const run = makeRun({ phase: 'speech', seed: 'speech-seed' });
    const state = makeState({ selectedMotion: { id: 'del_1', topic: 'Cyber', totalSeconds: 20, speakerSeconds: 5, fallback: false }, caucusRemaining: 20 });
    const delegate = makeDelegates(1)[0]!;
    const speech = answer([toolCall('deliver_speech', { text: 'Thank you for yielding. Our delegation supports the resolution.' })]);
    const decision = reduceSpeech(run, state, delegate, speech);
    expect(decision.type).toBe('speech.delivered');
    expect(decision.events[0]).toMatchObject({ type: 'speech.delivered', actorId: 'del_1' });
    expect(decision.effects?.speakingCountIncrements).toEqual(['del_1']);
    expect(state.priorSpeaker).toBe('del_1');
    expect(state.caucusRemaining).toBe(15);
  });

  it('reducePreparation routes continuations, finalizations, and completion', () => {
    const run = makeRun({ phase: 'preparation' });
    const delegate = makeDelegates(1)[0]!;
    const state = makeState();
    const continued = reducePreparation({ run, state, delegate, continuation: 1, reason: 'preparation_research', result: answer([toolCall('prepare', {})]) });
    expect(continued.type).toBe('preparation.continuation');
    expect(continued.phase).toBe('preparation');
    expect(state.preparationContinuations).toEqual({ del_1: 1 });
    const finalized = reducePreparation({ run, state, delegate, finalization: 1, reason: 'preparation_finalize', result: answer([toolCall('end_preparation', {})]) });
    expect(finalized.type).toBe('preparation.continuation');
    expect(state.prepared).toEqual(['del_1']);
    expect(finalized.events[0]).toMatchObject({ type: 'preparation.delegate_closed' });
    const completed = reducePreparation({ run, state, delegate: undefined, result: answer() });
    expect(completed.type).toBe('preparation.completed');
    expect(completed.phase).toBe('conference_reset');
  });

  it('reduceReset clears the procedural session and emits a reset event', () => {
    const decision = reduceReset([{ id: 'del_1', country: 'C1', rosterPosition: 1, speakingCount: 2 }]);
    expect(decision.type).toBe('conference.reset_completed');
    expect(decision.events[0]).toMatchObject({ type: 'conference.reset_completed' });
  });

  it('reduceFloorWindow with null answers (time expired) closes without requests', () => {
    const run = makeRun({ phase: 'floor_window', seed: 'fw-seed' });
    const state = makeState({ selectedMotion: { id: 'del_1', topic: 'T', totalSeconds: 20, speakerSeconds: 5, fallback: false } });
    const decision = reduceFloorWindow(run, state, makeDelegates(), null);
    expect(decision.type).toBe('caucus.time_expired');
    expect(decision.phase).toBe('caucus_closed');
  });

  it('records each speaker-selection stage separately with its own seed (§18.2)', () => {
    const run = makeRun({ phase: 'floor_window', seed: 'stage-seed' });
    const delegates = makeDelegates();
    delegates[0] = { ...delegates[0]!, speakingCount: 1 };
    // All four request the floor; the fairness filter keeps only the lowest
    // speakers, minus the prior speaker.
    const answers = delegates.map(() => answer([toolCall('request_floor', {})]));
    const decision = reduceFloorWindow(run, makeState({ priorSpeaker: 'del_2' }), delegates, answers);
    const draws = decision.effects?.randomDraws ?? [];
    expect(draws.length).toBeGreaterThanOrEqual(1);
    // Stage 1 is always recorded with its own seed + full requester list.
    const stage1 = draws[0]!;
    expect(stage1.purpose).toBe('speaker_selection');
    expect(stage1.candidates).toEqual(['del_1', 'del_2', 'del_3', 'del_4']);
    const replayed1 = deterministicPick(run.seed, 'speaker_selection', run.stepSeq + 1, stage1.candidates);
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
      const replayed2 = deterministicPick(run.seed, 'speaker_selection_filtered', run.stepSeq + 1, stage2.candidates);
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
    expect(speaker).not.toBe('del_1');
    expect(speaker).not.toBe('del_2');
  });

  it('reduceFormalPoints routes a valid directed point to the target delegate', () => {
    const run = makeRun({ phase: 'formal_point_window', seed: 'fp-seed' });
    const delegates = makeDelegates();
    const answers = [answer([toolCall('raise_point', { point_type: 'point_of_information', target: 'del_2', content: 'Question?' })])];
    const state = makeState();
    const decision = reduceFormalPoints(run, state, delegates, answers, true, 0);
    expect(decision.type).toBe('point.window_closed');
    expect(decision.phase).toBe('point_response');
    expect(decision.events[0]).toMatchObject({ type: 'point.raised', actorId: 'del_1' });
    expect(state.pendingPoint).toMatchObject({ delegateId: 'del_1', target: 'del_2', pointType: 'point_of_information' });
  });

  it('reduceFormalPoints with points disabled closes the window', () => {
    const run = makeRun({ phase: 'formal_point_window' });
    const decision = reduceFormalPoints(run, makeState(), makeDelegates(), null, false, 0);
    expect(decision.type).toBe('points.disabled');
    expect(decision.phase).toBe('floor_window');
  });

  it('reducePointResponse accepts the exact targeted answer and clears the pending point', () => {
    const run = makeRun({ phase: 'point_response' });
    const state = makeState({ pendingPoint: { eventId: 'evt_1', delegateId: 'del_1', target: 'del_2', pointType: 'point_of_information', content: 'Q' } });
    const delegate = makeDelegates(4)[1]!;
    const decision = reducePointResponse(run, state, state.pendingPoint, delegate, answer([toolCall('answer_point', { point_event_id: 'evt_1', text: 'Answer' })]));
    expect(decision.type).toBe('point.answered');
    expect(state.pendingPoint).toBeUndefined();
    expect(decision.events[0]).toMatchObject({ type: 'point.answered', actorId: 'del_2' });
  });

  it('reducePointResponse with no pending point is a no-op', () => {
    const run = makeRun({ phase: 'point_response' });
    const decision = reducePointResponse(run, makeState(), undefined);
    expect(decision.type).toBe('point.response_not_required');
    expect(decision.events).toEqual([]);
  });

  it('drawEffect and fallbackMotion produce deterministic audit records', () => {
    const draw = drawEffect('run_x', 3, 'ballot_tie', ['a', 'b'], 'seed-1', 'b');
    expect(draw).toMatchObject({ purpose: 'ballot_tie', algorithm: 'xoshiro128**-v1', seed: 'seed-1', candidates: ['a', 'b'], result: 'b' });
    expect(draw.id).toBe('run_x_draw_000003_ballot_tie_seed-1');
    const motion = fallbackMotion({ topic: 'Fallback', totalDurationSeconds: 12, speakerTimeSeconds: 4 });
    expect(motion).toEqual({ id: 'fallback', topic: 'Fallback', totalSeconds: 12, speakerSeconds: 4, fallback: true });
  });
});
