/**
 * Moderated-caucus session handler (phase 1 — session kernel).
 *
 * The stage machine replaces the old run-level caucus phases WITHOUT
 * changing observable behavior: identical step types, events, effects, and
 * step ordering. The run phase stays `session_execution`; the session row
 * and `state.activeSession` carry the stage.
 *
 * Stage graph:
 *   opening → floor_window → recognition → speech → listener_batch
 *            → formal_point_window → point_response → floor_window (loop)
 *   floor_window / speech / listener_batch / formal_point_window /
 *   point_response → closing (terminal), then close → motion_window or
 *   run_complete (§SESSION_COMPLETION_BUDGET).
 */
import type { DelegateView, RunView } from '../../../contracts/src/index.js';
import { DeterministicIdGenerator } from '../../../persistence/src/index.js';
import type { ActivityOutcome } from '../../../domain/src/resolution-outcome.js';
import { committeeCompletionReached, type CommitteeCompletionPolicy, type ModeratedCaucusSession } from '../../../domain/src/session.js';
import { evaluateSpeech, selectSpeaker } from '../../../domain/src/procedure.js';
import { deterministicPick } from '../../../domain/src/prng.js';
import { codePointLength } from '../../../domain/src/text.js';
import type { PlannedActivity, ResolutionPlan } from '../../../domain/src/resolution-plan.js';
import type { CommitEffects } from '../../../persistence/src/index.js';
import { drawEffect, resetMotionWindowState, type StepDecision } from '../resolution-reducer.js';
import { sessionClosureDecision, sessionWindowExpirations, type SessionHandler } from '../session-registry.js';
import type { ProceduralState, StepEvent } from '../step-committer.js';

const ids = new DeterministicIdGenerator();

const event = (visibility: 'public' | 'delegate_private' | 'system' | 'debug', type: string, content: string, actorId: string | null = null, payload: Record<string, unknown> = {}): StepEvent => ({ visibility, type, content, actorId, payload });

/** One planned system activity (chair/system transition, no provider work). */
function systemActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, activityType: string, triggerRef?: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: null, activityType: activityType as PlannedActivity['activityType'], triggerType: 'system', ...(triggerRef ? { triggerRef } : {}), ordinal, required: true };
}

/** One planned delegate activity (provider work for the named delegate). */
function delegateActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, delegate: DelegateView, activityType: string, reason: string, opportunityId: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: delegate.id, activityType: activityType as PlannedActivity['activityType'], triggerType: 'procedural', triggerRef: opportunityId, opportunityId, ordinal, required: true };
}

function plan(run: RunView, workerEpoch: number, retryOrdinal: number, activities: PlannedActivity[]): ResolutionPlan {
  return { runId: run.id, intendedStepSeq: run.stepSeq + 1, phaseBefore: run.phase, resolutionType: 'session_execution', commitPolicy: 'all_settled', workerEpoch, retryOrdinal, activities };
}

/** Pure stage transition: one system activity carrying the stage as trigger. */
export function planSystemTransition(run: RunView, workerEpoch: number, stage: string, retryOrdinal = 1): ResolutionPlan {
  return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', `${stage}.transition`)]);
}

/** One planned delegate activity (mirrors planCompaction's single-activity shape). */
export function planOneDelegate(run: RunView, workerEpoch: number, delegate: DelegateView, activityType: string, reason: string, retryOrdinal = 1, opportunityId?: string): ResolutionPlan {
  return plan(run, workerEpoch, retryOrdinal, [delegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, activityType, reason, opportunityId ?? `opp_${run.stepSeq + 1}_${delegate.id}`)]);
}

/** One delegate activity per delegate, ordinals in roster order. */
export function planDelegateBatch(run: RunView, workerEpoch: number, delegates: DelegateView[], activityType: string, reason: string, retryOrdinal = 1): ResolutionPlan {
  const activities = delegates.map((delegate, index) => delegateActivity(run, workerEpoch, index + 1, retryOrdinal, delegate, activityType, reason, `opp_${reason}_${run.stepSeq + 1}_${delegate.id}`));
  return plan(run, workerEpoch, retryOrdinal, activities);
}

/** §Phase-1: a session-stage decision — the run phase never leaves
 * `session_execution`; the mutated session (stage/status/clock) is serialized
 * into both state_json and the committee_sessions row via sessionUpdates. */
function update(state: ProceduralState, session: ModeratedCaucusSession, type: string, summary: string, events: StepEvent[], extraEffects?: CommitEffects): StepDecision {
  const active = state.activeSession as ModeratedCaucusSession;
  return {
    type,
    summary,
    phase: 'session_execution',
    events,
    effects: {
      ...extraEffects,
      // The session object is state.activeSession itself (already mutated),
      // so the row status is always written — it tracks the stage lifecycle.
      sessionUpdates: [{
        sessionId: session.id,
        stage: active.stage,
        remainingSeconds: active.remainingSeconds,
        stateJson: JSON.stringify(active),
        status: active.status,
      }],
    },
  };
}

