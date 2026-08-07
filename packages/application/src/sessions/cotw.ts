/**
 * Consultation-of-the-whole session handler (Phase 5).
 *
 * A distinct session kind — NOT an alias of the moderated caucus. Stage
 * machine: opening → floor_window → recognition → speech → listener_batch →
 * floor_window (loop) → closing.
 *
 * - floor_window: every delegate may request the floor (optional); an empty
 *   window follows the scenario's empty-floor policy (allow_one_retry keeps
 *   one retry, then closes).
 * - recognition: fair deterministic selection — lowest prior speaking
 *   count, previous speaker excluded when alternatives exist, seeded
 *   two-stage draw for ties (cotw_speaker_selection[_filtered]).
 * - speech: the recognized delegate must deliver give_cotw_speech (or the
 *   Chair records an absence). Time is COMMIT-ONLY: remainingSeconds -=
 *   turnSeconds happens exactly once per committed decision; fenced or
 *   cancelled attempts never consume time. References are validated against
 *   the run's public events (same run, public visibility).
 * - listener_batch: all-settled barrier; one failed listener never
 *   invalidates the speech; failed listeners get a synthetic fallback
 *   observation.
 */
import type { DelegateView, RunView } from '../../../contracts/src/index.js';
import { DeterministicIdGenerator } from '../../../persistence/src/index.js';
import type { ActivityOutcome } from '../../../domain/src/resolution-outcome.js';
import { committeeCompletionReached, type CommitteeCompletionPolicy, type ConsultationOfWholeSession, type CotwEmptyFloorPolicy } from '../../../domain/src/session.js';
import { evaluateSpeech, selectSpeaker, validateCotwReferences } from '../../../domain/src/procedure.js';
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

/** One delegate activity (mirrors planOneDelegate's single-activity shape). */
function planOneDelegate(run: RunView, workerEpoch: number, delegate: DelegateView, activityType: string, reason: string, retryOrdinal = 1, opportunityId?: string): ResolutionPlan {
  return plan(run, workerEpoch, retryOrdinal, [delegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, activityType, reason, opportunityId ?? `opp_${run.stepSeq + 1}_${delegate.id}`)]);
}

/** One delegate activity per delegate, ordinals in roster order. */
function planDelegateBatch(run: RunView, workerEpoch: number, delegates: DelegateView[], activityType: string, reason: string, retryOrdinal = 1): ResolutionPlan {
  const activities = delegates.map((delegate, index) => delegateActivity(run, workerEpoch, index + 1, retryOrdinal, delegate, activityType, reason, `opp_${reason}_${run.stepSeq + 1}_${delegate.id}`));
  return plan(run, workerEpoch, retryOrdinal, activities);
}

/** §Phase-5: a session-stage decision — the run phase never leaves
 * `session_execution`; the mutated session is serialized into both
 * state_json and the committee_sessions row via sessionUpdates. */
