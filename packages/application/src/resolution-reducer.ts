/**
 * Resolution reducer (revision directive §15, §15.2).
 *
 * Small pure functions per resolution type: settled activity outcomes become
 * a StepDecision (phase, events, effects, status) — never SQL, never I/O.
 * The engine's phase handlers orchestrate execution and apply the decision
 * via the StepCommitter.
 */
import type { DelegateView, ProceduralPhase, RunView, TraceEvent } from '../../contracts/src/index.js';
import type { CommitEffects } from '../../persistence/src/index.js';
import { evaluateSpeech, requiredYes, selectSpeaker, validateMotion } from '../../domain/src/procedure.js';
import { deterministicPick } from '../../domain/src/prng.js';
import { codePointLength } from '../../domain/src/text.js';
import type { ToolLoopResult } from './activity-executor.js';
import type { ProceduralState } from './step-committer.js';

export type { ProceduralState } from './step-committer.js';
export type { ToolLoopResult } from './activity-executor.js';

/** A directed point awaiting an answer (state.pendingPoint). */
export type StatePendingPoint = { eventId: string; delegateId: string; target: string; pointType: string; content: string };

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

/** §15.2: the scenario fallback caucus as a selected-motion shape. */
export function fallbackMotion(fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }): NonNullable<ProceduralState['selectedMotion']> {
  return { id: 'fallback', topic: fallbackCaucus.topic, totalSeconds: fallbackCaucus.totalDurationSeconds, speakerSeconds: fallbackCaucus.speakerTimeSeconds, fallback: true };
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
  const reason = input.reason ?? (continuation >= run.config.limits.preparationContinuations ? 'preparation_finalize' : 'preparation_research');
  if (continuation >= run.config.limits.preparationContinuations && finalization >= 2) {
    state.prepared.push(delegate.id);
    return { type: 'preparation.forced_closed', summary: `Preparation closed for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.forced_closed', `${delegate.country} reached the preparation limit and the Chair closed the session.`, delegate.id)] };
  }
  const result = input.result!;
  if (result.budgetExhausted) {
    state.preparationSourceReads[delegate.id] = sourceReads + result.sourceReads;
    if (reason === 'preparation_research') {
      state.preparationContinuations[delegate.id] = continuation + result.modelContinuations;
      return { type: 'preparation.research_limit', summary: `Research allowance ended for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.research_limit', `${delegate.country} reached the research continuation limit and entered finalization.`, delegate.id)] };
    }
    state.preparationFinalizations[delegate.id] = finalization + result.modelContinuations;
    state.prepared.push(delegate.id);
    return { type: 'preparation.forced_closed', summary: `Preparation closed for ${delegate.country}`, phase: 'preparation', events: [event('system', 'preparation.forced_closed', `${delegate.country} reached the preparation limit and the Chair closed the session.`, delegate.id)] };
  }
  const tool = result.toolCalls[0];
  const events: StepEvent[] = [];
  const effects: CommitEffects = { memoryWrites: [...result.memoryWrites] };
  if (!tool) throw new Error('Provider returned no tool call');
  for (const write of result.memoryWrites) {
    if (write.kind === 'research') events.push(event('delegate_private', 'research.updated', 'Research bank updated.', delegate.id, { codePoints: write.codePoints }));
  }
  if (tool.name === 'end_preparation') {
    state.prepared.push(delegate.id);
    events.push(event('system', result.rawResponse.safeOutcome === true ? 'preparation.forced_closed' : 'preparation.delegate_closed', result.rawResponse.safeOutcome === true ? `${delegate.country} did not complete preparation and the Chair closed the session.` : `${delegate.country} completed preparation.`, delegate.id));
  }
  if (reason === 'preparation_research') state.preparationContinuations[delegate.id] = continuation + result.modelContinuations;
  else state.preparationFinalizations[delegate.id] = finalization + result.modelContinuations;
  state.preparationSourceReads[delegate.id] = sourceReads + result.sourceReads;
  return { type: 'preparation.continuation', summary: `Preparation continuation for ${delegate.country}`, events, phase: 'preparation', effects };
}

/**
 * reduceReset (§15.2 conference reset): archive preparation sessions, start
 * conference sessions, empty notebooks.
 */
export function reduceReset(delegates: DelegateView[]): StepDecision {
  const effects: CommitEffects = {
    archivePreparationSessions: true,
    startConferenceSessions: delegates.map((delegate) => delegate.id),
    memoryWrites: delegates.map((delegate) => ({ kind: 'notebook', delegateId: delegate.id, content: '', codePoints: 0 })),
  };
  return { type: 'conference.reset_completed', summary: 'conference.reset_completed', phase: 'motion_window', events: [event('system', 'conference.reset_completed', 'Preparation sessions were archived. Conference sessions started with empty notebooks.')], effects };
}

