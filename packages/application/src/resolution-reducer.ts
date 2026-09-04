/**
 * Resolution reducer (revision directive §15, §15.2).
 *
 * Small pure functions per resolution type: settled activity outcomes become
 * proposed commits (phase, events, effects, status) — never SQL, never I/O.
 * The engine's phase handlers orchestrate execution and apply the decision
 * via the StepCommitter.
 */
import type { DelegateView, MotionView, ProceduralPhase, RunView, TraceEvent } from '../../contracts/src/index.js';
import type { CommitEffects } from '../../persistence/src/index.js';
import { motionEventText, motionIdFor, motionInputFromTool, motionPayloadHash, orderMotions, validateMotion, type MotionPrecedenceRule, type MotionValidationContext } from '../../domain/src/motions.js';
import { requiredYes } from '../../domain/src/procedure.js';
import { sessionFromPassedMotion, type ModeratedCaucusSession, type PresentationDocumentResolution, type SessionOrigin } from '../../domain/src/session.js';
import type { ToolLoopResult } from './activity-executor.js';
import type { ProceduralState } from './step-committer.js';


/**
 * reduceMotionWindow (§15.2, Phase 2): collect and validate motions from
 * settled outcomes in deterministic delegate order. Generic across all four
 * motion kinds; the payload is persisted canonically with its hash.
 */
export function reduceMotionWindow(run: RunView, state: ProceduralState, delegates: DelegateView[], answers: ToolLoopResult[], validationContext: MotionValidationContext): StepDecision {
  const events: StepEvent[] = [];
  const effects: CommitEffects = { motions: [] };
  for (const [index, result] of answers.entries()) {
    const delegate = delegates[index]!;
    const tool = result.toolCalls[0];
    if (tool?.name !== 'raise_motion') { events.push(event('public', 'motion.no_action', `${delegate.country} does not raise a motion.`, delegate.id)); continue; }
    const input = motionInputFromTool(tool.arguments);
    const validation = validateMotion(input, validationContext);
    const id = motionIdFor(run.id, run.stepSeq + 1, index + 1);
    const valid = validation.valid;
    effects.motions!.push({
      id,
      proposerDelegateId: delegate.id,
      motionType: input.motionType,
      payload: input,
      payloadHash: motionPayloadHash(input),
      validity: valid ? 'valid' : 'invalid',
      rulingCode: valid ? null : validation.code,
      rulingSummary: valid ? null : validation.message,
    });
    if (valid) state.motionIds.push(id);
    events.push(event('public', valid ? 'motion.submitted' : 'chair.motion_rejected', motionEventText(delegate.country, input, valid), delegate.id, { motionId: id }));
  }
  return { type: 'motion.window_closed', summary: 'motion.window_closed', phase: 'motion_validation', events, effects };
}

/**
 * reduceMotionValidation (§15.2, Phase 2): order valid motions by the
 * precedence policy (priority, duration key, submission order; ties by
 * deterministic draw); fall back to the scenario caucus when none are valid.
 */
export function reduceMotionValidation(run: RunView, state: ProceduralState, rows: MotionView[], fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }, precedence: MotionPrecedenceRule[], sessionOrdinal: number): StepDecision {
  if (!rows.length) {
    const session = openSession(run, state, { topic: fallbackCaucus.topic, totalSeconds: fallbackCaucus.totalDurationSeconds, speakerSeconds: fallbackCaucus.speakerTimeSeconds, origin: { type: 'scenario_fallback' }, suspendedPhase: run.phase }, sessionOrdinal);
    return { type: 'caucus.fallback', summary: 'caucus.fallback', phase: 'session_execution', events: [event('public', 'chair.fallback_caucus', `The Chair opens a ${fallbackCaucus.totalDurationSeconds}-second moderated caucus with ${fallbackCaucus.speakerTimeSeconds}-second speaking time on “${fallbackCaucus.topic}”.`)], effects: { sessionOpens: [{ session }] } };
  }
  const { orderedIds, draws } = orderMotions(run.seed, run.stepSeq + 1, rows, precedence);
  state.orderedMotionIds = orderedIds;
  state.motionCursor = 0;
  state.selectedMotionId = orderedIds[0]!;
  // §remediation Part V: every pick of every draw group is persisted with a
  // distinct purpose (`motion_order_tie_break_gNNN_pNNN`) so draw ids stay
  // unique and a prior group's draw is never overwritten.
  const effects: CommitEffects = {};
  if (draws.length) {
    effects.randomDraws = draws.map((draw) => drawEffect(run.id, run.stepSeq + 1, `motion_order_tie_break_g${String(draw.groupOrdinal).padStart(3, '0')}_p${String(draw.pickOrdinal).padStart(3, '0')}`, draw.candidates, draw.seed, draw.result));
  }
  return { type: 'motion.ordered', summary: 'motion.ordered', phase: 'motion_ballot', events: [event('public', 'chair.motion_order', 'The Chair will vote on the valid motions in procedural order.', null, { motionIds: orderedIds })], effects };
}

