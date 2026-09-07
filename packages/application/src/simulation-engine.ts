import type { DelegateView, InvocationReason, MotionView, ParticipationWindowKind, ProceduralPhase, RunView, TraceEvent, ChairCommandView } from '../../contracts/src/index.js';
import type { ProviderToolCall, ProviderAdapter } from '../../providers/src/index.js';
import { ActivityExecutor, isDeferredAnswer, type AttemptContext, type DeferredAnswer } from './activity-executor.js';
import type { ToolLoopResult } from './execution/tool-loop.js';
import { settleActivities, toExecutionError, STOP_NOW_REASON, type ActivitySettlement } from './execution.js';
import { preparationCircuitDecision, preparationFailureDisposition, preparationParkDecision, settlementPolicy } from './execution/settlement-policy.js';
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
import { HarnessDatabase, SqliteDocumentRepository, SqliteRuntimeEventStore, type CommitEffects } from '../../persistence/src/index.js';
import type { DocumentRepository } from '../../ports/src/index.js';
import { assertTransition, thresholdYes } from '../../domain/src/procedure.js';
import { codePointLength } from '../../domain/src/text.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { noteId, backroomRoomId, stepId as mintStepId } from '../../domain/src/ids.js';
import { roomMessageIdFor } from '../../domain/src/deliberation-room.js';
import { backroomGroups, backroomParticipants } from './resolution-planner.js';
import { toolsFor } from '../../domain/src/tools.js';
import { compactionBrief } from '../../domain/src/context.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';
import { ScheduledSessionService } from './scheduled-session-service.js';
import { delegationHasRight } from '../../domain/src/scenario-policy.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/index.js';
import type { ProviderConfigurationService } from './provider-configuration.js';
import type { HybridSourceSearch } from './source-search/hybrid-source-search.js';
import { RollCallService } from './roll-call-service.js';
import { GslService } from './gsl-service.js';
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
  private readonly scheduledSessions: ScheduledSessionService;
  private readonly spine: RuntimeEventService;
  readonly rollCall: RollCallService;
  readonly gsl: GslService;
  constructor(private readonly store: HarnessDatabase, private readonly provider: ProviderAdapter, spine?: RuntimeEventService, documents: DocumentRepository = new SqliteDocumentRepository(store.db), extensions?: HarnessExtensionRegistry, providerConfig?: ProviderConfigurationService, private readonly sourceSearch?: Pick<HybridSourceSearch, 'search'>) {
    this.documents = documents;
    this.delegateControl = new DelegateControlService(store, { currentStepId: (runId) => store.latestCommittedStepId(runId) });
    // §8: a standalone spine (worker process, no polling) fans deliveries
    // in-process through the broker without a projector — the API process's
    // poller owns projection for cross-process SSE delivery.
    const eventStore = new SqliteRuntimeEventStore(store.db);
    this.spine = spine ?? new RuntimeEventService(eventStore, new SqliteRuntimeDeliveryBroker(eventStore), store);
    this.executor = new ActivityExecutor(store, this.spine, provider, this.delegateControl, extensions, providerConfig, this.sourceSearch);
    this.committer = new StepCommitter(store, this.executor);
    this.chairCommands = new ChairCommandService(store, documents);
    this.scheduledSessions = new ScheduledSessionService(store);
    this.rollCall = new RollCallService(store);
    this.gsl = new GslService(store);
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
      const retryOrdinal = this.store.nextAttemptOrdinal(runId, run.stepSeq + 1);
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
      // §Phase-7b: roll call already closable → stage zero rows. The hook below
      // closes without dispatch, so any planned row would only be skipped.
      // Read-only pre-check; the hook stays the single writer of the close.
      const branch = this.store.timelines.activeBranch(run.id);
      const curInstance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id)?.id ?? null : null;
      const rcOpen = run.phase === 'roll_call' ? this.store.rollCall.getOpenForRun(run.id, curInstance) : null;
      const rollCallClosable = !!rcOpen && this.rollCall.canClose(run.id, curInstance);
      // §gsl-transition: auto-forward accepts every pending GSL request
      // (chair_can_override); manual mode still approves via the operator panel.
      let gslSpeakers: string[] = [];
      if (run.phase === 'gsl' && curInstance !== null) {
        const queue = this.store.gsl.getQueue(run.id, curInstance);
        if (queue) {
          const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ id: string; delegate_id: string; status: string; position: number | null }>;
          if (this.store.controlExecutionMode(run.id) === 'continuous') {
            const stepId = mintStepId(run.id, run.stepSeq + 1);
            let position = Math.max(0, ...entries.filter((entry) => entry.status === 'approved').map((entry) => entry.position ?? 0));
            for (const entry of entries.filter((candidate) => candidate.status === 'pending')) {
              position += 1;
              this.store.gsl.approve(entry.id, position, stepId);
              entry.status = 'approved';
              entry.position = position;
            }
          }
          gslSpeakers = entries.filter((entry) => entry.status === 'approved').sort((a, b) => (a.position ?? 99) - (b.position ?? 99)).map((entry) => entry.delegate_id);
        }
      }
      const plan = compactDelegate ? planCompaction(run, compactDelegate, workerEpoch, retryOrdinal) : this.chairCommand
        ? this.chairCommands.plan(this.chairCommand, { run, state, workerEpoch, retryOrdinal })
        : planNextStep({ run, state, delegates: this.store.delegates(run.id), scenario: this.store.scenario(run.id), workerEpoch, retryOrdinal, ...(gslSpeakers.length > 0 ? { gslSpeakers } : {}), ...(this.roomContext ? { rooms: this.roomContext } : {}) });
      const stagedPlan = rollCallClosable ? { ...plan, activities: [] } : plan;
      this.attempt = this.executor.openAttempt(run, stagedPlan, { ...(opts?.workerOwner !== undefined ? { workerOwner: opts.workerOwner } : {}), ...(opts?.signal !== undefined ? { signal: opts.signal } : {}), ...(opts?.controlGate !== undefined ? { controlGate: opts.controlGate } : {}) });
      this.plan = stagedPlan;
      // Task 3: roll_call -> gsl -> motion_window per scheduled session instance.
      // Operator-gated phases park the run: the hold/voting/completed states
      // resolve through journey commands or HOLD_REQUIRED, never the auto flow.
      const needsConferenceFlow = !['preparation', 'preparation_review', 'session_hold', 'substantive_voting', 'run_complete'].includes(run.phase);
      // Roll-call/GSL bootstrap runs ONLY in its own phases. Past the floor
      // opening (motion_window and everything downstream) every advance must
      // reach dispatch — otherwise the hook re-commits threshold_reached and
      // pins (or regresses) the run at motion_window forever.
      if (needsConferenceFlow && ['conference_reset', 'roll_call', 'gsl'].includes(run.phase)) {
        const branch = this.store.timelines.activeBranch(runId);
        const curInstance = branch ? this.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null : null;
        const rcOpen = this.store.rollCall.getOpenForRun(runId, curInstance);
        if (rcOpen) {
          if (!this.rollCall.canClose(runId, curInstance)) {
            this.executor.roomContextOverride = null;
            if (run.phase !== 'roll_call') {
              const result = this.applyCommit(run, state, { type: 'roll_call.awaiting', summary: 'Awaiting roll call', phase: 'roll_call' as ProceduralPhase, status: 'paused', events: [event('system', 'roll_call.awaiting', 'Awaiting roll call.', null, { scheduledSessionInstanceId: curInstance })] });
              if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
              return result;
            }
          } else {
            this.rollCall.closeForRun(runId);
            if (curInstance !== null) {
              const q = this.store.gsl.getQueue(runId, curInstance);
              if (!q) this.gsl.ensureQueue(runId, curInstance);
            }
            const result = this.applyCommit(run, state, { type: 'roll_call.closed', summary: 'Roll call closed', phase: 'gsl' as ProceduralPhase, status: 'paused', events: [event('system', 'roll_call.closed', 'Roll call closed.', null, { scheduledSessionInstanceId: curInstance })] });
            if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
            this.executor.roomContextOverride = null;
            return result;
          }
        } else {
          if (!this.store.rollCall.hasAnySession(runId, curInstance)) {
            this.rollCall.ensureForSession(runId, curInstance);
            const result = this.applyCommit(run, state, { type: 'roll_call.opened', summary: 'Roll call opened', phase: 'roll_call' as ProceduralPhase, status: 'paused', events: [event('system', 'roll_call.opened', 'Roll call opened.', null, { scheduledSessionInstanceId: curInstance })] });
            if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
            this.executor.roomContextOverride = null;
            return result;
          }
        }
        const stillOpen = rcOpen && !this.rollCall.canClose(runId, curInstance);
        if (!stillOpen && curInstance !== null) {
          const queue = this.store.gsl.getQueue(runId, curInstance);
          if (!queue) {
            this.gsl.ensureQueue(runId, curInstance);
            state.gslEmptyRounds = 0;
            const result = this.applyCommit(run, state, { type: 'gsl.opened', summary: 'GSL opened', phase: 'gsl' as ProceduralPhase, status: 'paused', events: [event('system', 'gsl.opened', 'GSL opened.', null, { scheduledSessionInstanceId: curInstance })] });
            if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
            this.executor.roomContextOverride = null;
            return result;
          }
          // §gsl-return: after a failed ballot returned the floor to the GSL,
          // the threshold is already met but approved speakers still need to
          // deliver — skip the threshold commit until the resume is drained,
          // then reopen the motion window (floor stays open).
          const resumedPending = state.gslResumedFromMotions === true && this.gsl.hasApprovedUnspoken(runId, curInstance);
          if (state.gslResumedFromMotions === true && !resumedPending) state.gslResumedFromMotions = false;
          if (this.gsl.canOpenFloor(runId, curInstance) && !resumedPending) {
            state.gslEmptyRounds = 0;
            const result = this.applyCommit(run, state, { type: 'gsl.threshold_reached', summary: 'GSL threshold reached', phase: 'motion_window' as ProceduralPhase, events: [event('system', 'gsl.threshold_reached', 'GSL threshold reached.', null, {})] });
            if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
            this.executor.roomContextOverride = null;
            return result;
          }
          if (run.phase !== 'gsl') {
            const result = this.applyCommit(run, state, { type: 'gsl.awaiting_speakers', summary: 'Awaiting GSL speakers', phase: 'gsl' as ProceduralPhase, status: 'paused', events: [event('system', 'gsl.awaiting_speakers', 'GSL awaiting speakers.', null, {})] });
            if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
            this.executor.abandonAttempt(this.attempt, 'gsl_awaiting');
            this.executor.roomContextOverride = null;
            return { outcome: 'paused', blockingReason: 'hold_requires_operator_action', retainedStepSeq: run.stepSeq, retainedPhase: run.phase } as CommitResult;
          }
          // In gsl phase, threshold not yet reached - schedule gsl activities via dispatch.
          // The attempt must stay live: dispatch runs the gsl delegate
          // tool-loops on it, and the commit settles it. (Abandoning here
          // fenced every delegate write via the attempt guard.)
          // Empty-queue escape hatch (mirrors caucus.no_speakers): a full
          // sign-up round where nobody joins increments the counter; two in
          // a row means no delegate wants the floor, so the Chair opens it
          // for motions instead of looping gsl_request turns forever.
          // ponytail: run-global counter, approximate across rollbacks.
          const signups = this.store.gsl.listEntries(String(queue.id));
          if (signups.length > 0) {
            if (state.gslEmptyRounds) state.gslEmptyRounds = 0;
          } else {
            const emptyRounds = (state.gslEmptyRounds ?? 0) + 1;
            if (emptyRounds >= (this.store.scenario(run.id).procedure.majorities?.gslEmptyRoundsBeforeFloor ?? 2)) {
              state.gslEmptyRounds = 0;
              const result = this.applyCommit(run, state, { type: 'gsl.no_speakers', summary: 'GSL closed with no speakers', phase: 'motion_window' as ProceduralPhase, events: [event('system', 'gsl.no_speakers', 'No delegate requested the floor; the Chair opens the floor for motions.', null, {})] });
              if ((result as { outcome?: string }).outcome !== 'committed') this.store.releaseRunningChairCommand(run.id);
              this.executor.roomContextOverride = null;
              return result;
            }
            state.gslEmptyRounds = emptyRounds;
          }
          this.executor.roomContextOverride = null;
        }
      }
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
      if (failure.kind === 'hold_required') {
        // §hold: the run is paused at a session boundary; a step cannot run
        // until the operator issues a Journey action. Abandon the attempt
        // (never fail it), restore paused, and stop the loop.
        if (this.attempt) this.executor.abandonAttempt(this.attempt, failure.message);
        this.store.markRunPaused(runId);
        this.spine.runStatusChanged(runId, 'running', 'paused');
        return { outcome: 'paused', blockingReason: 'hold_requires_operator_action', retainedStepSeq: run.stepSeq, retainedPhase: run.phase };
      }
      const failedAttempt=this.attempt;
      const hardStop=error as Error&{code?:string;delegateId?:string;kind?:string};const hardStopKind=hardStop.kind==='context_hard_stop'||hardStop.code==='context_hard_stop';
      if(this.attempt)this.executor.failAttempt(this.attempt,error instanceof Error?error:new Error(String(error)));
      if(hardStopKind&&hardStop.delegateId){const delegate=this.store.delegates(runId).find((item)=>item.id===hardStop.delegateId);if(delegate){
        // §5.2-§5.3: compaction is a normal resolution attempt that inherits
        // the failed attempt's ownership (same lease epoch) and increments
        // the retry ordinal — never an implicit unfenced 'engine' attempt.
        const retryEpoch=opts?.workerEpoch!==undefined?(failedAttempt?.workerEpoch??opts.workerEpoch):this.nextWorkerEpoch(runId,run.stepSeq+1);
        const retryOrdinal=this.store.nextAttemptOrdinal(runId,run.stepSeq+1);
        const plan=planCompaction(run,delegate,retryEpoch,retryOrdinal);
        try{
          const retryAttempt=this.executor.openAttempt(run,plan,{...(opts?.workerOwner!==undefined?{workerOwner:opts.workerOwner}:{}),...(opts?.signal!==undefined?{signal:opts.signal}:{}),...(opts?.controlGate!==undefined?{controlGate:opts.controlGate}:{})});
          this.attempt=retryAttempt;this.plan=plan;const result=this.compactSession(run,state,delegate);return result;
        }catch(innerError){const innerFailure=toExecutionError(innerError);if(innerFailure.kind==='fenced'){// §9.2: the retry may be blocked AT ACTIVATION (lease already taken
          // over) — nothing was opened, so abandon only an attempt this
          // retry actually created, never the failed original.
          if(this.attempt&&this.attempt!==failedAttempt)this.executor.abandonAttempt(this.attempt,innerFailure.message);return this.fencedResult(run);}throw innerError;}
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
      case 'preparation_review': return this.preparationReview(run,state);
      case 'conference_reset': return this.reset(run, state);
      case 'note_passing': return await this.notePassing(run, state);
      case 'backroom_diplomacy': return await this.backroomDiplomacy(run, state);
      case 'roll_call': return await this.rollCallPhase(run, state);
      case 'gsl': return await this.gslPhase(run, state);
      case 'motion_window': return await this.motionWindow(run, state);
      case 'motion_validation': return this.motionValidation(run, state);
      case 'motion_ballot': return await this.motionBallot(run, state);
      case 'session_execution': return await this.executeActiveSession(run, state);
      case 'session_hold':
        throw Object.assign(new Error('A Committee Session hold requires an operator action.'), { code: 'HOLD_REQUIRED' });
      case 'substantive_voting':
        return await this.substantiveVoting(run, state);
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
        completion: scenario.procedure.completion,
        cotwEmptyFloor: scenario.procedure.cotwEmptyFloor,
        visibleEventIds: new Set(this.store.publicEventIdsThrough(run.id, this.store.latestPublicSeq(run.id))),
        // §9: durable question identity — reserved per question at reduce
        // time (rollback→fork never re-derives an abandoned id).
        reserveQuestionOrdinal: () => this.store.identities.reserve(run.id, 'draft_resolution_question'),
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
    const delegates = this.store.delegates(run.id);
    const pending = delegates.filter((item)=>!state.prepared.includes(item.id));
    if (!pending.length) return this.applyCommit(run,state,{...reducePreparation({run,state,delegate:undefined}),phase:'preparation_review',status:'paused',events:[event('system','preparation.review_opened','Preparation is ready for operator review.')]});
    const overview = this.store.preparation.overview(run.id);
    const summaries = new Map(overview.delegates.map((item)=>[item.delegateId,item]));
    // §prep-revision: the revision working budget is the SESSION CONTEXT,
    // never the continuation allowance. A delegate whose completion request
    // was rejected (unresolved validation findings, or returned by the
    // operator as validation_flagged/final_readiness) keeps receiving fresh
    // revision rounds while its committed context telemetry stays below the
    // hard-stop ceiling; at the ceiling it is handed back to the review hold.
    const contextAllowsRevision = (delegateId: string): boolean => this.store.preparation.latestContextLevel(run.id, delegateId) !== 'hard_stop';
    const revisionPendingIds = new Set<string>();
    for (const delegate of pending) {
      const summary = summaries.get(delegate.id);
      const flagged = summary?.status === 'validation_flagged' && summary.currentTask === 'final_readiness';
      const hasFindings = this.store.preparation.unresolvedFindings(run.id, delegate.id).length > 0;
      if ((flagged || hasFindings) && contextAllowsRevision(delegate.id)) revisionPendingIds.add(delegate.id);
    }
    // §prep-revision: a fresh revision allowance is granted through the
    // tool-loop START counters, never by mutating state before planning —
    // the planner derives each delegate's reason from the committed state,
    // so the round must use the same reason to find its planned activity.
    // The reducer writes back 0 + modelContinuations, so the counters
    // naturally reflect only the revision pass; the durable source-read and
    // generated-token budgets still apply, and the context gate still
    // bounds the rounds.
    const preparationRound=this.store.preparation.beginRound(run.id,pending.map((delegate)=>delegate.id));
    type PreparationSettlement = { delegate: DelegateView; result?: ToolLoopResult; reason: 'preparation_research'|'preparation_finalize'; continuation: number; finalization: number; sourceReads: number; failure?: Error & { code?: string; http?: { status?: number } }; failureKind?: string; failureCount?: number; park?: boolean; skipped?: boolean };
    const {answers,cancelled} = await this.executeParallel<DelegateView,PreparationSettlement>(pending,run,async(delegate)=>{
      const summary=summaries.get(delegate.id);
      const continuation=state.preparationContinuations[delegate.id]??0;
      const finalization=state.preparationFinalizations[delegate.id]??0;
      const sourceReads=state.preparationSourceReads[delegate.id]??0;
      const reason=continuation>=run.config.limits.preparationContinuations?'preparation_finalize':'preparation_research';
      const activity=this.executor.activityFor(delegate.id,reason);
      if(summary?.paused||summary?.status==='blocked_provider'){
        this.executor.skipActivity(this.attempt!,activity,'actor_unavailable');
        return {delegate,reason,continuation,finalization,sourceReads,skipped:true};
      }
      if(summary&&summary.generatedTokensUsed>=summary.generatedTokenBudget){
        this.executor.skipActivity(this.attempt!,activity,'time_expired');
        this.store.preparation.setDelegateStatus(run.id,delegate.id,'incomplete_budget_exhausted',null);
        return {delegate,reason,continuation,finalization,sourceReads,skipped:true};
      }
      // §prep-revision context gate: a returned/rejected delegate whose
      // session history reached the recall ceiling cannot work further —
      // skip the round, keep it flagged, and let the review hold open.
      const flaggedNow = summary?.status === 'validation_flagged' || this.store.preparation.unresolvedFindings(run.id, delegate.id).length > 0;
      if (flaggedNow && !contextAllowsRevision(delegate.id)) {
        this.executor.skipActivity(this.attempt!,activity,'context_exhausted');
        this.store.preparation.setDelegateStatus(run.id,delegate.id,'validation_flagged','final_readiness');
        return {delegate,reason,continuation,finalization,sourceReads,skipped:true};
      }
      // §prep-revision: the allowance-exhausted skip never applies to a
      // revision delegate — it keeps working with the feedback instead of
      // being force-closed at the allowance edge.
      if(continuation>=run.config.limits.preparationContinuations&&finalization>=2&&!revisionPendingIds.has(delegate.id)&&summary&&summary.generatedTokensUsed>=summary.generatedTokenBudget){
        this.executor.startActivity(this.attempt!,activity);
        this.executor.completeActivity(this.attempt!,activity,{type:'terminal_action',summary:'Preparation allowance exhausted.'});
        return {delegate,reason,continuation,finalization,sourceReads};
      }
      // §6: the pause signal is LOCAL to the executing worker; the DURABLE
      // execution_control row is authoritative. The worker captures
      // the control revision at opportunity start and a watcher aborts the
      // local controller only when a NEWER pause revision appears — a stale
      // pause can never cancel a later opportunity after Continue, and a
      // pause commanded in another process is observed through the same
      // durable channel. A delegate already durably paused skips before its
      // opportunity starts.
      const observedControl = this.store.delegateExecutionControl.observe(run.id, delegate.id);
      if (observedControl.desiredState === 'paused') {
        this.executor.skipActivity(this.attempt!,activity,'actor_unavailable');
        this.store.preparation.setDelegateStatus(run.id,delegate.id,'paused',null);
        return {delegate,reason,continuation,finalization,sourceReads,skipped:true};
      }
      const pauseController = new AbortController();
      const pauseWatcher = setInterval(() => {
        const current = this.store.delegateExecutionControl.observe(run.id, delegate.id);
        if (current.controlRevision > observedControl.controlRevision && current.desiredState === 'paused') pauseController.abort();
      }, 200);
      const pauseSignal = pauseController.signal;
      try{
        // §prep-revision: a revision delegate starts its opportunity with a
        // fresh allowance (start counters at zero) while the reason stays
        // planner-consistent (derived from the committed counters above).
        const revisionStart = revisionPendingIds.has(delegate.id);
        const result=await this.executor.runToolLoop(this.attempt!,run,delegate,reason,`opp_prepare_${run.stepSeq+1}_${delegate.id}`,revisionStart?0:continuation,sourceReads,revisionStart?0:finalization,false,pauseSignal);
        // §prep-revision: the settlement carries the counters the round
        // actually started from, so the reducer's accounting reflects the
        // revision pass rather than the pre-revision allowance history.
        return {delegate,result,reason,continuation:revisionStart?0:continuation,finalization:revisionStart?0:finalization,sourceReads};
      }catch(error){
        if(pauseSignal.aborted){
          this.executor.skipActivity(this.attempt!,activity,'actor_unavailable');
          this.store.preparation.setDelegateStatus(run.id,delegate.id,'paused',null);
          return {delegate,reason,continuation,finalization,sourceReads,skipped:true};
        }
        // §prep-revision: the session reached the recall ceiling mid-round
        // — settle the delegate to the review hold instead of failing the
        // run (preparation sessions are never compacted, so hard_stop is a
        // boundary, not a retry condition).
        const failure = toExecutionError(error);
        if (failure.kind === 'context_hard_stop') {
          this.executor.skipActivity(this.attempt!,activity,'context_exhausted');
          this.store.preparation.setDelegateStatus(run.id,delegate.id,'validation_flagged','final_readiness');
          return {delegate,reason,continuation,finalization,sourceReads,skipped:true};
        }
        // §remediation §4/§20: classify from the typed error + structured
        // HTTP metadata — never regex over the message. Transient provider
        // noise increments the consecutive-failure count; config rejections
        // and deterministic 4xx rejections park immediately; non-provider
        // failures (validation bugs, fencing, invariants) propagate so the
        // run fails loudly instead of becoming transport noise.
        const disposition = preparationFailureDisposition(failure);
        if (disposition.nonProvider) throw error;
        const incidentKind = disposition.incidentKind ?? 'provider_transport';
        this.store.preparation.recordProviderIncident({
          runId: run.id, delegateId: delegate.id, invocationId: null, failureKind: incidentKind, retryCount: run.config.provider.maxAttempts ?? 3, retryable: !disposition.config && !disposition.deterministicRejection, message: failure.message,
          details: { normalizedKind: failure.kind, originalCode: failure.code ?? null, httpStatus: failure.http?.status ?? null, fallbackUsed: false, responseSnippet: failure.http?.responseSnippet ?? null },
        });
        // §recovery (§20): park the delegate only after 3 consecutive failures
        // (or an auth/config rejection or deterministic 4xx) — a single
        // transient failure must never kill a delegate for the rest of
        // preparation. The threshold lives in the typed policy, not inline.
        this.store.preparation.recordDelegateFailure(run.id,delegate.id);
        const failureCount=this.store.preparation.overview(run.id).delegates.find((item)=>item.delegateId===delegate.id)?.failureCount??1;
        const park=preparationParkDecision(disposition,failureCount);
        this.store.preparation.setDelegateStatus(run.id,delegate.id,park?'blocked_provider':'validation_flagged',null);
        return {delegate,reason,continuation,finalization,sourceReads,failure,failureKind:incidentKind,failureCount,park};
      }finally{
        clearInterval(pauseWatcher);
      }
    });
    if(cancelled)return this.cancelledResult(run);
    const settledSummaries=new Map(this.store.preparation.overview(run.id).delegates.map((item)=>[item.delegateId,item]));
    const unverifiedAnswer=(answer:PreparationSettlement)=>!answer.failure&&!answer.skipped&&answer.result!==undefined&&answer.result.toolCalls[0]?.name==='end_preparation'&&answer.result.rawResponse.safeOutcome===true;
    this.store.preparation.completeRound(preparationRound.id,answers.map((answer)=>({delegateId:answer.delegate.id,task:settledSummaries.get(answer.delegate.id)?.currentTask??'research_foundation',status:answer.failure?'retry_scheduled':answer.skipped?(settledSummaries.get(answer.delegate.id)?.status==='incomplete_budget_exhausted'?'budget_exhausted':'completed'):unverifiedAnswer(answer)?'unverified':'completed',generatedTokens:answer.result?.usage.outputTokens??0,...(answer.failure?{failureKind:answer.failureKind??'provider_transport'}:{}) ,summary:answer.failure?answer.failure.message:answer.skipped?'Delegate was skipped at a safe boundary.':unverifiedAnswer(answer)?'Preparation round ended without completion verification.':'Preparation opportunity settled.'})));
    const events:ReturnType<typeof event>[]=[];
    const effects:CommitEffects={memoryWrites:[]};
    for(const answer of answers){
      if(answer.skipped||answer.failure)continue;
      // §prep-revision: a rejection recorded DURING this round (findings
      // are committed as they happen) must also keep the delegate working —
      // the pre-round revision set alone would let a first-time rejection at
      // the finalize edge force-close it.
      const revisionPending = revisionPendingIds.has(answer.delegate.id) || this.store.preparation.unresolvedFindings(run.id, answer.delegate.id).length > 0;
      const decision=reducePreparation({run,state,delegate:answer.delegate,reason:answer.reason,continuation:answer.continuation,finalization:answer.finalization,sourceReads:answer.sourceReads,revisionPending,...(answer.result?{result:answer.result}:{})});
      events.push(...decision.events);
      effects.memoryWrites!.push(...(decision.effects?.memoryWrites??[]));
      if(state.prepared.includes(answer.delegate.id)){
        this.store.preparation.clearDelegateFailures(run.id,answer.delegate.id);
        // §prep-verify: a prepared delegate is 'ready' ONLY when it closed
        // through its own verified end_preparation call. A no-result forced
        // close (allowance skip) or a budget-exhausted genuine attempt is
        // honestly 'incomplete_budget_exhausted' — never 'ready'.
        this.store.preparation.setDelegateStatus(run.id,answer.delegate.id,!answer.result||answer.result.budgetExhausted?'incomplete_budget_exhausted':'ready',null);
      }
    }
    // §circuit: round-local — a clean round re-arms, and only THIS round's
    // failures can (re)open the circuit. Stale incidents must never pause a
    // resumed run again.
    const roundFailures=answers.filter((answer)=>answer.failure!==undefined);
    if (roundFailures.length === 0) this.store.preparation.setProviderState(run.id, 'closed', null);
    // §stream-feedback: every failure emits a per-delegate tool_error so the
    // operator sees the specific message in the stream even when the circuit
    // stays closed (transient noise retries). Parked delegates additionally
    for (const answer of roundFailures) {
      const fc = answer.failureCount ?? this.store.preparation.overview(run.id).delegates.find((d)=>d.delegateId===answer.delegate.id)?.failureCount ?? 1;
      const fk = answer.failureKind ?? 'provider_transport';
      const typedFailure = answer.failure as unknown as { code?: string };
      const code = typeof typedFailure?.code === 'string' ? typedFailure.code : fk;
      const msg = answer.failure?.message ?? 'Provider failure';
      const currentTask = this.store.preparation.overview(run.id).delegates.find((d)=>d.delegateId===answer.delegate.id)?.currentTask ?? 'preparation';
      const delegateLabel = `Delegate ${answer.delegate.country} — ${String(currentTask)} (${answer.delegate.id})`;
      const toolErrorMessage = `${delegateLabel}: ${fk} attempt ${fc}/3 — ${msg} — will retry automatically${fc < 3 ? `; blocks on 3rd consecutive (nudge / extend_budget / accept_incomplete to resolve)` : ''}`;
      events.push(event('delegate_private','preparation.tool_error', toolErrorMessage, answer.delegate.id, {failureKind: fk, failureCode: code, failureMessage: msg, failureCount: fc, currentTask: String(currentTask)}));
      if (answer.park) {
        const parkedMessage = `${delegateLabel} blocked after 3/3 consecutive failures at ${String(currentTask)}: ${msg} [${fk}] — operator required (nudge to guide, extend_budget, or accept_incomplete)`;
        events.push(event('delegate_private','preparation.blocked_provider', parkedMessage, answer.delegate.id, {failureKind: fk, failureCode: code, failureMessage: msg, failureCount: fc, currentTask: String(currentTask)}));
        try { this.store.preparation.appendSegment({runId: run.id, delegateId: answer.delegate.id, invocationId: null, channel: 'lifecycle', ordinal: 0, content: parkedMessage, status: 'failed', relativeStartMs: 0, relativeEndMs: 0}); } catch {}
      }
    }
    const circuitOpen=preparationCircuitDecision(roundFailures.map((answer)=>({kind:answer.failureKind??'provider_transport',delegateId:answer.delegate.id})),pending.length);
    if(circuitOpen){
      const reason=roundFailures.some((answer)=>answer.failureKind==='provider_configuration')?'Provider configuration or capability mismatch.':'Provider infrastructure failures crossed the preparation safety threshold.';
      this.store.preparation.setProviderState(run.id,'open',reason);
      events.push(event('system','preparation.provider_paused',reason));
      return this.applyCommit(run,state,{type:'preparation.provider_paused',summary:reason,phase:'preparation',status:'paused',events,effects});
    }
    // §review gate: open the operator review once every delegate is
    // settled — prepared, parked on failures, budget-exhausted, or paused.
    // A single stuck delegate must never lock the conference forever; the
    // operator can accept_incomplete or return_for_revision from the hold.
    const settledStatuses=new Set(['ready','incomplete_budget_exhausted','accepted_incomplete','validation_flagged','blocked_provider','paused','coverage_met']);
    const settledByDelegate=new Map(this.store.preparation.overview(run.id).delegates.map((item)=>[item.delegateId,{status:item.status,currentTask:item.currentTask}]));
    // §prep-revision: a returned/rejected delegate (validation_flagged on
    // final_readiness, or unresolved completion findings) with context
    // budget left is NOT settled — the run stays in preparation so it keeps
    // working on the feedback. Once its context reaches the ceiling (or it
    // completes), the review hold opens for the operator. Provider-failure
    // flags (validation_flagged without final_readiness) stay settled as
    // designed, so the operator sees the incident at the hold.
    const allSettled=delegates.every((delegate)=>{
      if(state.prepared.includes(delegate.id)) return true;
      const current=settledByDelegate.get(delegate.id);
      const currentStatus=current?.status??'not_started';
      const stillRevising=(currentStatus==='validation_flagged'&&current?.currentTask==='final_readiness')||this.store.preparation.unresolvedFindings(run.id,delegate.id).length>0;
      if(stillRevising&&contextAllowsRevision(delegate.id)) return false;
      return settledStatuses.has(currentStatus);
    });
    if(allSettled){
      events.push(event('system','preparation.review_opened','Preparation is ready for operator review.'));
      return this.applyCommit(run,state,{type:'preparation.completed',summary:'Preparation review opened',phase:'preparation_review',status:'paused',events,effects});
    }
    return this.applyCommit(run,state,{type:'preparation.round_completed',summary:'Preparation round completed',phase:'preparation',events,effects});
  }
  private preparationReview(run:RunView,state:State):CommitResult{
    const intervention=this.store.preparation.consumeGlobalIntervention(run.id);
    if(intervention?.kind==='return_for_revision'){
      const revising=new Set(this.store.preparation.overview(run.id).delegates.filter((delegate)=>delegate.status==='validation_flagged').map((delegate)=>delegate.delegateId));
      state.prepared=state.prepared.filter((delegateId)=>!revising.has(delegateId));
      // §prep-revision: the operator's return decision carries feedback —
      // deliver it durably into each returned delegate's preparation session
      // (the per-delegate intervention text, falling back to the unresolved
      // completion findings), so the revision round actually works on the
      // feedback instead of stalling with no guidance.
      const preparationFeedback: NonNullable<CommitEffects['preparationFeedback']> = [];
      const events: ReturnType<typeof event>[] = [event('system','preparation.returned_for_revision','The operator returned flagged preparation work for revision.')];
      for (const delegateId of revising) {
        const queued = this.store.preparation.consumeInterventionOfKind(run.id, delegateId, 'return_for_revision');
        const text = typeof queued?.text === 'string' && String(queued.text).trim() ? String(queued.text).trim() : null;
        const findings = this.store.preparation.unresolvedFindings(run.id, delegateId);
        const body = text ?? (findings.length ? `The operator returned this preparation for revision. Outstanding completion feedback:\n${findings.map((item)=>`- ${item}`).join('\n')}` : 'The operator returned this preparation for revision. Revise the preparation artifacts to satisfy the completion requirements before requesting completion again.');
        preparationFeedback.push({ delegateId, content: `OPERATOR_FEEDBACK\n${body}` });
        events.push(event('delegate_private','preparation.returned_for_revision','The operator returned this preparation for revision with feedback.',delegateId));
      }
      return this.applyCommit(run,state,{type:'preparation.returned_for_revision',summary:'Preparation returned for revision',phase:'preparation',events,effects:{preparationFeedback}});
    }
    if(intervention?.kind!=='continue')throw new Error('Preparation review requires an operator decision.');
    const reviewOverview=this.store.preparation.overview(run.id);
    const unresolved=reviewOverview.delegates.filter((delegate)=>delegate.status!=='ready'&&delegate.status!=='accepted_incomplete');
    if(unresolved.length)throw Object.assign(new Error('Every delegate must be ready or explicitly accepted as incomplete before the conference begins.'),{code:'preparation_review_incomplete'});
    // §prep-revision: operator-accepted incomplete delegates are closed in
    // the engine state exactly like a forced close — preparation is settled
    // for them, so the round machinery never re-opens their opportunity.
    for(const delegate of reviewOverview.delegates){
      if(delegate.status==='accepted_incomplete'&&!state.prepared.includes(delegate.delegateId))state.prepared.push(delegate.delegateId);
    }
    return this.applyCommit(run,state,{type:'preparation.completed',summary:'Preparation approved by operator',phase:'conference_reset',events:[event('system','preparation.review_approved','The operator approved preparation and released the committee schedule.')]});
  }
  private reset(run:RunView,state:State): CommitResult { return this.applyCommit(run,state,reduceReset(state,this.store.delegates(run.id))); }
  private async notePassing(run:RunView,state:State): Promise<CommitResult> {
    const delegates=this.store.delegates(run.id);
    const messaging=run.config.messaging;
    const participants=messaging?.mode==='all_at_interval'?delegates:delegates.length?[delegates[(state.notePassingCursor??0)%delegates.length]!]:[];
    const {answers,cancelled,deferred}=await this.executeParallel(participants,run,(delegate)=>this.executor.delegateToolLoop(this.attempt!,run,delegate,'note_passing',`opp_note_${run.stepSeq+1}_${delegate.id}`));
    if(cancelled)return this.cancelledResult(run);
    if(deferred)return this.deferredResult(run);
    const effects:CommitEffects={delegateMessages:[],sessionNotes:[]};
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
      const messageId=noteId({runId:run.id,stepSeq:run.stepSeq+1,senderId:sender.id,recipientId,callId:call.id});
      const activity=this.plan?.activities.find((item)=>item.actorId===sender.id&&item.activityType==='pass_diplomatic_note');
      effects.delegateMessages!.push({id:messageId,senderDelegateId:sender.id,recipientDelegateId:recipientId,subject,text,textHash:sha256Canonical({text}),authorControllerType:'agent',authorPrincipalId:null,authorInvocationId:this.store.toolCallInvocationId(run.id,call.id)??null,authorActivityId:activity?.id??null,authorCommandId:null});
      // §note-exchange: record the exchange in BOTH delegates' conversation
      // history (their active conference sessions) — the sender's session only
      // carried the generic terminal validation result, and the recipient's
      // session never contained the note at all; the note lived exclusively in
      // delegate_messages + transient PRIVATE_NOTE_INBOX prompt blocks.
      effects.sessionNotes!.push(
        { delegateId: sender.id, messageId, content: `NOTE_SENT_TO ${recipient.country} [${messageId}]${subject?` — ${subject}`:''}\n\n${text}` },
        { delegateId: recipient.id, messageId, content: `NOTE_RECEIVED_FROM ${sender.country} [${messageId}]${subject?` — ${subject}`:''}\n\n${text}` },
      );
      events.push(event('delegate_private','delegate.note_sent',`${sender.country} sends a private note to ${recipient.country}.`,sender.id,{messageId,recipientDelegateId:recipientId,subject}));
    }
    state.notePassingTurnsSincePhase=0;
    if(messaging?.mode==='round_robin'&&delegates.length>0)state.notePassingCursor=((state.notePassingCursor??0)+1)%delegates.length;
    const returnPhase=state.notePassingReturnPhase??'motion_window';
    state.notePassingReturnPhase=null;
    return this.applyCommit(run,state,{type:'note_passing.completed',summary:'Private note exchange completed',phase:returnPhase,events:[...events,event('system','note_passing.completed','The private note interval closed.')],effects});
  }
  /** §backroom-diplomacy (§C3 convergence): the round handler — one
   * participant group per round, ONE deterministic deliberation_room per
   * group (created once, persisted all run; kind bloc, invite_only — a
   * private backroom). Memberships + presence are written pre-loop so the
   * ROOM transcript/lobby surface (C2) sees the room in round 1; messages
   * ride CommitEffects.roomMessages bound to the committing step. The
   * diplomatic_channels path is retired from the round. */
  private async backroomDiplomacy(run:RunView,state:State): Promise<CommitResult> {
    const delegates=this.store.delegates(run.id);
    const participants=backroomParticipants(run,delegates,state);
    if(participants.length===0){
      state.diplomacyTurnsSincePhase=0;
      const returnPhase=state.diplomacyReturnPhase??'motion_window';
      state.diplomacyReturnPhase=null;
      return this.applyCommit(run,state,{type:'backroom_diplomacy.empty',summary:'Backroom diplomacy skipped (no participants)',phase:returnPhase,events:[event('system','backroom_diplomacy.empty','No delegations are scheduled for this round.')]});
    }
    // Deterministic room identity: one room per group for the whole run —
    // re-deriving the same members yields the same id, so re-entry reuses
    // the room instead of duplicating it. Inserted BEFORE the tool loop
    // (room metadata + memberships + presence need no step-transaction
    // atomicity; only messages ride CommitEffects for the step FK).
    const members=participants.map((delegate)=>delegate.id).sort();
    const roomId=backroomRoomId({runId:run.id,members});
    const existingRoom=this.store.roomRow(run.id,roomId);
    const effects:CommitEffects={delegateMessages:[],sessionNotes:[],roomMessages:[]};
    const events:ReturnType<typeof event>[]=[];
    if(!existingRoom){
      // Pre-loop metadata is written against the LAST COMMITTED step (the
      // lineage-scoped room reads JOIN resolution_steps on these seqs — a
      // future seq would make the room invisible to the round's own
      // prompts). Messages still bind to the committing step via
      // CommitEffects.
      const stepSeq=run.stepSeq;
      this.store.db.prepare("INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)")
        .run(roomId,run.id,'bloc',`Backroom ${participants.map((item)=>item.country).join(', ')}`.slice(0,120),'Private backroom coordination','invite_only','ephemeral','active',participants[0]!.id,participants[0]!.id,null,null,delegates.length,24,stepSeq,new Date().toISOString());
      const joinedAt=this.store.roomLatestSeq(run.id,roomId);
      for(const m of members){
        this.store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'member','active',NULL,?,NULL,?) ON CONFLICT(room_id,delegate_id) DO NOTHING")
          .run(`rmem_${roomId}_${m}`,roomId,m,stepSeq,new Date().toISOString());
        this.store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
          .run(run.id,m,roomId,joinedAt,stepSeq);
      }
      events.push(event('system','backroom_diplomacy.room_opened',`A private backroom opened for ${participants.map((item)=>item.country).join(', ')}.`,null,{roomId}));
    }
    const {answers,cancelled,deferred}=await this.executeParallel(participants,run,(delegate)=>this.executor.delegateToolLoop(this.attempt!,run,delegate,'backroom_diplomacy',`opp_diplo_${run.stepSeq+1}_${delegate.id}`));
    if(cancelled)return this.cancelledResult(run);
    if(deferred)return this.deferredResult(run);
    // Serialized append: same-step senders take the next room_seq in
    // participant order (the commit CAS re-validates inside the
    // transaction).
    let pendingSeq=this.store.roomLatestSeq(run.id,roomId);
    for(const [index,answer] of answers.entries()){
      const sender=participants[index]!;
      const call=answer.toolCalls.find((item)=>item.name==='submit_room_turn');
      if(!call)continue;
      if(String(call.arguments.room_id??'')!==roomId)continue;
      const message=call.arguments.message as {text?:unknown}|undefined;
      const text=String(message?.text??'').trim();
      if(!text)continue;
      pendingSeq+=1;
      const messageId=roomMessageIdFor(roomId,pendingSeq);
      effects.roomMessages!.push({id:messageId,runId:run.id,roomId,roomSeq:pendingSeq,senderDelegateId:sender.id,basedOnRoomSeq:pendingSeq-1,replyToMessageId:null,addressedDelegateIds:[],referencedDocumentIds:[],referencedClauseIds:[],responseRequested:false,text,textHash:sha256Canonical(text),controllerType:'agent',invocationId:this.store.toolCallInvocationId(run.id,call.id)??null,userCommandId:null});
      events.push(event('delegate_private','delegate.backroom_message_sent',`${sender.country} posts in a private backroom.`,sender.id,{messageId,roomId,roomSeq:pendingSeq}));
    }
    state.diplomacyTurnsSincePhase=0;
    const groups=backroomGroups(run.config.seed,delegates,run.config.diplomacy?.delegatesPerRound??delegates.length);
    state.diplomacyCursor=((state.diplomacyCursor??0)+1)%groups.length;
    const returnPhase=state.diplomacyReturnPhase??'motion_window';
    state.diplomacyReturnPhase=null;
    return this.applyCommit(run,state,{type:'backroom_diplomacy.completed',summary:'Backroom diplomacy round completed',phase:returnPhase,events:[...events,event('system','backroom_diplomacy.completed','The backroom diplomacy round closed.')],effects});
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
  /** §remediation §4: a conference-phase provider failure settles ONLY when
   * the typed settlement policy marks it recoverable (provider availability
   * class, or the classified transient-gateway 400). On fallback: record the
   * incident with its TRUE normalized kind + structured details, and settle
   * the opportunity with a fallback answer (abstain for ballots, no-action
   * otherwise) so the round commits and the delegate retries next
   * opportunity. Cancellations, validation bugs, fencing, context hard
   * stops, and unknown failures propagate — a broken conference must fail
   * loudly, never silently abstain. */
  private settleConferenceAnswer(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, required?: string[]): Promise<ToolLoopResult | DeferredAnswer> {
    const attempt = this.attempt!;
    return this.executor.delegateAnswer(attempt, run, delegate, reason, opportunityId, required).catch((error: unknown) => {
      const failure = toExecutionError(error);
      const decision = settlementPolicy(failure, { phase: 'conference', reason });
      if (decision.action === 'propagate') throw error;
      this.store.preparation.recordProviderIncident({
        runId: run.id, delegateId: delegate.id, invocationId: null, failureKind: decision.incidentKind, retryCount: run.config.provider.maxAttempts ?? 3, retryable: decision.retryable, message: failure.message,
        details: { normalizedKind: failure.kind, originalCode: failure.code ?? null, httpStatus: failure.http?.status ?? null, fallbackUsed: true, responseSnippet: failure.http?.responseSnippet ?? null },
      });
      const fallbackCall: ProviderToolCall = reason === 'procedural_vote'
        ? { id: `fallback_${reason}_${opportunityId}`, name: 'cast_vote', arguments: { opportunity_id: opportunityId, ballot_id: 'ballot_current', choice: 'abstain' } }
        : this.executor.safeResolution(reason, opportunityId).toolCalls[0] ?? { id: `fallback_${reason}_${opportunityId}`, name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } };
      return {
        content: '', toolCalls: [fallbackCall], rawRequest: {}, rawResponse: { fallback: true },
        usage: { inputTokens: 0, outputTokens: 0 }, modelContinuations: 1, sourceReads: 0, memoryWrites: [],
      };
    });
  }

  private async motionWindow(run:RunView,state:State): Promise<CommitResult> {
    const delegates=this.store.delegates(run.id);
    const { answers, cancelled, deferred } = await this.executeParallel(delegates, run, (delegate) => this.settleConferenceAnswer(run, delegate, 'motion_intent', `opp_motion_${run.stepSeq+1}_${delegate.id}`, delegates.map((item) => item.id)), ['motion_intent']);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    const decision = reduceMotionWindow(run,state,delegates,answers,this.motionValidationContext(run,state));
    const consumptions = this.executor.pendingSubmissionConsumptions(this.attempt!);
    decision.effects = { ...(decision.effects ?? {}), participationWindowSettlements: this.executor.windowSettlementsForKinds(this.attempt!, run, ['motion_intent'], 'settled'), ...(consumptions.length > 0 ? { submissionConsumptions: consumptions } : {}) };
    return this.applyCommit(run,state,decision);
  }
  private async rollCallPhase(run: RunView, state: State): Promise<CommitResult> {
    const delegates = this.store.delegates(run.id);
    const { answers, cancelled, deferred } = await this.executeParallel(delegates, run, (delegate) => this.settleConferenceAnswer(run, delegate, 'roll_call', `opp_roll_call_${run.stepSeq + 1}_${delegate.id}`, delegates.map((item) => item.id)), []);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    // Persist votes for delegates whose answers never executed a live submit
    // (safe/fallback answers, tool-less replies) — otherwise canClose never
    // flips and the run re-parks here on every advance.
    this.rollCall.settleFromAnswers(run.id, delegates, answers, mintStepId(run.id, run.stepSeq + 1));
    const decision = { type: 'roll_call.progress', summary: 'Roll call progress', phase: 'roll_call' as ProceduralPhase, events: [event('system', 'roll_call.progress', 'Roll call responses recorded.', null, {})] } as unknown as Parameters<typeof this.applyCommit>[2];
    const consumptions = this.executor.pendingSubmissionConsumptions(this.attempt!);
    (decision as unknown as Record<string, unknown>).effects = { ...( (decision as unknown as Record<string, unknown>).effects as Record<string, unknown> ?? {}), ...(consumptions.length > 0 ? { submissionConsumptions: consumptions } : {}) };
    return this.applyCommit(run, state, decision);
  }
  private async gslPhase(run: RunView, state: State): Promise<CommitResult> {
    const delegates = this.store.delegates(run.id);
    // §gsl-transition: the step's plan decides the settle reason — approved
    // speakers deliver their speeches (deliver_gsl_speech), everyone else
    // answers a request round. Opportunity ids match the planner's ids.
    const speechRound = this.plan?.activities.some((activity) => activity.activityType === 'deliver_gsl_speech') ?? false;
    const reason = speechRound ? 'gsl_speech' : 'gsl_request';
    const opp = speechRound ? `opp_gsl_speech_${run.stepSeq + 1}` : `opp_gsl_request_${run.stepSeq + 1}`;
    // A speech round settles only the planned speakers; a request round settles everyone.
    const settling = speechRound ? delegates.filter((delegate) => this.plan?.activities.some((activity) => activity.activityType === 'deliver_gsl_speech' && activity.actorId === delegate.id)) : delegates;
    const { answers, cancelled, deferred } = await this.executeParallel(settling, run, (delegate) => this.settleConferenceAnswer(run, delegate, reason, `${opp}_${delegate.id}`, settling.map((item) => item.id)), []);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    // §gsl-speech-public: a delivered GSL speech is a public floor record
    // like any motion speech — commit speech.delivered for every speaker
    // whose terminal tool was give_gsl_speech so the proceedings stream
    // renders it (the queue update alone was invisible to the stream).
    const speechEvents = speechRound
      ? answers.flatMap((answer, index) => {
          const call = answer.toolCalls[0];
          if (call?.name !== 'give_gsl_speech') return [];
          const text = String(call.arguments.text ?? '').trim();
          if (!text) return [];
          return [event('public', 'speech.delivered', text, settling[index]?.id ?? null, { channel: 'gsl' })];
        })
      : [];
    const decision = { type: speechRound ? 'gsl.speeches_delivered' : 'gsl.progress', summary: speechRound ? 'GSL speeches delivered' : 'GSL progress', phase: 'gsl' as ProceduralPhase, events: [...speechEvents, event('system', speechRound ? 'gsl.speeches_delivered' : 'gsl.progress', 'GSL activity recorded.', null, {})] } as unknown as Parameters<typeof this.applyCommit>[2];
    const consumptions = this.executor.pendingSubmissionConsumptions(this.attempt!);
    (decision as unknown as Record<string, unknown>).effects = { ...( (decision as unknown as Record<string, unknown>).effects as Record<string, unknown> ?? {}), ...(consumptions.length > 0 ? { submissionConsumptions: consumptions } : {}) };
    return this.applyCommit(run, state, decision);
  }
  private motionValidation(run:RunView,state:State): CommitResult {
    const scenario = this.store.scenario(run.id);
    // §9: the session identity comes from the durable sequence — reserved
    // BEFORE the pure reducer opens the session (gaps from unused
    // reservations are harmless; ids never collide).
    const sessionOrdinal = this.store.identities.reserve(run.id, 'committee_session');
    return this.applyCommit(run,state,reduceMotionValidation(run,state,this.store.listValidForWindow(run.id,state.motionIds),scenario.procedure.fallbackCaucus,scenario.procedure.precedence,sessionOrdinal));
  }
  private async motionBallot(run: RunView, state: State): Promise<CommitResult> {
    const scenario = this.store.scenario(run.id);
    const delegates = this.store.delegates(run.id).filter((delegate) => delegationHasRight(scenario, delegate, 'procedural_vote'));
    const { answers, cancelled, deferred } = await this.executeParallel(delegates, run, (delegate) => this.settleConferenceAnswer(run, delegate, 'procedural_vote', `opp_vote_${run.stepSeq+1}_${delegate.id}`, delegates.map((item) => item.id)), ['procedural_vote']);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    const choices = answers.map((answer) => String(answer.toolCalls[0]?.arguments.choice ?? 'no'));
    // §9: durable session identity — see motionValidation above.
    const sessionOrdinal = this.store.identities.reserve(run.id, 'committee_session');
    // §gsl-return: approved-but-unspoken GSL speakers let a failed ballot
    // return the floor to the speakers list instead of the fallback caucus.
    const branch = this.store.timelines.activeBranch(run.id);
    const curInstance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id)?.id ?? null : null;
    const queue = curInstance !== null ? this.store.gsl.getQueue(run.id, curInstance) : null;
    const gslEntries = queue ? this.store.gsl.listEntries(String(queue.id)) as Array<{ status: string; delegate_id: string; position: number | null }> : [];
    const approvedUnspoken = gslEntries.filter((entry) => entry.status === 'approved').sort((a, b) => (a.position ?? 99) - (b.position ?? 99)).map((entry) => entry.delegate_id);
    const decision = reduceBallot(run,state,delegates,choices,(id)=>this.store.get(run.id,id),this.store.scenario(run.id).procedure.fallbackCaucus,sessionOrdinal,(motion)=>this.resolvePresentationDocument(motion),approvedUnspoken,thresholdYes(this.store.scenario(run.id).procedure.majorities?.proceduralMotion ?? { mode: 'simple_majority' },{present:delegates.length,roster:delegates.length}));
    // §gsl-return: entering the resumed GSL; the hook skips the threshold
    // commit while this flag is set, speech rounds drain the approved queue,
    // and the motion window reopens (floor stays open) once drained.
    if (decision.phase === 'gsl') state.gslResumedFromMotions = true;
    const consumptions = this.executor.pendingSubmissionConsumptions(this.attempt!);
    decision.effects = { ...(decision.effects ?? {}), participationWindowSettlements: this.executor.windowSettlementsForKinds(this.attempt!, run, ['procedural_vote'], 'settled'), ...(consumptions.length > 0 ? { submissionConsumptions: consumptions } : {}) };
    return this.applyCommit(run,state,decision);
  }
  private async substantiveVoting(run: RunView, state: State): Promise<CommitResult> {
    const slate = state.votingSlate ?? [];
    const cursor = state.votingCursor ?? 0;
    const documentId = slate[cursor];
    if (!documentId) throw new Error('No draft resolution remains on the substantive voting slate.');
    const scenario = this.store.scenario(run.id);
    const delegates = this.store.delegates(run.id).filter((delegate) => delegationHasRight(scenario, delegate, 'substantive_vote'));
    const ballotId = `${run.id}_substantive_${String(run.stepSeq + 1).padStart(6, '0')}`;
    const { answers, cancelled, deferred } = await this.executeParallel(delegates, run, (delegate) => this.settleConferenceAnswer(run, delegate, 'procedural_vote', `opp_substantive_${run.stepSeq + 1}_${delegate.id}`, delegates.map((item) => item.id)), ['procedural_vote']);
    if (cancelled) return this.cancelledResult(run);
    if (deferred) return this.deferredResult(run);
    const votes: Array<{ delegateId: string; choice: 'yes'|'no'|'abstain' }> = answers.map((answer, index) => { const raw = String(answer.toolCalls[0]?.arguments.choice ?? 'abstain'); return { delegateId: delegates[index]!.id, choice: (raw === 'yes' || raw === 'no' ? raw : 'abstain') }; });
    const yesCount = votes.filter((item) => item.choice === 'yes').length;
    const noCount = votes.filter((item) => item.choice === 'no').length;
    const abstainCount = votes.filter((item) => item.choice === 'abstain').length;
    const vetoedBy = votes.filter((vote) => vote.choice === 'no' && delegationHasRight(scenario, delegates.find((delegate) => delegate.id === vote.delegateId)!, 'veto')).map((vote) => vote.delegateId);
    // §RoP-config: the adoption rule is scenario configuration
    // (procedure.majorities.substantiveVote, default majority of votes cast
    // with no veto). The veto itself stays data-driven via delegation rights.
    const voteRule = scenario.procedure.majorities?.substantiveVote ?? { mode: 'majority_of_votes_cast' as const, requireNoVeto: true };
    const adoptionBase = voteRule.mode === 'majority_of_votes_cast' ? votes.length - abstainCount : votes.length;
    const passed = yesCount >= thresholdYes({ mode: voteRule.mode === 'majority_of_votes_cast' ? 'simple_majority' : voteRule.mode }, { present: adoptionBase, roster: votes.length }) && (!voteRule.requireNoVeto || vetoedBy.length === 0);
    state.votingCursor = cursor + 1;
    const finished = state.votingCursor >= slate.length;
    const votingSessionInstanceId = state.votingSessionInstanceId ?? null;
    if (finished) { state.holdReason = 'session_complete'; state.votingSlate = []; state.votingCursor = 0; state.votingSessionInstanceId = null; }
    return this.applyCommit(run, state, { type: 'substantive_vote.completed', summary: `Substantive vote ${passed ? 'adopted' : 'defeated'} ${documentId}`, phase: finished ? 'session_hold' : 'substantive_voting', ...(finished ? { status: 'paused' as const } : {}), events: [event('public', 'substantive_vote.completed', `Draft resolution ${documentId} was ${passed ? 'adopted' : vetoedBy.length ? 'defeated by veto' : 'defeated'} by ${yesCount} votes to ${noCount}, with ${abstainCount} abstentions.`, null, { ballotId, documentId, yesCount, noCount, abstainCount, passed, vetoedBy })], effects: { substantiveBallots: [{ id: ballotId, branchId: run.activeBranchId!, scheduledSessionInstanceId: votingSessionInstanceId, documentId, yesCount, noCount, abstainCount, passed, votes }] } });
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
    decision = this.scheduledSessions.decorate(run, state, decision);
    // §8: the attempt's staged state contributes its document effects (and
    // trace events) to the commit; the staged view is the ONLY channel —
    // no call site reaches into raw CommitEffects arrays anymore.
    if (this.attempt && (this.attempt.staged.hasEffects() || this.attempt.stagedEvents.length > 0)) {
      const base=decision.effects??{};const staged=this.attempt.staged;
      decision = { ...decision, events: [...decision.events, ...this.attempt.stagedEvents], effects: {
        ...base,
        documentCreates:[...(base.documentCreates??[]),...staged.documentCreates],
        documentOperationResults:[...(base.documentOperationResults??[]),...staged.documentOperationResults],
        documentRevisionCreates:[...(base.documentRevisionCreates??[]),...staged.documentRevisionCreates],
        documentConflictChanges:[...(base.documentConflictChanges??[]),...staged.documentConflictChanges],
        documentLockChanges:[...(base.documentLockChanges??[]),...staged.documentLockChanges],
        documentStatusChanges:[...(base.documentStatusChanges??[]),...staged.documentStatusChanges],
        documentRoleChanges: [...(base.documentRoleChanges ?? []), ...staged.documentRoleChanges].sort((a,b) => `${a.delegateId}:${a.documentId}:${a.role}:${a.action}`.localeCompare(`${b.delegateId}:${b.documentId}:${b.role}:${b.action}`)),
      } };
    }
    if(run.phase!=='preparation'&&run.phase!=='conference_reset'&&run.phase!=='note_passing'&&run.phase!=='backroom_diplomacy'&&run.phase!=='session_hold'&&run.phase!=='substantive_voting'&&decision.phase!=='run_complete'){
      const delegateTurns=(this.plan?.activities??[]).filter((activity)=>activity.actorId!==null&&activity.activityType!=='compact_delegate_session').length;
      if(delegateTurns>0){
        state.notePassingTurnsSincePhase=(state.notePassingTurnsSincePhase??0)+delegateTurns;
        state.diplomacyTurnsSincePhase=(state.diplomacyTurnsSincePhase??0)+delegateTurns;
        // §backroom-diplomacy: ONE interval winner per step — diplomacy
        // checked first, note passing on a later step; the losing trigger
        // keeps accruing. backroom_diplomacy in the exclusion list above
        // keeps the phase's own commit from re-triggering either interval.
        const diplomacy=run.config.diplomacy;
        const messaging=run.config.messaging;
        if(diplomacy?.enabled===true&&state.diplomacyTurnsSincePhase>=diplomacy.intervalTurns){
          state.diplomacyReturnPhase = decision.phase as Exclude<ProceduralPhase, 'preparation' | 'conference_reset' | 'backroom_diplomacy'>;
          decision={...decision,phase:'backroom_diplomacy',events:[...decision.events,event('system','backroom_diplomacy.opened','The Chair convenes a backroom diplomacy round.',null,{intervalTurns:diplomacy.intervalTurns,delegatesPerRound:diplomacy.delegatesPerRound})]};
        }else if(messaging?.enabled===true&&state.notePassingTurnsSincePhase>=messaging.intervalTurns){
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

export function initialState(): State { return { prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {}, motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: null, sessionCount: 0, scheduledSession: null, scheduleCursor: 0, holdReason: null, evaluatedMilestoneIds: [], conferenceSessionGeneration: 0, notePassingTurnsSincePhase: 0, notePassingCursor: 0, notePassingReturnPhase: null, diplomacyTurnsSincePhase: 0, diplomacyCursor: 0, diplomacyReturnPhase: null, gslEmptyRounds: 0, gslResumedFromMotions: false }; }
