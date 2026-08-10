import type { DelegateView, InvocationReason, MotionView, ParticipationWindowKind, ProceduralPhase, RunView, TraceEvent, ChairCommandView } from '../../contracts/src/index.js';
import { ActivityExecutor, isDeferredAnswer, type AttemptContext, type DeferredAnswer } from './activity-executor.js';
import { settleActivities, toExecutionError, STOP_NOW_REASON, type ActivitySettlement } from './execution.js';
import { StepCommitter, type CommitResult, type ProceduralState } from './step-committer.js';
import { reduceBallot, reduceMotionValidation, reduceMotionWindow, reducePreparation, reduceReset, type StepDecision } from './resolution-reducer.js';
import { planCompaction, planNextStep } from './resolution-planner.js';
import { registeredSessionKinds, sessionHandlerFor } from './session-registry.js';
import type { PresentationDocumentResolution } from '../../domain/src/session.js';
import { buildRoomPlanContext, type RoomPlanContext } from './deliberation-room-context.js';
import { ChairCommandService, chairCommandView, type ChairCommandContext } from './chair-command-service.js';
import { DelegateControlService } from './delegate-control-service.js';
import { RuntimeEventService } from './runtime-event-service.js';
import { SqliteRuntimeDeliveryBroker } from './runtime-delivery-broker.js';
import type { ProviderAdapter } from '../../providers/src/index.js';
import { HarnessDatabase, SqliteDocumentRepository, SqliteRuntimeEventStore, type CommitEffects } from '../../persistence/src/index.js';
import type { DocumentRepository } from '../../ports/src/index.js';
import { assertTransition } from '../../domain/src/procedure.js';
import { codePointLength } from '../../domain/src/text.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { toolsFor } from '../../domain/src/tools.js';
import { compactionBrief } from '../../domain/src/context.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';

type State = ProceduralState;
const asState = (input: Record<string,unknown>): State => input as unknown as State;
const event = (visibility: TraceEvent['visibility'], type: string, content: string, actorId: string | null = null, payload: Record<string,unknown> = {}): Omit<TraceEvent,'id'|'stepId'|'eventSeq'|'publicSeq'|'createdAt'> => ({ visibility,type,content,actorId,payload });