function reduceFloorWindow(run: RunView, state: ProceduralState, session: ModeratedCaucusSession, delegates: DelegateView[], outcomes: ActivityOutcome[]): StepDecision {
  const active = state.activeSession as ModeratedCaucusSession;
  // Time-expired plan: a single system activity, no delegate work.
  if (outcomes[0]?.actorId === null) {
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'caucus.time_expired', 'caucus.time_expired', [event('public', 'chair.caucus_closed', 'The Chair closes the caucus.')]);
  }
  const requesters = delegates.filter((_, index) => outcomes[index]?.terminalAction?.name === 'request_floor').map((delegate) => delegate.id);
  if (!requesters.length) {
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'caucus.no_speakers', 'caucus.no_speakers', [event('public', 'chair.no_speakers', 'The Chair received no requests for the floor and closes the caucus.')]);
  }
  const counts = Object.fromEntries(delegates.map((delegate) => [delegate.id, delegate.speakingCount]));
  const picked = deterministicPick(run.seed, 'speaker_selection', run.stepSeq + 1, requesters);
  // §18.2: record EVERY selection stage separately with its own seed.
  const drawEffects = [drawEffect(run.id, run.stepSeq + 1, 'speaker_selection', requesters, picked.seed, picked.result)];
  const speaker = selectSpeaker(requesters, counts, session.priorSpeakerId, (candidates) => {
    if (candidates.includes(picked.result)) return picked.result;
    const filtered = deterministicPick(run.seed, 'speaker_selection_filtered', run.stepSeq + 1, candidates);
    drawEffects.push(drawEffect(run.id, run.stepSeq + 1, 'speaker_selection_filtered', candidates, filtered.seed, filtered.result));
    return filtered.result;
  })!;
  active.currentSpeakerId = speaker;
  active.stage = 'recognition';
  return update(state, session, 'speaker.recognized', 'speaker.recognized', [event('public', 'chair.speaker_recognized', `The Chair recognizes ${delegates.find((delegate) => delegate.id === speaker)!.country}.`, speaker, { requesters, seed: picked.seed })], { randomDraws: drawEffects });
}

function reduceSpeech(run: RunView, state: ProceduralState, session: ModeratedCaucusSession, delegates: DelegateView[], outcomes: ActivityOutcome[]): StepDecision {
  const active = state.activeSession as ModeratedCaucusSession;
  const outcome = outcomes[0]!;
  const absent = (content: string, actorId: string | null): StepDecision => {
    active.stage = 'floor_window';
    return update(state, session, 'speech.absent', 'speech.absent', [event('public', 'chair.procedural_absence', content, actorId)], { speakingCountIncrements: actorId === null ? [] : [actorId] });
  };
  if (outcome.actorId === null) {
    // No recognized speaker: no budget is consumed.
    return absent('No delegate was recognized to speak.', null);
  }
  const delegate = delegates.find((item) => item.id === outcome.actorId)!;
  active.remainingSeconds -= session.speakerSeconds;
  active.priorSpeakerId = delegate.id;
  const tool = outcome.terminalAction;
  if (outcome.diagnostics.safeOutcome === true || !tool || tool.name !== 'give_speech') {
    return absent(`${delegate.country} did not submit a valid speech.`, delegate.id);
  }
  const text = String(tool.arguments.text ?? '');
  const evaluated = evaluateSpeech(text, session.speakerSeconds, run.config.limits.speechRate);
  if (evaluated.kind === 'reject') {
    return absent(`${delegate.country} did not submit a valid speech.`, delegate.id);
  }
  active.stage = 'listener_batch';
  return update(state, session, 'speech.delivered', 'speech.delivered', [event('public', 'speech.delivered', evaluated.published, delegate.id), ...(evaluated.kind === 'cutoff' ? [event('public', 'chair.speech_cutoff', 'The Chair calls the delegate to order at the time limit.', delegate.id)] : [])], { speakingCountIncrements: [delegate.id] });
}

