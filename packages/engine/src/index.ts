import type { DelegateView, InvocationReason, ProceduralPhase, RunView, TraceEvent } from '../../contracts/src/index.js';
import { ActivityExecutor, type AttemptContext } from '../../application/src/activity-executor.js';
import { settleActivities, toExecutionError, STOP_NOW_REASON, type ActivitySettlement } from '../../application/src/execution.js';
import { StepCommitter, type CommitResult, type ProceduralState } from '../../application/src/step-committer.js';
import { fallbackMotion, reduceBallot, reduceFloorWindow, reduceFormalPoints, reduceListenerBatch, reduceMotionValidation, reduceMotionWindow, reducePointResponse, reducePreparation, reduceReset, reduceSpeech, type StepDecision } from '../../application/src/resolution-reducer.js';
import { planCompaction, planNextStep } from '../../application/src/resolution-planner.js';
import { RuntimeEventService } from '../../application/src/runtime-event-service.js';
import { DeterministicMockAdapter, type ProviderAdapter } from '../../providers/src/index.js';
import { HarnessDatabase, NodeLivePublisher, SqliteRuntimeEventStore, type CommitEffects } from '../../persistence/src/index.js';
import { deterministicPick } from '../../domain/src/prng.js';
import { assertTransition, evaluateSpeech, requiredYes, selectSpeaker, validateMotion } from '../../domain/src/procedure.js';
import { codePointLength } from '../../domain/src/text.js';
import { toolsFor } from '../../domain/src/tools.js';
import { compactionBrief } from '../../domain/src/context.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';

type State = ProceduralState;
const asState = (input: Record<string,unknown>): State => input as unknown as State;
const event = (visibility: TraceEvent['visibility'], type: string, content: string, actorId: string | null = null, payload: Record<string,unknown> = {}): Omit<TraceEvent,'id'|'stepId'|'eventSeq'|'publicSeq'|'createdAt'> => ({ visibility,type,content,actorId,payload });