function update(state: ProceduralState, session: ConsultationOfWholeSession, type: string, summary: string, events: StepEvent[], extraEffects?: CommitEffects): StepDecision {
  const active = state.activeSession as ConsultationOfWholeSession;
  return {
    type,
    summary,
    phase: 'session_execution',
    events,
    effects: {
      ...extraEffects,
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

function reduceFloorWindow(run: RunView, state: ProceduralState, session: ConsultationOfWholeSession, delegates: DelegateView[], outcomes: ActivityOutcome[], emptyFloorPolicy: CotwEmptyFloorPolicy): StepDecision {
  const active = state.activeSession as ConsultationOfWholeSession;
  // Time-expired plan: a single system activity, no delegate work.
  if (outcomes[0]?.actorId === null) {
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'cotw.time_expired', 'cotw.time_expired', [event('public', 'chair.cotw_closed', 'The Chair closes the consultation; the time is exhausted.')]);
  }
  const requesters = delegates.filter((_, index) => outcomes[index]?.terminalAction?.name === 'request_cotw_floor').map((delegate) => delegate.id);
  if (!requesters.length) {
    const nextEmpty = active.emptyFloorCount + 1;
    active.emptyFloorCount = nextEmpty;
    if (emptyFloorPolicy !== 'close_immediately' && nextEmpty === 1) {
      // allow_one_retry (default) and chair_decides both keep one retry.
      return update(state, session, 'cotw.empty_floor', 'cotw.empty_floor', [event('public', 'cotw.empty_floor', 'No delegation requests the floor; one retry remains.')]);
    }
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'cotw.no_speakers', 'cotw.no_speakers', [event('public', 'session.cotw_closing', 'The Chair closes the consultation.')]);
  }
  const counts = active.speakingCounts;
  const picked = deterministicPick(run.seed, 'cotw_speaker_selection', run.stepSeq + 1, requesters);
  const drawEffects = [drawEffect(run.id, run.stepSeq + 1, 'cotw_speaker_selection', requesters, picked.seed, picked.result)];
  const speaker = selectSpeaker(requesters, counts, active.previousSpeakerId, (candidates) => {
    if (candidates.includes(picked.result)) return picked.result;
    const filtered = deterministicPick(run.seed, 'cotw_speaker_selection_filtered', run.stepSeq + 1, candidates);
    drawEffects.push(drawEffect(run.id, run.stepSeq + 1, 'cotw_speaker_selection_filtered', candidates, filtered.seed, filtered.result));
    return filtered.result;
  })!;
  active.currentSpeakerId = speaker;
  active.pendingFloorRequestIds = requesters;
  active.emptyFloorCount = 0;
  active.stage = 'recognition';
  return update(state, session, 'cotw.speaker_selected', 'cotw.speaker_selected', [event('public', 'cotw.speaker_recognized', `The Chair recognizes ${delegates.find((delegate) => delegate.id === speaker)!.country}.`, speaker, { requesters, seed: picked.seed })], { randomDraws: drawEffects });
}

function reduceSpeech(run: RunView, state: ProceduralState, session: ConsultationOfWholeSession, delegates: DelegateView[], outcomes: ActivityOutcome[], visibleEventIds: ReadonlySet<string> | undefined): StepDecision {
  const active = state.activeSession as ConsultationOfWholeSession;
  const outcome = outcomes[0]!;
  const absent = (content: string, actorId: string | null, extraEvents: StepEvent[] = []): StepDecision => {
    active.stage = 'floor_window';
    return update(state, session, 'cotw.speech_absent', 'cotw.speech_absent', [event('public', 'chair.procedural_absence', content, actorId), ...extraEvents]);
  };
  if (outcome.actorId === null) {
    // No recognized speaker: no budget is consumed.
    return absent('No delegate was recognized to speak.', null);
  }
  const delegate = delegates.find((item) => item.id === outcome.actorId)!;
  const tool = outcome.terminalAction;
  if (outcome.diagnostics.safeOutcome === true || !tool || tool.name !== 'give_cotw_speech') {
    return absent(`${delegate.country} does not deliver a valid intervention.`, delegate.id);
  }
  const references = Array.isArray(tool.arguments.references) ? tool.arguments.references as Array<{ event_id: string }> : [];
  const referenceCheck = validateCotwReferences(references, visibleEventIds ?? new Set());
  if (!referenceCheck.valid) {
    return absent(`${delegate.country} cites an event that is not visible.`, delegate.id, [event('system', 'cotw.reference_rejected', referenceCheck.message, delegate.id, { referenceCount: references.length })]);
  }
  const text = String(tool.arguments.text ?? '');
  const evaluated = evaluateSpeech(text, session.turnSeconds, run.config.limits.speechRate);
  // Commit-only time accounting: a rejected speech is never committed, so
  // the decrement happens only for an accepted intervention.
  if (evaluated.kind === 'reject') {
    return absent(`${delegate.country} does not deliver a valid intervention.`, delegate.id);
  }
  active.remainingSeconds -= session.turnSeconds;
  active.previousSpeakerId = delegate.id;
  // §remediation 10: the speaker identity stays committed through
  // listener_batch (the planner and reducer both exclude the speaker from
  // the listener set); it is cleared only after listener settlement.
  active.turnNumber += 1;
  active.stage = 'listener_batch';
  return update(state, session, 'cotw.speech_committed', 'cotw.speech_committed', [event('public', 'cotw.speech_committed', evaluated.published, delegate.id, { turnNumber: active.turnNumber, references: references.map((reference) => reference.event_id) }), ...(evaluated.kind === 'cutoff' ? [event('public', 'chair.speech_cutoff', 'The Chair calls the delegate to order at the time limit.', delegate.id)] : [])], { speakingCountIncrements: [delegate.id] });
}

/** §remediation 10: the single listener-set source of truth — every
 * delegate except the committed speaker. Used by BOTH the planner and the
 * reducer so replay and retry always see the same listeners. */
function listenerDelegates(session: ConsultationOfWholeSession, delegates: DelegateView[]): DelegateView[] {
  return delegates.filter((delegate) => delegate.id !== session.currentSpeakerId);
}

/** All-settled listener barrier: every non-speaker terminalizes; a failed
 * listener never invalidates the speech. Outcomes resolve by actorId so a
 * misplaced or stale outcome cannot be attributed to the wrong delegate. */
function reduceListenerBatch(state: ProceduralState, session: ConsultationOfWholeSession, delegates: DelegateView[], outcomes: ActivityOutcome[], latestPublic: number): StepDecision {
  const active = state.activeSession as ConsultationOfWholeSession;
  const speakerId = session.currentSpeakerId;
  const listeners = listenerDelegates(session, delegates);
  const effects: CommitEffects = { memoryWrites: [], cursorAdvances: [] };
  const failed: string[] = [];
  for (const outcome of outcomes) {
    const listener = delegates.find((delegate) => delegate.id === outcome.actorId);
    if (!listener || listener.id === speakerId || !listeners.some((item) => item.id === listener.id)) { failed.push(outcome.actorId ?? '<absent>'); continue; }
    if (outcome.diagnostics.safeOutcome === true) { failed.push(listener.id); continue; }
    if (outcome.terminalAction?.name === 'end_turn') {
      effects.memoryWrites!.push(...outcome.memoryWrites);
      if (!outcome.memoryWrites.length) {
        const content = `# Listener notes\n\nSynthetic observation after ${speakerId}.`;
        effects.memoryWrites!.push({ kind: 'notebook', delegateId: listener.id, content, codePoints: codePointLength(content) });
      }
      effects.cursorAdvances!.push({ delegateId: listener.id, publicSeq: latestPublic });
    }
  }
  // Listener settlement: the speaker identity is no longer needed.
  active.currentSpeakerId = null;
  active.stage = 'floor_window';
  return update(state, session, 'cotw.listener_batch_completed', 'cotw.listener_batch_completed', [event('system', 'cotw.listener_batch_completed', 'All non-speakers completed the listener barrier.', null, { listeners: listeners.map((delegate) => delegate.id), failed })], effects);
}

/** Close the session row and route back into the run flow (§Phase-5: the
 * consultation always returns to the motion window unless the run
 * completes by the explicit completion policy). */
function reduceClosing(run: RunView, state: ProceduralState, session: ConsultationOfWholeSession, completion: CommitteeCompletionPolicy): StepDecision {
  const finalStateJson = JSON.stringify({ ...state.activeSession!, status: 'closed' });
  state.activeSession = null;
  const closeEffect: CommitEffects = { sessionCloses: [{ sessionId: session.id, reason: 'session.closed', finalStateJson }] };
  const events: StepEvent[] = [event('public', 'session.cotw_closed', 'The consultation of the whole closed.')];
  if (committeeCompletionReached(state.sessionCount, completion)) {
    return { type: 'run.completed', summary: 'run.completed', phase: 'run_complete', status: 'completed', events: [...events, event('system', 'run.completed', 'The run is complete.')], effects: closeEffect };
  }
  resetMotionWindowState(state);
  return { type: 'session.closed', summary: 'session.closed', phase: 'motion_window', events: [...events, event('system', 'session.closed', 'The consultation closed; the committee returns to the motion window.')], effects: closeEffect };
}

export const cotwSessionHandler: SessionHandler<ConsultationOfWholeSession> = {
  kind: 'consultation_of_whole',

  plan({ run, session, delegates, workerEpoch, retryOrdinal = 1 }) {
    switch (session.stage) {
      case 'opening':
      case 'recognition':
      case 'closing':
        return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', `${session.stage}.transition`)]);
      case 'floor_window': {
        const expired = session.remainingSeconds < session.turnSeconds;
        if (expired) return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'floor.expired')]);
        return planDelegateBatch(run, workerEpoch, delegates, 'request_cotw_floor', 'cotw_floor_intent', retryOrdinal);
      }
      case 'speech': {
        const speaker = delegates.find((delegate) => delegate.id === session.currentSpeakerId);
        return speaker
          ? planOneDelegate(run, workerEpoch, speaker, 'deliver_cotw_speech', 'cotw_speech', retryOrdinal)
          : plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'cotw.speaker_absent')]);
      }
      case 'listener_batch':
        return planDelegateBatch(run, workerEpoch, listenerDelegates(session, delegates), 'listen_to_cotw_speech', 'cotw_listen', retryOrdinal);
    }
  },

  reduce({ run, state, session, delegates: roster, outcomes, context }) {
    switch (session.stage) {
      case 'opening': {
        const active = state.activeSession as ConsultationOfWholeSession;
        active.stage = 'floor_window';
        active.status = 'active';
        return update(state, session, 'cotw.opened', 'cotw.opened', [event('public', 'session.cotw_opened', `The Chair opens a consultation of the whole on “${session.topic}” with ${session.turnSeconds}-second turns.`, null, { topic: session.topic, totalSeconds: session.totalSeconds, turnSeconds: session.turnSeconds })]);
      }
      case 'recognition': {
        state.activeSession!.stage = 'speech';
        return update(state, session, 'cotw.recognition_ready', 'cotw.recognition_ready', []);
      }
      case 'floor_window':
        return reduceFloorWindow(run, state, session, roster, outcomes, context.cotwEmptyFloor);
      case 'speech':
        return reduceSpeech(run, state, session, roster, outcomes, context.visibleEventIds);
      case 'listener_batch':
        return reduceListenerBatch(state, session, roster, outcomes, context.latestPublic);
      case 'closing':
        return reduceClosing(run, state, session, context.completion);
    }
  },

  // §remediation 9.4: a Chair-forced close clears the pending floor,
  // recognition, and speaker state, expires the session's participation
  // windows, closes the session row, and returns to a clean motion window —
  // all in the one fenced resolution. Committed speech and listener facts
  // are preserved (they are committed rows).
  forceClose({ run, state, session, context, sessionWindows }) {
    const active = state.activeSession as ConsultationOfWholeSession;
    active.pendingFloorRequestIds = [];
    active.currentSpeakerId = null;
    active.previousSpeakerId = null;
    active.emptyFloorCount = 0;
    const events: StepEvent[] = [event('public', 'session.cotw_closed', 'The Chair closes the consultation of the whole.', null, { forced: true })];
    const effects: CommitEffects = { participationWindowSettlements: sessionWindowExpirations(sessionWindows) };
    return sessionClosureDecision(run, state, session, events, effects, context.completion);
  },

  isNaturalBoundary(session) {
    return session.stage === 'floor_window' || session.stage === 'closing';
  },
};