function reduceListenerBatch(state: ProceduralState, session: ModeratedCaucusSession, delegates: DelegateView[], outcomes: ActivityOutcome[], pointsEnabled: boolean, latestPublic: number): StepDecision {
  const active = state.activeSession as ModeratedCaucusSession;
  const listeners = delegates.filter((delegate) => delegate.id !== session.currentSpeakerId);
  const effects: CommitEffects = { memoryWrites: [], cursorAdvances: [] };
  const failed: string[] = [];
  for (const [index, outcome] of outcomes.entries()) {
    const listener = listeners[index]!;
    if (outcome.diagnostics.safeOutcome === true) { failed.push(listener.id); continue; }
    if (outcome.terminalAction?.name === 'end_turn') {
      effects.memoryWrites!.push(...outcome.memoryWrites);
      if (!outcome.memoryWrites.length) {
        const content = `# Listener notes\n\nSynthetic observation after ${session.currentSpeakerId}.`;
        effects.memoryWrites!.push({ kind: 'notebook', delegateId: listener.id, content, codePoints: codePointLength(content) });
      }
      effects.cursorAdvances!.push({ delegateId: listener.id, publicSeq: latestPublic });
    }
  }
  active.stage = pointsEnabled ? 'formal_point_window' : 'floor_window';
  return update(state, session, 'listener_batch.completed', 'listener_batch.completed', [event('system', 'listener_batch.completed', 'All non-speakers completed the listener barrier.', null, { listeners: listeners.map((delegate) => delegate.id), failed })], effects);
}

function reduceFormalPoints(run: RunView, state: ProceduralState, session: ModeratedCaucusSession, delegates: DelegateView[], outcomes: ActivityOutcome[], pointsEnabled: boolean, priorEvents: number): StepDecision {
  const active = state.activeSession as ModeratedCaucusSession;
  if (!pointsEnabled) {
    active.stage = 'floor_window';
    return update(state, session, 'points.disabled', 'points.disabled', []);
  }
  const events: StepEvent[] = [];
  for (const [index, outcome] of outcomes.entries()) {
    const delegate = delegates[index]!;
    const tool = outcome.terminalAction;
    if (tool?.name !== 'raise_point') continue;
    const target = String(tool.arguments.target ?? '');
    const validTarget = target === 'chair' || delegates.some((item) => item.id === target);
    if (!validTarget) {
      events.push(event('public', 'chair.point_rejected', `The Chair rules ${delegate.country}'s point out of order.`, delegate.id));
      continue;
    }
    const eventId = `${run.id}_evt_${String(priorEvents + events.length + 1).padStart(6, '0')}`;
    const pointType = String(tool.arguments.point_type ?? '');
    const content = String(tool.arguments.content ?? '');
    events.push(event('public', 'point.raised', `${delegate.country} raises a point of ${pointType}.`, delegate.id, { pointEventId: eventId, target, pointType, content }));
    if (target === 'chair') {
      events.push(event('public', 'chair.point_ruled', 'The Chair rules on the point.', null, { pointEventId: eventId }));
    } else if (!state.pendingPoint) {
      state.pendingPoint = { eventId, delegateId: delegate.id, target, pointType, content };
    }
  }
  active.stage = state.pendingPoint ? 'point_response' : 'floor_window';
  return update(state, session, 'point.window_closed', 'point.window_closed', events);
}

function reducePointResponse(state: ProceduralState, session: ModeratedCaucusSession, delegates: DelegateView[], outcomes: ActivityOutcome[]): StepDecision {
  const active = state.activeSession as ModeratedCaucusSession;
  const pending = state.pendingPoint;
  if (!pending) {
    active.stage = 'floor_window';
    return update(state, session, 'point.response_not_required', 'point.response_not_required', []);
  }
  const outcome = outcomes[0]!;
  const delegate = outcome.actorId === null ? undefined : delegates.find((item) => item.id === outcome.actorId);
  const tool = outcome.terminalAction;
  const correct = delegate !== undefined && tool?.name === 'answer_point' && String(tool.arguments.point_event_id) === pending.eventId && outcome.diagnostics.safeOutcome !== true;
  delete state.pendingPoint;
  active.stage = 'floor_window';
  return update(state, session, correct ? 'point.answered' : 'point.unanswered', correct ? 'point.answered' : 'point.unanswered', [correct ? event('public', 'point.answered', `${delegate!.country} answers the directed point.`, delegate!.id, { pointEventId: pending.eventId, text: String(tool?.arguments.text ?? '') }) : event('public', 'chair.point_unanswered', delegate ? `The Chair records no valid answer from ${delegate.country}.` : 'The Chair records no valid answer.', delegate?.id ?? null, { pointEventId: pending.eventId })]);
}

/** §Phase-1/§remediation: close the session row and route back into the run
 * flow. The explicit scenario completion policy decides between a fresh
 * motion window (reset to one active window) and `run_complete`; the
 * default policy (maxSessions: null) never completes on session count. */