/**
 * reduceMotionWindow (§15.2): collect and validate motions from settled
 * outcomes in deterministic delegate order.
 */
export function reduceMotionWindow(run: RunView, state: ProceduralState, delegates: DelegateView[], answers: ToolLoopResult[]): StepDecision {
    const events: StepEvent[] = [];
    const effects: CommitEffects = { motions: [] };
    for(const [index,result] of answers.entries()){const delegate=delegates[index]!;const tool=result.toolCalls[0];if(tool?.name==='raise_motion'){const input={motionType:String(tool.arguments.motion_type) as 'moderated_caucus',topic:String(tool.arguments.topic??''),totalDurationSeconds:Number(tool.arguments.total_duration_seconds),speakerTimeSeconds:Number(tool.arguments.speaker_time_seconds)};const validation=validateMotion(input);const id=`mot_${run.id}_${String(run.stepSeq + 1).padStart(10,'0')}_${String(index + 1).padStart(6,'0')}`;const valid=validation.valid;effects.motions!.push({id,delegateId:delegate.id,topic:input.topic,totalSeconds:input.totalDurationSeconds,speakerSeconds:input.speakerTimeSeconds,valid,ruling:valid?'accepted':validation.message});if(valid)state.motionIds.push(id);events.push(event('public',valid?'motion.submitted':'chair.motion_rejected',valid?`${delegate.country} moves for a moderated caucus on ${input.topic}.`:`The Chair rules ${delegate.country}'s motion out of order.`,delegate.id,{motionId:id}));}else events.push(event('public','motion.no_action',`${delegate.country} does not raise a motion.`,delegate.id));}
    return { type: 'motion.window_closed', summary: 'motion.window_closed', phase: 'motion_validation', events, effects };
}
/**
 * reduceMotionValidation (§15.2): order valid motions deterministically
 * (longest first, ties broken by draw); fall back to the scenario caucus.
 */
export function reduceMotionValidation(run: RunView, state: ProceduralState, rows: Array<{ id: string; topic: string; total_seconds: number; speaker_seconds: number }>, fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }): StepDecision {
  if(!rows.length){const fallback=fallbackMotion(fallbackCaucus);state.selectedMotion=fallback;state.caucusRemaining=fallback.totalSeconds;return { type: 'caucus.fallback', summary: 'caucus.fallback', phase: 'caucus_open', events: [event('public','chair.fallback_caucus',`The Chair opens a ${fallback.totalSeconds}-second moderated caucus with ${fallback.speakerSeconds}-second speaking time on “${fallback.topic}”.`)] }}const top=rows.filter((row)=>row.total_seconds===rows[0]!.total_seconds&&row.speaker_seconds===rows[0]!.speaker_seconds);const draw=deterministicPick(run.seed,'motion_order_tie_break',run.stepSeq+1,top.map((row)=>row.id));const first=rows.find((row)=>row.id===draw.result)!;const ordered=[first,...rows.filter((row)=>row.id!==first.id)];state.orderedMotionIds=ordered.map((row)=>row.id);state.motionCursor=0;state.selectedMotion={id:first.id,topic:first.topic,totalSeconds:first.total_seconds,speakerSeconds:first.speaker_seconds,fallback:false};return { type: 'motion.ordered', summary: 'motion.ordered', phase: 'motion_ballot', events: [event('public','chair.motion_order','The Chair will vote on the valid motions in procedural order.',null,{motionIds:state.orderedMotionIds})], effects: { randomDraws: [drawEffect(run.id, run.stepSeq + 1, 'motion_order_tie_break', top.map((row) => row.id), draw.seed, draw.result)] } } 
}

/**
 * reduceBallot (§15.2): count procedural votes in deterministic delegate
 * order; threshold decides pass, next motion, or fallback.
 */