export type { ProceduralState } from './step-committer.js';

/** Domain trace event input produced by reducers. */
export type StepEvent = Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>;

/** One proposed commit: phase transition + events + effects (+ status). */
export interface StepDecision {
  type: string;
  summary: string;
  events: StepEvent[];
  phase: ProceduralPhase;
  status?: RunView['status'];
  effects?: CommitEffects;
}

const event = (visibility: TraceEvent['visibility'], type: string, content: string, actorId: string | null = null, payload: Record<string, unknown> = {}): StepEvent => ({ visibility, type, content, actorId, payload });

/** §15.2/§18: deterministic draw record for audit trails. The id carries the
 * run, the step, and the purpose (stage ordinals are encoded in the purpose
 * name, e.g. speaker_selection vs speaker_selection_filtered), so every draw
 * has a unique identity and a replay can reproduce it exactly. */
export function drawEffect(runId: string, stepSeq: number, purpose: string, candidates: string[], seed: string, result: string): NonNullable<CommitEffects['randomDraws']>[number] {
  return { id: `${runId}_draw_${String(stepSeq).padStart(6, '0')}_${purpose}_${seed.slice(0, 12)}`, purpose, algorithm: 'xoshiro128**-v1', seed, candidates, result };
}

/** §Phase-1: open a moderated-caucus session from the ballot/validation
 * outcome — the motion's parameters (or the scenario fallback) become the
 * session's clock; the session id embeds the run and its ordinal. */
export function openSession(run: RunView, state: ProceduralState, params: { topic: string; totalSeconds: number; speakerSeconds: number; origin: SessionOrigin; suspendedPhase: ProceduralPhase }, sessionOrdinal: number): ModeratedCaucusSession {
  state.sessionCount += 1;
  const session: ModeratedCaucusSession = {
    // §9: the session id comes from the DURABLE identity sequence — never
    // from the mutable sessionCount (a rollback-repaired counter is an
    // unsafe identity scheme). sessionCount remains a presentation/completion
    // statistic only.
    id: `${run.id}_ses_${String(sessionOrdinal).padStart(6, '0')}`,
    kind: 'moderated_caucus',
    stage: 'opening',
    status: 'opening',
    topic: params.topic,
    totalSeconds: params.totalSeconds,
    remainingSeconds: params.totalSeconds,
    origin: params.origin,
    suspendedPhase: params.suspendedPhase,
    returnPhase: 'motion_window',
    openedStepSeq: run.stepSeq + 1,
    speakerSeconds: params.speakerSeconds,
    priorSpeakerId: null,
    currentSpeakerId: null,
  };
  state.activeSession = session;
  return session;
}

/**
 * reducePreparation (§15.2): one research_assignment/preparation_finalization
 * outcome becomes a commit decision. Mutates `state` exactly like the legacy
 * handler (in-memory only — no I/O).
 */