export class SimulationEngine {
  private readonly executor: ActivityExecutor;
  private readonly committer: StepCommitter;
  private attempt: AttemptContext | undefined;
  private plan: ResolutionPlan | undefined;
  constructor(private readonly store: HarnessDatabase, private readonly provider: ProviderAdapter, spine?: RuntimeEventService) {
    this.executor = new ActivityExecutor(store, spine ?? new RuntimeEventService(new SqliteRuntimeEventStore(store.db), new NodeLivePublisher()), provider);
    this.committer = new StepCommitter(store, this.executor);
  }
  /**
   * §4.3: run the planned branches for one step with an all-settled barrier.
   * Returns settled answers in original planned order. When the attempt
   * signal aborted with `stop_now`, the attempt is cancelled and `cancelled`
   * is returned (no commit follows). A terminal branch failure rejects after
   * every started branch has settled; the caller (advance) fails the attempt.
   */
  private async executeParallel<TInput, TOutput>(items: readonly TInput[], run: RunView, work: (item: TInput, index: number) => Promise<TOutput>): Promise<{ answers: TOutput[]; cancelled: boolean }> {
    const attempt = this.attempt;
    if (!attempt) throw new Error('No open attempt for parallel execution.');
    const settlements = await settleActivities(items, run.config.provider.concurrency, attempt, work);
    // stop_now wins over any branch outcome: cancel the attempt, commit nothing.
    if (attempt.signal.aborted && attempt.abortReason === STOP_NOW_REASON) {
      this.executor.cancelAttempt(attempt);
      return { answers: [], cancelled: true };
    }
    const rejected = settlements.find((entry): entry is Extract<ActivitySettlement<TOutput>, { status: 'rejected' }> => entry.status === 'rejected');
    if (rejected) throw rejected.error;
    // Aborted by an unknown reason (e.g. parent aborted between the top-of-
    // advance check and attempt opening) with no branch failure: cancel.
    if (attempt.signal.aborted) {
      this.executor.cancelAttempt(attempt);
      return { answers: [], cancelled: true };
    }
    const answers = settlements.map((entry): TOutput => {
      if (entry.status !== 'fulfilled') throw new Error(`Unexpected ${entry.status} branch settlement; the attempt cannot commit.`);
      return entry.value;
    });
    return { answers, cancelled: false };
  }
  private nextWorkerEpoch(runId: string, intendedStepSeq: number): number {
    return this.store.nextAttemptEpoch(runId, intendedStepSeq);
  }
  /** The execution context of the in-flight attempt, when one is open. */
  activeAttempt(): AttemptContext | undefined { return this.attempt; }
  async advance(runId: string, opts?: { workerOwner?: string; workerEpoch?: number; signal?: AbortSignal }): Promise<CommitResult> {
    const run = this.store.getRun(runId); if (!run) throw new Error('Run not found'); if (run.status === 'completed') throw new Error('Run is completed');
    if (opts?.signal?.aborted) return { outcome: 'cancelled', attemptId: '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
    const state = asState(this.store.state(runId));
    const compactDelegate=this.compactionCandidate(run);
    try {
      const workerEpoch = opts?.workerEpoch ?? this.nextWorkerEpoch(runId, run.stepSeq + 1);
      // §5.3: the fencing epoch stays constant for a coordinator loop; the
      // retry ordinal makes each retry's ids distinct.
      const retryOrdinal = this.store.nextAttemptOrdinal(runId, run.stepSeq + 1, workerEpoch);
      const plan = compactDelegate ? planCompaction(run, compactDelegate, workerEpoch, retryOrdinal) : planNextStep({ run, state, delegates: this.store.delegates(run.id), scenario: this.store.scenario(run.id), workerEpoch, retryOrdinal });
      this.attempt = this.executor.openAttempt(run, plan, { ...(opts?.workerOwner !== undefined ? { workerOwner: opts.workerOwner } : {}), ...(opts?.signal !== undefined ? { signal: opts.signal } : {}) });
      this.plan = plan;
      const result = compactDelegate ? this.compactSession(run, state, compactDelegate) : await this.dispatch(run, state);
      return result;
    } catch(error){
      const failure=toExecutionError(error);
      if(failure.kind==='cancelled'){if(this.attempt)this.executor.cancelAttempt(this.attempt);return this.cancelledResult(run);}
      if(failure.kind==='fenced'){
        // §7.6/§4: a stale worker's commit is rejected inside the transaction;
        // the attempt is abandoned, the run status is untouched, and the
        // current owner continues.
        if(this.attempt)this.executor.abandonAttempt(this.attempt,failure.message);
        return this.fencedResult(run);
      }
      const failedAttempt=this.attempt;
      const hardStop=error as Error&{code?:string;delegateId?:string;kind?:string};const hardStopKind=hardStop.kind==='context_hard_stop'||hardStop.code==='context_hard_stop';
      if(this.attempt)this.executor.failAttempt(this.attempt,error instanceof Error?error:new Error(String(error)));
      if(hardStopKind&&hardStop.delegateId){const delegate=this.store.delegates(runId).find((item)=>item.id===hardStop.delegateId);if(delegate){
        // §5.2-§5.3: compaction is a normal resolution attempt that inherits
        // the failed attempt's ownership (same lease epoch) and increments
        // the retry ordinal — never an implicit unfenced 'engine' attempt.
        const retryEpoch=opts?.workerEpoch!==undefined?(failedAttempt?.workerEpoch??opts.workerEpoch):this.nextWorkerEpoch(runId,run.stepSeq+1);
        const retryOrdinal=this.store.nextAttemptOrdinal(runId,run.stepSeq+1,retryEpoch);
        const plan=planCompaction(run,delegate,retryEpoch,retryOrdinal);
        this.attempt=this.executor.openAttempt(run,plan,{...(opts?.workerOwner!==undefined?{workerOwner:opts.workerOwner}:{}),...(opts?.signal!==undefined?{signal:opts.signal}:{})});
        this.plan=plan;try{const result=this.compactSession(run,state,delegate);return result;}catch(innerError){const innerFailure=toExecutionError(innerError);if(innerFailure.kind==='fenced'){if(this.attempt)this.executor.abandonAttempt(this.attempt,innerFailure.message);return this.fencedResult(run);}throw innerError;}
      }}
      throw error;
    }
    finally { this.attempt?.dispose(); this.attempt = undefined; this.plan = undefined; }
  }
  private async dispatch(run: RunView, state: State): Promise<CommitResult> {
    switch (run.phase) {
      case 'preparation': return await this.preparation(run, state);
      case 'conference_reset': return await this.reset(run, state);
      case 'motion_window': return await this.motionWindow(run, state);
      case 'motion_validation': return await this.motionValidation(run, state);
      case 'motion_ballot': return await this.motionBallot(run, state);
      case 'caucus_open': return this.transition(run, state, 'floor_window', 'caucus.opened', [event('public','chair.caucus_opened','The Chair opens the moderated caucus.')]);
      case 'floor_window': return await this.floorWindow(run, state);
      case 'speaker_recognition': return this.transition(run,state,'speech','speaker.recognition_ready',[]);
      case 'speech': return await this.speech(run,state);
      case 'listener_batch': return await this.listenerBatch(run,state);
      case 'formal_point_window': return await this.formalPointWindow(run,state);
      case 'point_response': return await this.pointResponse(run,state);
      case 'caucus_closed': return this.transition(run,state,'run_complete','run.completed',[event('system','run.completed','The run is complete.')],'completed');
      default: throw new Error(`No advance handler for ${run.phase}`);
    }
  }
  private compactionCandidate(run:RunView):DelegateView|undefined{if(run.phase==='preparation'||run.phase==='conference_reset'||run.phase==='caucus_closed'||run.phase==='run_complete')return undefined;const delegateId=this.store.compactionCandidate(run.id);return delegateId?this.store.delegates(run.id).find((delegate)=>delegate.id===delegateId):undefined;}
  private compactionReason(phase:ProceduralPhase):InvocationReason{return phase==='motion_window'?'motion_intent':phase==='motion_ballot'?'procedural_vote':phase==='floor_window'?'floor_intent':phase==='speech'?'recognized_speech':phase==='listener_batch'?'listen_to_utterance':phase==='formal_point_window'?'formal_point':phase==='point_response'?'answer_directed_point':'motion_intent';}
  private compactSession(run:RunView,state:State,delegate:DelegateView):CommitResult{const scenario=this.store.scenario(run.id);const session=this.store.activeSessionInfo(run.id,delegate.id,'conference');if(!session)throw new Error('Conference session is unavailable for compaction.');const notebook=this.store.readMemory('notebook',run.id,delegate.id);const publicEvents=this.store.events(run.id,'public');const brief=compactionBrief({country:delegate.country,committee:scenario.committee,agenda:scenario.agenda,knowledgeDate:scenario.knowledgeDate,phase:run.phase,cursor:session.cursor,notebook:notebook.content,ownSpeeches:publicEvents.filter((item)=>item.actorId===delegate.id&&item.type==='speech.delivered').map((item)=>item.content),lastPublicEvents:publicEvents.map((item)=>item.content),tools:toolsFor(this.compactionReason(run.phase),scenario.procedure.allowPointsOfInformation)});return this.transition(run,state,run.phase,'session.compacted',[event('system','session.compacted',`${delegate.country} received a compacted conference session.`,delegate.id,{fromGeneration:session.id,briefLength:codePointLength(brief)})],undefined,{compactSessions:[{delegateId:delegate.id,brief}]});}
  private async preparation(run:RunView,state:State): Promise<CommitResult> {
    state.preparationSourceReads??={};
    state.preparationFinalizations??={};
    const delegate = this.store.delegates(run.id).find((item)=>!state.prepared.includes(item.id));
    if (!delegate) return this.applyCommit(run,state,reducePreparation({run,state,delegate:undefined}));
    const continuation = state.preparationContinuations[delegate.id] ?? 0;
    const finalization=state.preparationFinalizations[delegate.id]??0;
    const sourceReads=state.preparationSourceReads[delegate.id]??0;
    const reason=continuation>=run.config.limits.preparationContinuations?'preparation_finalize':'preparation_research';
    if(continuation>=run.config.limits.preparationContinuations&&finalization>=2){return this.applyCommit(run,state,reducePreparation({run,state,delegate,reason,continuation,finalization,sourceReads}));}
    const result = await this.executor.runToolLoop(this.attempt!,run,delegate,reason,`opp_prepare_${run.stepSeq+1}_${delegate.id}`,continuation,sourceReads,finalization);
    return this.applyCommit(run,state,reducePreparation({run,state,delegate,reason,continuation,finalization,sourceReads,result}));
  }
  private reset(run:RunView,state:State): CommitResult { return this.applyCommit(run,state,reduceReset(this.store.delegates(run.id))); }
  private async motionWindow(run:RunView,state:State): Promise<CommitResult> {
    const delegates=this.store.delegates(run.id);
    const { answers, cancelled } = await this.executeParallel(delegates, run, (delegate) => this.executor.runToolLoop(this.attempt!,run,delegate,'motion_intent',`opp_motion_${run.stepSeq+1}_${delegate.id}`));
    if (cancelled) return this.cancelledResult(run);
    return this.applyCommit(run,state,reduceMotionWindow(run,state,delegates,answers));
  }
  private motionValidation(run:RunView,state:State): CommitResult {
    return this.applyCommit(run,state,reduceMotionValidation(run,state,this.store.validMotions(run.id),this.store.scenario(run.id).procedure.fallbackCaucus));
  }
  private async motionBallot(run: RunView, state: State): Promise<CommitResult> {
    const delegates = this.store.delegates(run.id);
    const { answers, cancelled } = await this.executeParallel(delegates, run, (delegate) => this.executor.runToolLoop(this.attempt!,run, delegate, 'procedural_vote', `opp_vote_${run.stepSeq+1}_${delegate.id}`));
    if (cancelled) return this.cancelledResult(run);
    const choices = answers.map((answer) => String(answer.toolCalls[0]?.arguments.choice ?? 'no'));
    return this.applyCommit(run,state,reduceBallot(run,state,delegates,choices,(id)=>this.store.motionById(run.id,id),this.store.scenario(run.id).procedure.fallbackCaucus));
  }
  private async floorWindow(run:RunView,state:State): Promise<CommitResult>{
    const delegates=this.store.delegates(run.id);
    const expired=state.caucusRemaining < (state.selectedMotion?.speakerSeconds??60);
    if (expired) return this.applyCommit(run,state,reduceFloorWindow(run,state,delegates,null));
    const { answers, cancelled } = await this.executeParallel(delegates, run, (delegate) => this.executor.runToolLoop(this.attempt!,run,delegate,'floor_intent',`opp_floor_${run.stepSeq+1}_${delegate.id}`));
    if (cancelled) return this.cancelledResult(run);
    return this.applyCommit(run,state,reduceFloorWindow(run,state,delegates,answers));
  }
  private async speech(run:RunView,state:State): Promise<CommitResult>{
    const delegate=this.store.delegates(run.id).find((item)=>item.id===state.currentSpeaker);
    if(!delegate)throw new Error('No recognized speaker');
    const answer=await this.executor.runToolLoop(this.attempt!,run,delegate,'recognized_speech',`opp_speech_${run.stepSeq+1}_${delegate.id}`);
    return this.applyCommit(run,state,reduceSpeech(run,state,delegate,answer));
  }
  private async listenerBatch(run:RunView,state:State): Promise<CommitResult>{
    const listeners=this.store.delegates(run.id).filter((delegate)=>delegate.id!==state.currentSpeaker);
    const { answers, cancelled } = await this.executeParallel(listeners, run, (delegate) => this.executor.runToolLoop(this.attempt!,run,delegate,'listen_to_utterance',`opp_listen_${run.stepSeq+1}_${delegate.id}`));
    if (cancelled) return this.cancelledResult(run);
    const latestPublic=this.store.events(run.id,'public').at(-1)?.publicSeq??0;
    return this.applyCommit(run,state,reduceListenerBatch(run,state,listeners,answers,latestPublic,this.store.scenario(run.id).procedure.allowPointsOfInformation));
  }
  private async formalPointWindow(run:RunView,state:State): Promise<CommitResult>{
    const scenario=this.store.scenario(run.id);
    const delegates=this.store.delegates(run.id);
    if(!scenario.procedure.allowPointsOfInformation)return this.applyCommit(run,state,reduceFormalPoints(run,state,delegates,null,false,0));
    const { answers, cancelled } = await this.executeParallel(delegates, run, (delegate) => this.executor.runToolLoop(this.attempt!,run,delegate,'formal_point',`opp_point_${run.stepSeq+1}_${delegate.id}`,0,0,0,true));
    if (cancelled) return this.cancelledResult(run);
    const priorEvents=this.store.events(run.id).length;
    return this.applyCommit(run,state,reduceFormalPoints(run,state,delegates,answers,true,priorEvents));
  }
  private async pointResponse(run:RunView,state:State): Promise<CommitResult>{
    const pending=state.pendingPoint;
    if(!pending)return this.applyCommit(run,state,reducePointResponse(run,state,undefined));
    const delegate=this.store.delegates(run.id).find((item)=>item.id===pending.target);
    if(!delegate)throw new Error('The directed point target is unavailable.');
    const answer=await this.executor.runToolLoop(this.attempt!,run,delegate,'answer_directed_point',`opp_point_answer_${pending.eventId}`,0,0,0,true);
    return this.applyCommit(run,state,reducePointResponse(run,state,pending,delegate,answer));
  }
  /** §4.6: cancelled result — no step ID, retained committed state only. */
  private cancelledResult(run: RunView): CommitResult {
    return { outcome: 'cancelled', attemptId: this.attempt?.attemptId ?? '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
  }

  /** §4.6: fenced result — the commit was rejected; the run stays alive. */
  private fencedResult(run: RunView): CommitResult {
    return { outcome: 'fenced', attemptId: this.attempt?.attemptId ?? '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
  }

  /** §15: assert the transition, then commit the reducer's decision. */
  private applyCommit(run:RunView,state:State,decision:StepDecision):CommitResult{
    if(run.phase!==decision.phase)assertTransition(run.phase,decision.phase);
    return this.committer.commit({run,state,type:decision.type,summary:decision.summary,events:decision.events,phase:decision.phase,...(decision.status===undefined?{}:{status:decision.status}),...(decision.effects===undefined?{}:{effects:decision.effects}),...(this.attempt?{attempt:this.attempt}:{}),...(this.plan?{plan:this.plan}:{}),...(this.attempt?.signal?{signal:this.attempt.signal}:{})});
  }
  private transition(run:RunView,state:State,phase:ProceduralPhase,type:string,events:ReturnType<typeof event>[],status?:RunView['status'],effects?:CommitEffects):CommitResult{
    return this.applyCommit(run,state,{type,summary:type,events,phase,...(status===undefined?{}:{status}),...(effects===undefined?{}:{effects})});
  }
}

export function initialState(): State { return { prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {}, motionIds: [], orderedMotionIds: [], motionCursor: 0, caucusRemaining: 0, priorSpeaker: null, currentSpeaker: null }; }