export class SimulationEngine {
  private readonly executor: ActivityExecutor;
  private readonly committer: StepCommitter;
  /** §Phase-4: committed room facts for the in-flight step (unmoderated). */
  private roomContext: RoomPlanContext | undefined;
  private readonly documents: DocumentRepository;
  private attempt: AttemptContext | undefined;
  private plan: ResolutionPlan | undefined;
  private readonly chairCommands: ChairCommandService;
  private readonly delegateControl: DelegateControlService;
  constructor(private readonly store: HarnessDatabase, private readonly provider: ProviderAdapter, spine?: RuntimeEventService, documents: DocumentRepository = new SqliteDocumentRepository(store.db)) {
    this.documents = documents;
    this.delegateControl = new DelegateControlService(store, { currentStepId: (runId) => store.latestCommittedStepId(runId) });
    // §8: a standalone spine (worker process, no polling) fans deliveries
    // in-process through the broker without a projector — the API process's
    // poller owns projection for cross-process SSE delivery.
    const eventStore = new SqliteRuntimeEventStore(store.db);
    this.executor = new ActivityExecutor(store, spine ?? new RuntimeEventService(eventStore, new SqliteRuntimeDeliveryBroker(eventStore), store), provider, this.delegateControl);
    this.committer = new StepCommitter(store, this.executor);
    this.chairCommands = new ChairCommandService(store, documents);
  }
  /** §Phase-7: controller-neutral delegate surface (assignments, windows,
   * submissions, direct notes). Shared with the API. */
  delegateControlService(): DelegateControlService { return this.delegateControl; }
  /** §Phase-7: procedural Chair control — accept/capabilities (API surface). */
  chairCommandService(): ChairCommandService { return this.chairCommands; }
  /**
   * §4.3: run the planned branches for one step with an all-settled barrier.
   * Returns settled answers in original planned order. When the attempt
   * signal aborted with `stop_now`, the attempt is cancelled and `cancelled`
   * is returned (no commit follows). A terminal branch failure rejects after
   * every started branch has settled; the caller (advance) fails the attempt.
   * §remediation 7.2: a branch may defer — a human-controlled delegate has
   * no validated submission. The attempt is abandoned, no commit follows,
   * and the run pauses (windows stay open for the submission).
   */
  private async executeParallel<TInput, TOutput>(items: readonly TInput[], run: RunView, work: (item: TInput, index: number) => Promise<TOutput | DeferredAnswer>, windowKinds: readonly ParticipationWindowKind[] = []): Promise<{ answers: TOutput[]; cancelled: boolean; deferred: boolean }> {
    const attempt = this.attempt;
    if (!attempt) throw new Error('No open attempt for parallel execution.');
    const settlements = await settleActivities(items, run.config.provider.concurrency, attempt, work);
    // stop_now wins over any branch outcome: cancel the attempt, commit nothing.
    if (attempt.signal.aborted && attempt.abortReason === STOP_NOW_REASON) {
      this.executor.cancelAttempt(attempt);
      this.executor.windowSettlementsForKinds(attempt, run, windowKinds, 'cancelled').forEach((settlement) => this.executor.settleWindowDirect(run.id, settlement.id, 'cancelled'));
      return { answers: [], cancelled: true, deferred: false };
    }
    const rejected = settlements.find((entry): entry is Extract<ActivitySettlement<TOutput | DeferredAnswer>, { status: 'rejected' }> => entry.status === 'rejected');
    if (rejected) {
      // §remediation 8.1: the step will not commit — cancel its windows.
      this.executor.windowSettlementsForKinds(attempt, run, windowKinds, 'cancelled').forEach((settlement) => this.executor.settleWindowDirect(run.id, settlement.id, 'cancelled'));
      throw rejected.error;
    }
    // Aborted by an unknown reason (e.g. parent aborted between the top-of-
    // advance check and attempt opening) with no branch failure: cancel.
    if (attempt.signal.aborted) {
      this.executor.cancelAttempt(attempt);
      return { answers: [], cancelled: true, deferred: false };
    }
    if (settlements.some((entry) => entry.status === 'fulfilled' && isDeferredAnswer(entry.value))) {
      this.executor.abandonAttempt(attempt, 'awaiting_delegate_input');
      return { answers: [], cancelled: false, deferred: true };
    }
    const answers = settlements.map((entry): TOutput => {
      if (entry.status !== 'fulfilled') throw new Error(`Unexpected ${entry.status} branch settlement; the attempt cannot commit.`);
      return entry.value as TOutput;
    });
    return { answers, cancelled: false, deferred: false };
  }
  private nextWorkerEpoch(runId: string, intendedStepSeq: number): number {
    return this.store.nextAttemptEpoch(runId, intendedStepSeq);
  }
  /** The execution context of the in-flight attempt, when one is open. */
  activeAttempt(): AttemptContext | undefined { return this.attempt; }
  async advance(runId: string, opts?: { workerOwner?: string; workerEpoch?: number; signal?: AbortSignal; controlGate?: boolean }): Promise<CommitResult> {
    const run = this.store.getRun(runId); if (!run) throw new Error('Run not found'); if (run.status === 'completed') throw new Error('Run is completed');
    if (opts?.signal?.aborted) return { outcome: 'cancelled', attemptId: '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
    const state = asState(this.store.state(runId));
    const compactDelegate=this.compactionCandidate(run);
    try {
      const workerEpoch = opts?.workerEpoch ?? this.nextWorkerEpoch(runId, run.stepSeq + 1);
      // §5.3: the fencing epoch stays constant for a coordinator loop; the
      // retry ordinal makes each retry's ids distinct.
      const retryOrdinal = this.store.nextAttemptOrdinal(runId, run.stepSeq + 1, workerEpoch);
      // §Phase-4: the unmoderated handler plans over committed room facts;
      // the context is built once per advance and shared with the reducer.
      const activeSession = state.activeSession;
      this.roomContext = activeSession?.kind === 'unmoderated_caucus'
        ? buildRoomPlanContext(this.store, this.documents, run, activeSession)
        : undefined;
      // §audit PERF-03: prompt construction reuses the shared snapshot.
      this.executor.roomContextOverride = this.roomContext !== undefined && activeSession?.kind === 'unmoderated_caucus'
        ? { context: this.roomContext, session: { cycle: activeSession.cycle, finalCycle: activeSession.finalCycle } }
        : null;
      // §Phase-7 coordinator priority: a queued Chair command whose
      // expectations still match committed state runs BEFORE the normal
      // procedural resolution; stale commands are rejected transactionally.
      this.store.rejectStaleChairCommands(run.id, run.stepSeq);
      const claimedRow = compactDelegate ? undefined : this.store.claimChairCommand(run.id, { stepSeq: run.stepSeq, phase: run.phase, activeSessionId: state.activeSession?.id ?? null });
      this.chairCommand = claimedRow ? (chairCommandView(claimedRow)) : undefined;
      const plan = compactDelegate ? planCompaction(run, compactDelegate, workerEpoch, retryOrdinal) : this.chairCommand
        ? this.chairCommands.plan(this.chairCommand, { run, state, workerEpoch, retryOrdinal })
        : planNextStep({ run, state, delegates: this.store.delegates(run.id), scenario: this.store.scenario(run.id), workerEpoch, retryOrdinal, ...(this.roomContext ? { rooms: this.roomContext } : {}) });
      this.attempt = this.executor.openAttempt(run, plan, { ...(opts?.workerOwner !== undefined ? { workerOwner: opts.workerOwner } : {}), ...(opts?.signal !== undefined ? { signal: opts.signal } : {}), ...(opts?.controlGate !== undefined ? { controlGate: opts.controlGate } : {}) });
      this.plan = plan;
      const result = compactDelegate ? this.compactSession(run, state, compactDelegate) : this.chairCommand ? this.executeChairCommand(run, state, this.chairCommand) : await this.dispatch(run, state);
      if (result.outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
      this.executor.roomContextOverride = null;
      return result;
    } catch(error){
      this.executor.roomContextOverride = null;
      const failure=toExecutionError(error);
      if(failure.kind==='cancelled'){
        if(this.attempt){
          this.executor.cancelAttempt(this.attempt);
          // Phase B (§9): the DURABLE stop fence path (a stop_now accepted
          // by another process) reaches here WITHOUT a local abort — settle
          // the attempt's plan windows as cancelled, exactly like the
          // local-abort path. Idempotent: windows already cancelled are
          // skipped (only 'open' windows are settled).
          this.executor.settlePlanWindowsDirect(this.attempt, run, 'cancelled');
        }
        return this.cancelledResult(run);
      }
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
        this.attempt=this.executor.openAttempt(run,plan,{...(opts?.workerOwner!==undefined?{workerOwner:opts.workerOwner}:{}),...(opts?.signal!==undefined?{signal:opts.signal}:{}),...(opts?.controlGate!==undefined?{controlGate:opts.controlGate}:{})});
        this.plan=plan;try{const result=this.compactSession(run,state,delegate);return result;}catch(innerError){const innerFailure=toExecutionError(innerError);if(innerFailure.kind==='fenced'){if(this.attempt)this.executor.abandonAttempt(this.attempt,innerFailure.message);return this.fencedResult(run);}throw innerError;}
      }}
      throw error;
    }
    finally { this.attempt?.dispose(); this.attempt = undefined; this.plan = undefined; this.roomContext = undefined; this.chairCommand = undefined; }
  }
  private chairCommand: ChairCommandView | undefined;
  /** §Phase-7: execute the claimed Chair command as a normal resolution —
   * one system chair_ruling activity, reduce + commit (never bypasses the
   * planner/reducer/committer path). */
  private executeChairCommand(run: RunView, state: State, command: ChairCommandView): CommitResult {
    const scenario = this.store.scenario(run.id);
    const ctx: ChairCommandContext = {
      run, state, command,
      delegates: this.store.delegates(run.id),
      scenario,
      documents: this.documents,
      resolvePresentation: (motion) => this.resolvePresentationDocument(motion),
      ...(this.roomContext ? { rooms: this.roomContext } : {}),
    };
    const decision = this.chairCommands.reduce(ctx);
    return this.applyCommit(run, state, decision);
  }
  private async dispatch(run: RunView, state: State): Promise<CommitResult> {
    switch (run.phase) {
      case 'preparation': return await this.preparation(run, state);
      case 'conference_reset': return this.reset(run, state);
      case 'note_passing': return await this.notePassing(run, state);
      case 'motion_window': return await this.motionWindow(run, state);
      case 'motion_validation': return this.motionValidation(run, state);
      case 'motion_ballot': return await this.motionBallot(run, state);
      case 'session_execution': return await this.executeActiveSession(run, state);
      case 'run_complete':
        throw new Error('Run is completed');
      default:
        throw new Error(`No advance handler for ${run.phase}`);
    }
  }