export function reducePreparation(input: {
  run: RunView;
  state: ProceduralState;
  delegate: DelegateView | undefined;
  reason?: 'preparation_research' | 'preparation_finalize';
  continuation?: number;
  finalization?: number;
  sourceReads?: number;
  result?: ToolLoopResult;
  /** §prep-revision: the delegate's completion request was rejected (or the
   * operator returned it for revision) — it must keep working on the
   * feedback instead of being force-closed at an allowance edge. */
  revisionPending?: boolean;
}): StepDecision {
  const { run, state, delegate } = input;
  state.preparationSourceReads ??= {};
  state.preparationFinalizations ??= {};
  if (!delegate) {
    return { type: 'preparation.completed', summary: 'preparation.completed', phase: 'conference_reset', events: [event('system', 'preparation.completed', 'All research banks are frozen.')] };
  }
  const continuation = input.continuation ?? 0;
  const finalization = input.finalization ?? 0;
  const sourceReads = input.sourceReads ?? 0;
  const revisionPending = input.revisionPending === true;
  const reason = input.reason ?? (continuation >= run.config.limits.preparationContinuations ? 'preparation_finalize' : 'preparation_research');
  const result = input.result;
  if (!result) {
    // §prep-revision: the allowance guard applies ONLY to the engine's
    // no-result skip (a delegate that never ran this round). A delegate
    // that DID run settles through the branches below — a completed one is
    // marked prepared by the end_preparation branch, and a rejected one
    // (revisionPending) is never closed at an allowance edge: the engine
    // grants a fresh revision allowance next round (context-bounded) so it
    // keeps working on the feedback instead of stalling at the review hold.
    if (continuation >= run.config.limits.preparationContinuations && finalization >= 2) {
      if (revisionPending) {
        return { type: 'preparation.revision_round', summary: `Revision allowance ended for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.revision_round', `${delegate.country} ended a revision allowance and remains in preparation.`, delegate.id)] };
      }
      state.prepared.push(delegate.id);
      return { type: 'preparation.forced_closed', summary: `Preparation closed for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.forced_closed', `${delegate.country} reached the preparation limit and the Chair closed the session.`, delegate.id)] };
    }
    throw new Error('Provider returned no tool call');
  }
  // §prep-verify: the ONLY close that counts is the delegate's OWN
  // end_preparation call. A synthesized end_preparation — the tool loop's
  // safe/allowance exit, always marked safeOutcome=true — means the round
  // ended without verification: the delegate is still working and is never
  // pushed into `prepared`, never force-closed here, and never marked
  // 'ready'. The engine grants fresh revision allowances (context-bounded)
  // until it verifies or the review hold opens.
  const tool = result.toolCalls[0];
  const unverifiedClose = tool?.name === 'end_preparation' && result.rawResponse.safeOutcome === true;
  if (result.budgetExhausted && !unverifiedClose) {
    state.preparationSourceReads[delegate.id] = sourceReads + result.sourceReads;
    // §prep: an allowance-exhausted end still commits the delegate's staged
    // memory writes — they were acknowledged to the model as staged, so
    // dropping them here would silently erase completed work.
    const effects: CommitEffects = { memoryWrites: [...result.memoryWrites] };
    if (reason === 'preparation_research') {
      state.preparationContinuations[delegate.id] = continuation + result.modelContinuations;
      return { type: 'preparation.research_limit', summary: `Research allowance ended for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.research_limit', `${delegate.country} reached the research continuation limit and entered finalization.`, delegate.id)], effects };
    }
    state.preparationFinalizations[delegate.id] = finalization + result.modelContinuations;
    if (revisionPending) {
      // §prep-revision: never force-close a delegate whose completion was
      // rejected — the round ends and the engine grants a fresh revision
      // allowance (context-bounded) so it continues working on the feedback.
      return { type: 'preparation.revision_round', summary: `Revision round ended for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.revision_round', `${delegate.country} exhausted a revision allowance and remains in preparation.`, delegate.id)], effects };
    }
    state.prepared.push(delegate.id);
    return { type: 'preparation.forced_closed', summary: `Preparation closed for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.forced_closed', `${delegate.country} reached the preparation limit and the Chair closed the session.`, delegate.id)], effects };
  }
  const events: StepEvent[] = [];
  const effects: CommitEffects = { memoryWrites: [...result.memoryWrites] };
  if (!tool) throw new Error('Provider returned no tool call');
  for (const write of result.memoryWrites) {
    if (write.kind === 'research') events.push(event('delegate_private', 'research.updated', 'Research bank updated.', delegate.id, { codePoints: write.codePoints }));
  }
  if (tool.name === 'end_preparation') {
    if (unverifiedClose) {
      // §prep-verify: the round ended without the delegate's own
      // verification call — record the unverified round and keep the
      // delegate working (the engine's revision machinery already treats
      // validation_flagged/final_readiness as context-bounded work).
      events.push(event('system', 'preparation.unverified_round', `${delegate.country} ended a preparation round without verifying completion.`, delegate.id));
    } else {
      state.prepared.push(delegate.id);
      events.push(event('system', 'preparation.delegate_closed', `${delegate.country} completed preparation.`, delegate.id));
    }
  }
  if (reason === 'preparation_research') state.preparationContinuations[delegate.id] = continuation + result.modelContinuations;
  else state.preparationFinalizations[delegate.id] = finalization + result.modelContinuations;
  state.preparationSourceReads[delegate.id] = sourceReads + result.sourceReads;
  return { type: 'preparation.continuation', summary: `Preparation continuation for ${delegate.country}`, events, phase: 'preparation', effects };
}

/**
 * §remediation Part I: the procedural-state motion-window fields represent
 * ONE active formal motion window only. Historical motions live in
 * `motions_v2`; without this reset, `listValidForWindow` keeps prior-window
 * motions eligible in later windows (they can re-enter ordering and
 * ballots). Call when entering a FRESH window: conference_reset →
 * motion_window, and session_execution:closing → motion_window. Never for
 * motion_window → motion_validation, motion_validation → motion_ballot,
 * failed-ballot progression, pause/resume, or attempt retry.
 */
export function resetMotionWindowState(state: ProceduralState): void {
  state.motionIds = [];
  state.orderedMotionIds = [];
  state.motionCursor = 0;
  state.selectedMotionId = null;
}

/**
 * reduceReset (§15.2 conference reset): archive preparation sessions, start
 * conference sessions, empty notebooks. Enters a fresh motion window.
 */
export function reduceReset(state: ProceduralState, delegates: DelegateView[]): StepDecision {
  resetMotionWindowState(state);
  const firstGeneration = (state.conferenceSessionGeneration ?? 0) === 0;
  state.conferenceSessionGeneration = (state.conferenceSessionGeneration ?? 0) + 1;
  const effects: CommitEffects = firstGeneration ? {
    archivePreparationSessions: true,
    startConferenceSessions: delegates.map((delegate) => delegate.id),
    memoryWrites: delegates.map((delegate) => ({ kind: 'notebook', delegateId: delegate.id, content: '', codePoints: 0 })),
  } : {
    startFreshConferenceSessions: delegates.map((delegate) => ({ delegateId: delegate.id, brief: `A new scheduled Committee Session is beginning. Retain the delegation's durable notebook and rely on the active-lineage timetable and summaries.` })),
  };
  return { type: 'conference.reset_completed', summary: 'conference.reset_completed', phase: 'motion_window', events: [event('system', 'conference.reset_completed', firstGeneration ? 'Preparation sessions were archived. Conference sessions started.' : 'Fresh delegate conversations started for the next scheduled Committee Session.')], effects };
}
export function reduceBallot(run: RunView, state: ProceduralState, delegates: DelegateView[], choices: string[], lookupMotion: (id: string) => MotionView | undefined, fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }, sessionOrdinal: number, resolvePresentation?: (motion: MotionView) => PresentationDocumentResolution, approvedUnspokenGslSpeakers: string[] = [], requiredYesThreshold: number = requiredYes(delegates.length)): StepDecision {
    const yes = choices.filter((choice) => choice === 'yes').length;
    const ballotId = `${run.id}_bal_${String(run.stepSeq + 1).padStart(6, '0')}`;
    const passed = yes >= requiredYesThreshold;
    const ballot={id:ballotId,motionId:state.selectedMotionId,requiredYes:requiredYesThreshold,yesCount:yes,passed,votes:[] as Array<{id:string;delegateId:string;choice:string;valid:boolean}>};
    const events: ReturnType<typeof event>[] = [event('public', 'chair.ballot_opened', 'The Chair opens the procedural vote.')];
    for (const [index, choice] of choices.entries()) {
      const valid = choice === 'yes' || choice === 'no';
      ballot.votes.push({id:`vote_${ballotId}_${index + 1}`,delegateId:delegates[index]!.id,choice,valid});
      events.push(event('public', 'vote.cast', `${delegates[index]!.country} votes ${choice}.`, delegates[index]!.id));
    }
    if (passed) {
      const motion = lookupMotion(state.selectedMotionId!);
      if (!motion) throw new Error('The passed motion is unavailable.');
      state.sessionCount += 1;
      // §9: durable identity sequence — never the mutable counter.
      const session = sessionFromPassedMotion(motion, sessionOrdinal, run.stepSeq + 1, resolvePresentation);
      state.activeSession = session;
      return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'session_execution', events: [...events, event('public', 'chair.ballot_result', 'The motion passes.')], effects: { ballots: [ballot], sessionOpens: [{ session }] } };
    }
    state.motionCursor += 1;
    const nextId = state.orderedMotionIds[state.motionCursor];
    if (nextId) {
      const next = lookupMotion(nextId)!;
      state.selectedMotionId = next.id;
      return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'motion_ballot', events: [...events, event('public', 'chair.ballot_result', 'The motion fails. The Chair proceeds to the next motion.')], effects: { ballots: [ballot] } };
    }
    // §gsl-return (spec: "if motion fails: return to gsl, same queue, next
    // approved speaker, not cleared"): when the last motion fails but the
    // speakers list still has approved-unspoken delegates, resume the GSL
    // instead of opening the fallback caucus. The queue is untouched; the
    // engine's gsl bootstrap schedules the next speech round.
    if (approvedUnspokenGslSpeakers.length > 0) {
      return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'gsl', events: [...events, event('public', 'chair.ballot_result', 'The motion fails; the Chair returns to the speakers list.')], effects: { ballots: [ballot] } };
    }
    const session = openSession(run, state, { topic: fallbackCaucus.topic, totalSeconds: fallbackCaucus.totalDurationSeconds, speakerSeconds: fallbackCaucus.speakerTimeSeconds, origin: { type: 'scenario_fallback' }, suspendedPhase: run.phase }, sessionOrdinal);
    return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'session_execution', events: [...events, event('public', 'chair.ballot_result', 'The motion fails; the Chair uses the fallback caucus.')], effects: { ballots: [ballot], sessionOpens: [{ session }] } };
}