export function reduceBallot(run: RunView, state: ProceduralState, delegates: DelegateView[], choices: string[], lookupMotion: (id: string) => { id: string; topic: string; total_seconds: number; speaker_seconds: number } | undefined, fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }): StepDecision {
    const yes = choices.filter((choice) => choice === 'yes').length;
    const ballotId = `${run.id}_bal_${String(run.stepSeq + 1).padStart(6, '0')}`;
    const passed = yes >= requiredYes(delegates.length);
    const ballot={id:ballotId,motionId:state.selectedMotion?.id??null,requiredYes:requiredYes(delegates.length),yesCount:yes,passed,votes:[] as Array<{id:string;delegateId:string;choice:string;valid:boolean}>};
    const events: ReturnType<typeof event>[] = [event('public', 'chair.ballot_opened', 'The Chair opens the procedural vote.')];
    for (const [index, choice] of choices.entries()) {
      const valid = choice === 'yes' || choice === 'no';
      ballot.votes.push({id:`vote_${ballotId}_${index + 1}`,delegateId:delegates[index]!.id,choice,valid});
      events.push(event('public', 'vote.cast', `${delegates[index]!.country} votes ${choice}.`, delegates[index]!.id));
    }
    if (passed) {
      state.caucusRemaining = state.selectedMotion!.totalSeconds;
      return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'caucus_open', events: [...events, event('public', 'chair.ballot_result', 'The motion passes.')], effects: { ballots: [ballot] } };
    }
    state.motionCursor += 1;
    const nextId = state.orderedMotionIds[state.motionCursor];
    if (nextId) {
      const next = lookupMotion(nextId)!;
      state.selectedMotion = { id: next.id, topic: next.topic, totalSeconds: next.total_seconds, speakerSeconds: next.speaker_seconds, fallback: false };
      return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'motion_ballot', events: [...events, event('public', 'chair.ballot_result', 'The motion fails. The Chair proceeds to the next motion.')], effects: { ballots: [ballot] } };
    }
    state.selectedMotion = fallbackMotion(fallbackCaucus);
    state.caucusRemaining = state.selectedMotion.totalSeconds;
    return { type: 'motion.ballot_closed', summary: 'motion.ballot_closed', phase: 'caucus_open', events: [...events, event('public', 'chair.ballot_result', 'The motion fails; the Chair uses the fallback caucus.')], effects: { ballots: [ballot] } };
}
/**
 * reduceFloorWindow (§15.2): collect floor requests, deterministic speaker
 * selection with fairness counts and tie-break draws. The time-expired
 * decision belongs to the caller (it must skip execution); pass
 * `answers: null` for it.
 */
export function reduceFloorWindow(run: RunView, state: ProceduralState, delegates: DelegateView[], answers: ToolLoopResult[] | null): StepDecision {
  if (answers === null) {
    return { type: 'caucus.time_expired', summary: 'caucus.time_expired', phase: 'caucus_closed', events: [event('public','chair.caucus_closed','The Chair closes the caucus.')] };
  }
  const requesters=delegates.filter((_,index)=>answers[index]?.toolCalls[0]?.name==='request_floor').map((delegate)=>delegate.id); if(!requesters.length)return { type: 'caucus.no_speakers', summary: 'caucus.no_speakers', phase: 'caucus_closed', events: [event('public','chair.no_speakers','The Chair received no requests for the floor and closes the caucus.')] }; const counts=Object.fromEntries(delegates.map((delegate)=>[delegate.id,delegate.speakingCount]));const picked=deterministicPick(run.seed,'speaker_selection',run.stepSeq+1,requesters);
// §18.2: record EVERY selection stage separately with its own seed and
// candidates — never a stage-2 result under stage-1's seed.
const drawEffects=[drawEffect(run.id,run.stepSeq+1,'speaker_selection',requesters,picked.seed,picked.result)];
const speaker=selectSpeaker(requesters,counts,state.priorSpeaker,(candidates)=>{
  if(candidates.includes(picked.result))return picked.result;
  const filtered=deterministicPick(run.seed,'speaker_selection_filtered',run.stepSeq+1,candidates);
  drawEffects.push(drawEffect(run.id,run.stepSeq+1,'speaker_selection_filtered',candidates,filtered.seed,filtered.result));
  return filtered.result;
})!;state.currentSpeaker=speaker;return { type: 'speaker.recognized', summary: 'speaker.recognized', phase: 'speaker_recognition', events: [event('public','chair.speaker_recognized',`The Chair recognizes ${delegates.find((delegate)=>delegate.id===speaker)!.country}.`,speaker,{requesters,seed:picked.seed})], effects: { randomDraws: drawEffects } }; 
}

/**
 * reduceSpeech (§15.2): evaluate the delivered speech, apply the time budget,
 * cut off at the limit, route to the listener batch.
 */
export function reduceSpeech(run: RunView, state: ProceduralState, delegate: DelegateView, answer: ToolLoopResult): StepDecision {
  state.caucusRemaining-=state.selectedMotion!.speakerSeconds;state.priorSpeaker=delegate.id;if(answer.rawResponse.safeOutcome===true)return { type: 'speech.absent', summary: 'speech.absent', phase: 'floor_window', events: [event('public','chair.procedural_absence',`${delegate.country} did not submit a valid speech.`,delegate.id)], effects: { speakingCountIncrements: [delegate.id] } };const text=String(answer.toolCalls[0]?.arguments.text??'');const evaluated=evaluateSpeech(text,state.selectedMotion!.speakerSeconds,run.config.limits.speechRate);if(evaluated.kind==='reject')return { type: 'speech.absent', summary: 'speech.absent', phase: 'floor_window', events: [event('public','chair.procedural_absence',`${delegate.country} did not submit a valid speech.`,delegate.id)], effects: { speakingCountIncrements: [delegate.id] } };return { type: 'speech.delivered', summary: 'speech.delivered', phase: 'listener_batch', events: [event('public','speech.delivered',evaluated.published,delegate.id),...(evaluated.kind==='cutoff'?[event('public','chair.speech_cutoff','The Chair calls the delegate to order at the time limit.',delegate.id)]:[])], effects: { speakingCountIncrements: [delegate.id] } };
}