  /** §Phase-1: the active session's handler owns planning and reduction. */
  private async executeActiveSession(run: RunView, state: State): Promise<CommitResult> {
    const session = state.activeSession;
    if (!session) throw new Error('session_execution requires activeSession');
    const handler = sessionHandlerFor(session.kind);
    const { outcomes, cancelled, deferred, windowSettlements } = await this.executor.executePlan(this.attempt!, this.plan!, run);
    if (cancelled) return this.cancelledResult(run);
    // §remediation 7.2: a human-controlled delegate has no validated
    // submission — pause the run; the windows stay open for the submission.
    if (deferred) return this.deferredResult(run);
    const scenario = this.store.scenario(run.id);
    const decision = handler.reduce({
      run,
      state,
      session,
      delegates: this.store.delegates(run.id),
      outcomes,
      context: {
        pointsEnabled: scenario.procedure.allowPointsOfInformation,
        latestPublic: this.store.latestPublicSeq(run.id),
        priorEvents: this.store.countEvents(run.id),
        completion: scenario.procedure.completion,
        cotwEmptyFloor: scenario.procedure.cotwEmptyFloor,
        visibleEventIds: new Set(this.store.publicEventIdsThrough(run.id, this.store.latestPublicSeq(run.id))),
        ...(this.plan ? { plan: this.plan } : {}),
        ...(this.roomContext ? { rooms: this.roomContext } : {}),
        ...(session.kind === 'draft_resolution_presentation' ? { documentContent: this.documents.currentRevision(run.id, (session).draftResolutionId).content } : {}),
      },
    });
    if (windowSettlements.length > 0 || this.executor.pendingSubmissionConsumptions(this.attempt!).length > 0) {
      decision.effects = {
        ...(decision.effects ?? {}),
        ...(windowSettlements.length > 0 ? { participationWindowSettlements: windowSettlements } : {}),
        ...(this.executor.pendingSubmissionConsumptions(this.attempt!).length > 0 ? { submissionConsumptions: this.executor.pendingSubmissionConsumptions(this.attempt!) } : {}),
      };
    }
    return this.applyCommit(run, state, decision);
  }
  private compactionCandidate(run:RunView):DelegateView|undefined{if(run.phase==='preparation'||run.phase==='conference_reset'||run.phase==='note_passing'||run.phase==='run_complete')return undefined;const delegateId=this.store.compactionCandidate(run.id);return delegateId?this.store.delegates(run.id).find((delegate)=>delegate.id===delegateId):undefined;}
  private compactionReason(phase:ProceduralPhase,state:State):InvocationReason{return phase==='motion_window'?'motion_intent':phase==='motion_ballot'?'procedural_vote':phase==='session_execution'?this.sessionCompactionReason(state):'motion_intent';}
  /** §Phase-1: the session stage the run is currently in decides the reason. */
  /** §audit BENCH-04: the compaction reason follows the ACTIVE session kind's
   * stage machine — every registered kind maps to its own exposure instead
   * of falling back to moderated-caucus/motion semantics. */
  private sessionCompactionReason(state:State):InvocationReason{
    const session=state.activeSession;if(!session)return 'motion_intent';
    switch(session.kind){
      case 'moderated_caucus': switch(session.stage){case 'floor_window':return 'floor_intent';case 'speech':return 'recognized_speech';case 'listener_batch':return 'listen_to_utterance';case 'formal_point_window':return 'formal_point';case 'point_response':return 'answer_directed_point';default:return 'motion_intent';}
      case 'consultation_of_whole': switch(session.stage){case 'floor_window':return 'cotw_floor_intent';case 'speech':return 'cotw_speech';case 'listener_batch':return 'cotw_listen';default:return 'motion_intent';}
      case 'unmoderated_caucus': return (session.stage==='opening'||session.stage==='closing')?'motion_intent':'substream_room_turn';
      case 'draft_resolution_presentation': switch(session.stage){case 'presentation':return 'draft_resolution_presentation';case 'question_window':case 'question_recognition':return 'draft_resolution_question';case 'question_response':return 'draft_resolution_answer';default:return 'motion_intent';}
      default: return 'motion_intent';
    }
  }
  private compactSession(run:RunView,state:State,delegate:DelegateView):CommitResult{const scenario=this.store.scenario(run.id);const session=this.store.activeSessionInfo(run.id,delegate.id,'conference');if(!session)throw new Error('Conference session is unavailable for compaction.');const notebook=this.store.readMemory('notebook',run.id,delegate.id);const publicEvents=this.store.events(run.id,'public');const brief=compactionBrief({country:delegate.country,committee:scenario.committee,agenda:scenario.agenda,knowledgeDate:scenario.knowledgeDate,phase:run.phase,cursor:session.cursor,notebook:notebook.content,ownSpeeches:publicEvents.filter((item)=>item.actorId===delegate.id&&item.type==='speech.delivered').map((item)=>item.content),lastPublicEvents:publicEvents.map((item)=>item.content),activeSession:state.activeSession?{kind:state.activeSession.kind,stage:state.activeSession.stage}:null,tools:toolsFor(this.compactionReason(run.phase,state),scenario.procedure.allowPointsOfInformation)});return this.transition(run,state,run.phase,'session.compacted',[event('system','session.compacted',`${delegate.country} received a compacted conference session.`,delegate.id,{fromGeneration:session.id,briefLength:codePointLength(brief)})],undefined,{compactSessions:[{delegateId:delegate.id,brief}]});}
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
  private reset(run:RunView,state:State): CommitResult { return this.applyCommit(run,state,reduceReset(state,this.store.delegates(run.id))); }
  private async notePassing(run:RunView,state:State): Promise<CommitResult> {
    const delegates=this.store.delegates(run.id);
    const messaging=run.config.messaging;
    const participants=messaging?.mode==='all_at_interval'?delegates:delegates.length?[delegates[(state.notePassingCursor??0)%delegates.length]!]:[];
    const {answers,cancelled,deferred}=await this.executeParallel(participants,run,(delegate)=>this.executor.runToolLoop(this.attempt!,run,delegate,'note_passing',`opp_note_${run.stepSeq+1}_${delegate.id}`));
    if(cancelled)return this.cancelledResult(run);
    if(deferred)return this.deferredResult(run);
    const effects:CommitEffects={delegateMessages:[]};
    const events:ReturnType<typeof event>[]=[];
    for(const [index,answer] of answers.entries()){
      const sender=participants[index]!;
      const call=answer.toolCalls.find((item)=>item.name==='send_direct_note');
      if(!call)continue;
      const recipientId=String(call.arguments.recipient_delegate_id??'');
      const recipient=delegates.find((item)=>item.id===recipientId);
      if(!recipient||recipient.id===sender.id)continue;
      const subject=typeof call.arguments.subject==='string'?call.arguments.subject:null;
      const text=String(call.arguments.text??'').trim();
      if(!text)continue;
      const messageId=`note_${sha256Canonical({runId:run.id,stepSeq:run.stepSeq+1,senderId:sender.id,recipientId,callId:call.id}).slice(0,24)}`;
      const activity=this.plan?.activities.find((item)=>item.actorId===sender.id&&item.activityType==='pass_diplomatic_note');
      effects.delegateMessages!.push({id:messageId,senderDelegateId:sender.id,recipientDelegateId:recipientId,subject,text,textHash:sha256Canonical({text}),authorControllerType:'agent',authorPrincipalId:null,authorInvocationId:this.store.toolCallInvocationId(run.id,call.id)??null,authorActivityId:activity?.id??null,authorCommandId:null});
      events.push(event('delegate_private','delegate.note_sent',`${sender.country} sends a private note to ${recipient.country}.`,sender.id,{messageId,recipientDelegateId:recipientId,subject}));
    }
    state.notePassingTurnsSincePhase=0;
    if(messaging?.mode==='round_robin'&&delegates.length>0)state.notePassingCursor=((state.notePassingCursor??0)+1)%delegates.length;
    const returnPhase=state.notePassingReturnPhase??'motion_window';
    state.notePassingReturnPhase=null;
    return this.applyCommit(run,state,{type:'note_passing.completed',summary:'Private note exchange completed',phase:returnPhase,events:[...events,event('system','note_passing.completed','The private note interval closed.')],effects});
  }
  private motionValidationContext(run: RunView, state: State) {
    const scenario = this.store.scenario(run.id);
    return {
      allowedMotionTypes: new Set(scenario.procedure.allowedMotionTypes),
      activeSessionId: state.activeSession?.id ?? null,
      // §remediation Part IV: the approved set comes from the Phase-3
      // repository — never a placeholder empty set.
      approvedDraftResolutionIds: new Set(this.documents.listApprovedDraftResolutionIds(run.id)),
      implementedSessionKinds: registeredSessionKinds(),
      configuration: scenario.procedure.configuration,
    };
  }
  private async motionWindow(run:RunView,state:State): Promise<CommitResult> {
    const delegates=this.store.delegates(run.id);
    const { answers, cancelled, deferred } = await this.executeParallel(delegates, run, (delegate) => this.executor.delegateAnswer(this.attempt!,run,delegate,'motion_intent',`opp_motion_${run.stepSeq+1}_${delegate.id}`, delegates.map((item) => item.id)), ['motion_intent']);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    const decision = reduceMotionWindow(run,state,delegates,answers,this.motionValidationContext(run,state));
    const consumptions = this.executor.pendingSubmissionConsumptions(this.attempt!);
    decision.effects = { ...(decision.effects ?? {}), participationWindowSettlements: this.executor.windowSettlementsForKinds(this.attempt!, run, ['motion_intent'], 'settled'), ...(consumptions.length > 0 ? { submissionConsumptions: consumptions } : {}) };
    return this.applyCommit(run,state,decision);
  }
  private motionValidation(run:RunView,state:State): CommitResult {
    const scenario = this.store.scenario(run.id);
    return this.applyCommit(run,state,reduceMotionValidation(run,state,this.store.listValidForWindow(run.id,state.motionIds),scenario.procedure.fallbackCaucus,scenario.procedure.precedence));
  }
  private async motionBallot(run: RunView, state: State): Promise<CommitResult> {
    const delegates = this.store.delegates(run.id);
    const { answers, cancelled, deferred } = await this.executeParallel(delegates, run, (delegate) => this.executor.delegateAnswer(this.attempt!,run, delegate, 'procedural_vote', `opp_vote_${run.stepSeq+1}_${delegate.id}`, delegates.map((item) => item.id)), ['procedural_vote']);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    const choices = answers.map((answer) => String(answer.toolCalls[0]?.arguments.choice ?? 'no'));
    const decision = reduceBallot(run,state,delegates,choices,(id)=>this.store.get(run.id,id),this.store.scenario(run.id).procedure.fallbackCaucus,(motion)=>this.resolvePresentationDocument(motion));
    const consumptions = this.executor.pendingSubmissionConsumptions(this.attempt!);
    decision.effects = { ...(decision.effects ?? {}), participationWindowSettlements: this.executor.windowSettlementsForKinds(this.attempt!, run, ['procedural_vote'], 'settled'), ...(consumptions.length > 0 ? { submissionConsumptions: consumptions } : {}) };
    return this.applyCommit(run,state,decision);
  }
  /** §4.6: cancelled result — no step ID, retained committed state only. */
  private cancelledResult(run: RunView): CommitResult {
    return { outcome: 'cancelled', attemptId: this.attempt?.attemptId ?? '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
  }

  /** §remediation 7.2: deferred result — a human-controlled delegate needs
   * a submission before this step can commit. The attempt was already
   * abandoned by the executor; no step commits and the run pauses. */
  private deferredResult(run: RunView): CommitResult {
    return { outcome: 'deferred', blockingReason: 'awaiting_delegate_input', attemptId: this.attempt?.attemptId ?? '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
  }

  /** §4.6: fenced result — the commit was rejected; the run stays alive. */
  private fencedResult(run: RunView): CommitResult {
    return { outcome: 'fenced', attemptId: this.attempt?.attemptId ?? '', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
  }

  /** §15: assert the transition, then commit the reducer's decision. */
  private applyCommit(run:RunView,state:State,decision:StepDecision):CommitResult{
    if(run.phase!=='preparation'&&run.phase!=='conference_reset'&&run.phase!=='note_passing'&&decision.phase!=='run_complete'){
      const delegateTurns=(this.plan?.activities??[]).filter((activity)=>activity.actorId!==null&&activity.activityType!=='compact_delegate_session').length;
      if(delegateTurns>0){
        state.notePassingTurnsSincePhase=(state.notePassingTurnsSincePhase??0)+delegateTurns;
        const messaging=run.config.messaging;
        if(messaging?.enabled===true&&state.notePassingTurnsSincePhase>=messaging.intervalTurns){
          state.notePassingReturnPhase = decision.phase as Exclude<ProceduralPhase, 'preparation' | 'conference_reset' | 'note_passing'>;
          decision={...decision,phase:'note_passing',events:[...decision.events,event('system','note_passing.opened','The Chair opens a private note interval.',null,{mode:messaging.mode,intervalTurns:messaging.intervalTurns})]};
        }
      }
    }
    if(run.phase!==decision.phase)assertTransition(run.phase,decision.phase);
    return this.committer.commit({run,state,type:decision.type,summary:decision.summary,events:decision.events,phase:decision.phase,...(decision.status===undefined?{}:{status:decision.status}),...(decision.effects===undefined?{}:{effects:decision.effects}),...(this.attempt?{attempt:this.attempt}:{}),...(this.plan?{plan:this.plan}:{}),...(this.attempt?.signal?{signal:this.attempt.signal}:{})});
  }
  /** §Phase-6: engine-resolved document facts for a presentation
   * session (approved FROZEN revision + active sponsors + scenario
   * budget). The reducer stays pure; eligibility violations here surface
   * as engine failures (the motion validator already gated approval). */
  private resolvePresentationDocument(motion: MotionView): PresentationDocumentResolution {
    const draftResolutionId = (motion.payload as { draftResolutionId: string }).draftResolutionId;
    const document = this.documents.get(motion.runId, draftResolutionId);
    if (!document || document.documentType !== 'draft_resolution' || document.status !== 'approved' || document.editMode !== 'frozen' || document.submittedRevision === null) {
      throw new Error(`Draft resolution ${draftResolutionId} is not approved and frozen; it cannot be presented.`);
    }
    const roster = new Set(this.store.delegates(motion.runId).map((delegate) => delegate.id));
    const sponsors = this.documents.sponsorDelegateIds(motion.runId, draftResolutionId).filter((id) => roster.has(id));
    const scenario = this.store.scenario(motion.runId);
    return {
      draftResolutionId,
      approvedRevision: document.submittedRevision,
      presentingSponsorIds: sponsors,
      leadSponsorId: sponsors[0] ?? null,
      maxQuestions: scenario.procedure.presentation.maxQuestions,
      presentationSeconds: scenario.procedure.presentation.presentationSeconds,
      questionSeconds: scenario.procedure.presentation.questionSeconds,
      answerMode: scenario.procedure.presentation.answerMode,
    };
  }
  private transition(run:RunView,state:State,phase:ProceduralPhase,type:string,events:ReturnType<typeof event>[],status?:RunView['status'],effects?:CommitEffects):CommitResult{
    return this.applyCommit(run,state,{type,summary:type,events,phase,...(status===undefined?{}:{status}),...(effects===undefined?{}:{effects})});
  }
}

export function initialState(): State { return { prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {}, motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: null, sessionCount: 0, notePassingTurnsSincePhase: 0, notePassingCursor: 0, notePassingReturnPhase: null }; }