function reduceClosing(run: RunView, state: ProceduralState, session: ModeratedCaucusSession, completion: CommitteeCompletionPolicy): StepDecision {
  const finalStateJson = JSON.stringify({ ...state.activeSession!, status: 'closed' });
  state.activeSession = null;
  const closeEffect: CommitEffects = { sessionCloses: [{ sessionId: session.id, reason: 'session.closed', finalStateJson }] };
  if (committeeCompletionReached(state.sessionCount, completion)) {
    return { type: 'run.completed', summary: 'run.completed', phase: 'run_complete', status: 'completed', events: [event('system', 'run.completed', 'The run is complete.')], effects: closeEffect };
  }
  resetMotionWindowState(state);
  return { type: 'session.closed', summary: 'session.closed', phase: 'motion_window', events: [event('system', 'session.closed', 'The moderated caucus closed; the committee returns to the motion window.')], effects: closeEffect };
}

export const moderatedCaucusHandler: SessionHandler<ModeratedCaucusSession> = {
  kind: 'moderated_caucus',

  plan({ run, state, session, delegates, workerEpoch, retryOrdinal = 1, pointsEnabled }) {
    switch (session.stage) {
      case 'opening':
      case 'recognition':
      case 'closing':
        return planSystemTransition(run, workerEpoch, session.stage, retryOrdinal);
      case 'floor_window': {
        const expired = session.remainingSeconds < session.speakerSeconds;
        if (expired) return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'floor.expired')]);
        return planDelegateBatch(run, workerEpoch, delegates, 'request_floor', 'floor_intent', retryOrdinal);
      }
      case 'speech': {
        const speaker = delegates.find((delegate) => delegate.id === session.currentSpeakerId);
        return speaker
          ? planOneDelegate(run, workerEpoch, speaker, 'deliver_speech', 'recognized_speech', retryOrdinal)
          : plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'speech.absent')]);
      }
      case 'listener_batch':
        return planDelegateBatch(run, workerEpoch, delegates.filter((delegate) => delegate.id !== session.currentSpeakerId), 'listen_to_speech', 'listen_to_utterance', retryOrdinal);
      case 'formal_point_window':
        return pointsEnabled
          ? planDelegateBatch(run, workerEpoch, delegates, 'raise_point', 'formal_point', retryOrdinal)
          : plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'points.disabled')]);
      case 'point_response': {
        const target = state.pendingPoint?.target;
        const delegate = delegates.find((item) => item.id === target);
        return delegate
          ? planOneDelegate(run, workerEpoch, delegate, 'answer_point', 'answer_directed_point', retryOrdinal, `opp_point_answer_${state.pendingPoint!.eventId}`)
          : plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'point.response_not_required')]);
      }
    }
  },

  reduce({ run, state, session, delegates: roster, outcomes, context }) {
    switch (session.stage) {
      case 'opening': {
        const active = state.activeSession!;
        active.stage = 'floor_window';
        active.status = 'active';
        return update(state, session, 'caucus.opened', 'caucus.opened', [event('public', 'chair.caucus_opened', 'The Chair opens the moderated caucus.')]);
      }
      case 'recognition': {
        state.activeSession!.stage = 'speech';
        return update(state, session, 'speaker.recognition_ready', 'speaker.recognition_ready', []);
      }
      case 'floor_window':
        return reduceFloorWindow(run, state, session, roster, outcomes);
      case 'speech':
        return reduceSpeech(run, state, session, roster, outcomes);
      case 'listener_batch':
        return reduceListenerBatch(state, session, roster, outcomes, context.pointsEnabled, context.latestPublic);
      case 'formal_point_window':
        return reduceFormalPoints(run, state, session, roster, outcomes, context.pointsEnabled, context.priorEvents);
      case 'point_response':
        return reducePointResponse(state, session, roster, outcomes);
      case 'closing':
        return reduceClosing(run, state, session, context.completion);
    }
  },

  // §remediation 9: a Chair-forced close clears the recognition and speaker
  // state, expires the session's participation windows, and closes the
  // session row — one fenced resolution, then a clean motion window.
  forceClose({ run, state, session, context, sessionWindows }) {
    const active = state.activeSession as ModeratedCaucusSession;
    active.currentSpeakerId = null;
    active.priorSpeakerId = null;
    active.stage = 'closing';
    active.status = 'closing';
    const events: StepEvent[] = [event('public', 'session.moderated_caucus_closed', 'The Chair closes the moderated caucus.', null, { forced: true })];
    const effects: CommitEffects = { participationWindowSettlements: sessionWindowExpirations(sessionWindows) };
    return sessionClosureDecision(run, state, session, events, effects, context.completion);
  },

  isNaturalBoundary(session) {
    return session.stage === 'floor_window' || session.stage === 'closing';
  },
};