/**
 * reduceListenerBatch (§15.2): listener barrier — notes and cursor advances
 * per listener, failures recorded, route to formal points or the floor.
 */
export function reduceListenerBatch(run: RunView, state: ProceduralState, listeners: DelegateView[], answers: ToolLoopResult[], latestPublic: number, pointsEnabled: boolean): StepDecision {
  const effects:CommitEffects={memoryWrites:[],cursorAdvances:[]};const failed:string[]=[];for(const [index,answer] of answers.entries()){if(answer.rawResponse.safeOutcome===true){failed.push(listeners[index]!.id);continue;}if(answer.toolCalls[0]?.name==='end_turn'){effects.memoryWrites!.push(...answer.memoryWrites);if(!answer.memoryWrites.length){const content=`# Listener notes\n\nSynthetic observation after ${state.currentSpeaker}.`;effects.memoryWrites!.push({kind:'notebook',delegateId:listeners[index]!.id,content,codePoints:codePointLength(content)});}effects.cursorAdvances!.push({delegateId:listeners[index]!.id,publicSeq:latestPublic});}}return { type: 'listener_batch.completed', summary: 'listener_batch.completed', phase: pointsEnabled ? 'formal_point_window' : 'floor_window', events: [event('system','listener_batch.completed','All non-speakers completed the listener barrier.',null,{listeners:listeners.map((delegate)=>delegate.id),failed})], effects };
}

/**
 * reduceFormalPoints (§15.2): validate raised points, route to the directed
 * target or close the window. `allowPoints: false` disables the window.
 */
export function reduceFormalPoints(run: RunView, state: ProceduralState, delegates: DelegateView[], answers: ToolLoopResult[] | null, allowPoints: boolean, priorEvents: number): StepDecision {
  if (!allowPoints) {
    return { type: 'points.disabled', summary: 'points.disabled', phase: 'floor_window', events: [] };
  }
  if (answers === null) {
    return { type: 'point.window_closed', summary: 'point.window_closed', phase: state.pendingPoint ? 'point_response' : 'floor_window', events: [] };
  }
  const events: StepEvent[] = [];
  for(const [index,answer] of answers.entries()){const delegate=delegates[index]!;const tool=answer.toolCalls[0];if(tool?.name!=='raise_point')continue;const target=String(tool.arguments.target??'');const validTarget=target==='chair'||delegates.some((item)=>item.id===target);if(!validTarget){events.push(event('public','chair.point_rejected',`The Chair rules ${delegate.country}'s point out of order.`,delegate.id));continue;}const eventId=`${run.id}_evt_${String(priorEvents+events.length+1).padStart(6,'0')}`;const pointType=String(tool.arguments.point_type??'');const content=String(tool.arguments.content??'');events.push(event('public','point.raised',`${delegate.country} raises a point of ${pointType}.`,delegate.id,{pointEventId:eventId,target,pointType,content}));if(target==='chair')events.push(event('public','chair.point_ruled','The Chair rules on the point.',null,{pointEventId:eventId}));else if(!state.pendingPoint)state.pendingPoint={eventId,delegateId:delegate.id,target,pointType,content};}
    return { type: 'point.window_closed', summary: 'point.window_closed', phase: state.pendingPoint ? 'point_response' : 'floor_window', events };
}

/**
 * reducePointResponse (§15.2): validate the directed answer and route back
 * to the floor window.
 */
export function reducePointResponse(run: RunView, state: ProceduralState, pending: StatePendingPoint | undefined, delegate?: DelegateView, answer?: ToolLoopResult): StepDecision {
  if (!pending) return { type: 'point.response_not_required', summary: 'point.response_not_required', phase: 'floor_window', events: [] };
  if (!delegate || !answer) throw new Error('The directed point target is unavailable.');
  const tool = answer.toolCalls[0];
  const correct = tool?.name === 'answer_point' && String(tool.arguments.point_event_id) === pending.eventId && answer.rawResponse.safeOutcome !== true;
  delete state.pendingPoint;
  return { type: correct ? 'point.answered' : 'point.unanswered', summary: correct ? 'point.answered' : 'point.unanswered', phase: 'floor_window', events: [correct ? event('public', 'point.answered', `${delegate.country} answers the directed point.`, delegate.id, { pointEventId: pending.eventId, text: String(tool?.arguments.text ?? '') }) : event('public', 'chair.point_unanswered', `The Chair records no valid answer from ${delegate.country}.`, delegate.id, { pointEventId: pending.eventId })] };
}