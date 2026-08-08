/**
 * Activity executor (revision directive §5.1, §13).
 *
 * Phase 3 scope: wraps engine execution in first-class activity entities —
 * attempt lifecycle, activity lifecycle, trace nodes, and deterministic
 * preallocation. Provider/tool orchestration migrates into this module in
 * phase 7; for now the engine calls it around its existing loops.
 */
import { InternalInvariantError } from './errors.js';
import { createHash } from 'node:crypto';
import { HarnessDatabase, SqliteActivityRepository } from '../../persistence/src/index.js';
import { DeterministicIdGenerator, SqliteDocumentRepository } from '../../persistence/src/index.js';
import { roomContextPromptFor, roomContextPromptForSnapshot } from './deliberation-room-context.js';
import { buildDelegateProceduralView } from './delegate-procedural-view.js';
import { parseRoomOpportunityId } from '../../domain/src/deliberation-room.js';
import { ToolSchemas } from '../../contracts/src/index.js';
import { MOTION_TYPE_VALUES, ROOM_TURN_TERMINAL_VALUES } from '../../contracts/src/enums.js';
import type { DelegateView, InvocationReason, ParticipationWindowContext, RunView, ToolCallInput, ToolName, ToolResult } from '../../contracts/src/index.js';
import type { ActivityOutcomeType, TraceNodeStatus, TraceNodeType } from '../../domain/src/activity.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';
import { contextLevel } from '../../domain/src/context.js';
import { codePointLength, normalizeText } from '../../domain/src/text.js';
import { toolError, toolsFor, validateToolBatch } from '../../domain/src/tools.js';
import { buildAssignmentPrompt, buildInvocationPrompt, buildProtocolPrompt, PROMPT_TEMPLATE_VERSION } from '../../prompts/src/index.js';
import type { ProviderAdapter, ProviderCallResult, ProviderMessage } from '../../providers/src/index.js';
import { DelegateToolExecutor } from './tool-executor.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import { assertActive, toExecutionError, STOP_NOW_REASON, settleActivities, type ActivitySettlement, type AttemptExecutionContext } from './execution.js';
import type { DelegateControlService } from './delegate-control-service.js';
import type { ParticipationWindowKind } from '../../contracts/src/index.js';
import type { ActivityOutcome, CommitEffects } from '../../domain/src/resolution-outcome.js';
import { OpportunityDeadlineExceededError, remainingMs } from '../../domain/src/cancellation.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';


// ---- Provider/tool orchestration migrated from SimulationEngine (phase 7, §13.1) ----
type PendingMemoryWrite = {kind:'research'|'notebook';delegateId:string;content:string;codePoints:number};
export type ToolLoopResult = ProviderCallResult & { modelContinuations:number;sourceReads:number;memoryWrites:PendingMemoryWrite[];budgetExhausted?:boolean };
type ActivityLinks = { attemptId: string; activityId: string; invocationId?: string };
const assistantMessage=(result:ProviderCallResult):ProviderMessage=>({role:'assistant',content:result.content,...(result.toolCalls.length?{toolCalls:result.toolCalls.map((call)=>({id:call.id,name:call.name,arguments:call.arguments}))}:{})});
const toolMessage=(toolCallId:string,content:string):ProviderMessage=>({role:'tool',content,toolCallId});
const storeToolMessage=(store:HarnessDatabase,runId:string,delegateId:string,phase:'preparation'|'conference',providerCallId:string,content:string,links?:ActivityLinks):void=>{const sessionInfo=store.activeSessionInfo(runId,delegateId,phase);const invocation=links?.invocationId;if(!invocation)throw new Error('Tool message provenance requires an invocation id.');store.saveProviderMessage(`pmsg_tool_${invocation}_${providerCallId}`,runId,sessionInfo?.id??null,invocation,1,'tool',content,JSON.stringify(toolMessage(providerCallId,content)),null,null,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());};
const conferenceReadTools=new Set(['read_research_bank','read_conference_notes','read_transcript','inspect_current_state']);

/** §Phase-1: activity type → invocation reason (inverse of the planner's
 * delegateActivityType) for the common session execution path. */
/** §Phase-7: which participation-window kind a worker loop opens (if any).
 * Listener/preparation/point loops are not durable human opportunities. */
const windowKindForReason = (reason: InvocationReason): ParticipationWindowKind | null => {
  switch (reason) {
    case 'motion_intent': return 'motion_intent';
    case 'procedural_vote': return 'procedural_vote';
    case 'floor_intent': return 'floor_request';
    case 'cotw_floor_intent': return 'floor_request';
    case 'recognized_speech': return 'recognized_speech';
    case 'cotw_speech': return 'recognized_speech';
    case 'substream_room_turn': return 'substream_room_turn';
    case 'draft_resolution_question': return 'presentation_question';
    case 'draft_resolution_answer': return 'presentation_answer';
    default: return null;
  }
};

/** §remediation 7: a step that cannot commit yet — a human-controlled
 * delegate has no validated submission. The attempt is abandoned, the
 * window stays open, and the run pauses until a submission lands. */
export type DeferredAnswer = { deferred: true; blockingReason: 'awaiting_delegate_input' };
export const isDeferredAnswer = (value: unknown): value is DeferredAnswer =>
  typeof value === 'object' && value !== null && (value as { deferred?: unknown }).deferred === true;

/** §remediation 8.5: the terminal tool a human submission maps to per
 * action kind — the SAME normalized contract the agent tool loop produces,
 * so reducers never see transport-specific request bodies. */
const TERMINAL_TOOL_FOR_REASON: Record<string, ToolName> = {
  motion_intent: 'raise_motion',
  procedural_vote: 'cast_vote',
  floor_intent: 'request_floor',
  recognized_speech: 'give_speech',
  cotw_floor_intent: 'request_cotw_floor',
  cotw_speech: 'give_cotw_speech',
  draft_resolution_presentation: 'present_draft_resolution',
  draft_resolution_question: 'ask_draft_resolution_question',
  draft_resolution_answer: 'answer_draft_resolution_question',
  substream_room_turn: 'submit_room_turn',
  listen_to_utterance: 'end_turn',
  cotw_listen: 'end_turn',
};

/** Normalize a human/assisted submission payload to the typed terminal tool
 * call for its action kind. The payload is either a full tool call
 * ({name, arguments}) or the plain terminal arguments (domain forms). */
function terminalToolCallFor(reason: InvocationReason, payload: unknown): { name: ToolName; arguments: Record<string, unknown> } {
  if (typeof payload === 'object' && payload !== null && 'name' in payload && typeof (payload as { name?: unknown }).name === 'string' && 'arguments' in payload) {
    const candidate = payload as { name: string; arguments?: unknown };
    return { name: candidate.name as ToolName, arguments: (candidate.arguments ?? {}) as Record<string, unknown> };
  }
  const name = TERMINAL_TOOL_FOR_REASON[reason];
  if (!name) throw new Error(`No terminal tool contract for human reason ${reason}.`);
  // §remediation 7.2: an explicit decline submits the agent-side end_turn
  // contract (reducers read it as no_action / no vote).
  if (typeof payload === 'object' && payload !== null && (payload as { action?: unknown }).action === 'no_action' && reason !== 'procedural_vote') {
    return { name: 'end_turn', arguments: {} };
  }
  return { name, arguments: (payload ?? {}) as Record<string, unknown> };
}
const reasonForActivityType = (activityType: string): InvocationReason => {
  switch (activityType) {
    case 'research_assignment': return 'preparation_research';
    case 'preparation_finalization': return 'preparation_finalize';
    case 'prepare_motion': return 'motion_intent';
    case 'cast_vote': return 'procedural_vote';
    case 'request_floor': return 'floor_intent';
    case 'deliver_speech': return 'recognized_speech';
    case 'listen_to_speech': return 'listen_to_utterance';
    case 'raise_point': return 'formal_point';
    case 'answer_point': return 'answer_directed_point';
    case 'deliberation_room_turn': return 'substream_room_turn';
    case 'administer_deliberation_room': return 'substream_room_turn';
    case 'request_cotw_floor': return 'cotw_floor_intent';
    case 'deliver_cotw_speech': return 'cotw_speech';
    case 'listen_to_cotw_speech': return 'cotw_listen';
    case 'present_draft_resolution': return 'draft_resolution_presentation';
    case 'ask_draft_resolution_question': return 'draft_resolution_question';
    case 'answer_draft_resolution_question': return 'draft_resolution_answer';
    default: throw new Error(`No invocation reason for activity type ${activityType}.`);
  }
};

export interface AttemptContext extends AttemptExecutionContext {
  attemptId: string;
  runId: string;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
  abortReason?: unknown;
  stagedWrites: Array<{ kind: 'research' | 'notebook'; delegateId: string; content: string; codePoints: number }>;
  dispose(): void;
}

/** Sentinel reason for a `stop_now` abort (exported for coordinator use). */
export { STOP_NOW_REASON } from './execution.js';

export class ActivityExecutor {
  /** §audit PERF-03: the engine's shared unmoderated-caucus planning snapshot
   * for the in-flight advance — prompt construction reuses it instead of
   * re-reading the store per invocation. */
  roomContextOverride: { context: import('./deliberation-room-context.js').RoomPlanContext; session: { cycle: number; finalCycle: boolean } | null } | null = null;
  private readonly ids = new DeterministicIdGenerator();
  private readonly activities: SqliteActivityRepository;

  /** Per (activity, parent) ordinal counters for trace nodes. */
  private readonly nextOrdinal = new Map<string, number>();
  /** §9: provider-invocation node id per activity (children attach under it). */
  private readonly invocationNodes = new Map<string, string>();
  /** §9: tool_call node id per (activity, provider call id, continuation). */
  private readonly toolCallNodes = new Map<string, string>();
  private readonly activityReason: Record<string, InvocationReason> = {
    research_assignment: 'preparation_research',
    preparation_finalization: 'preparation_finalize',
    prepare_motion: 'motion_intent',
    cast_vote: 'procedural_vote',
    request_floor: 'floor_intent',
    deliver_speech: 'recognized_speech',
    listen_to_speech: 'listen_to_utterance',
    raise_point: 'formal_point',
    answer_point: 'answer_directed_point',
    deliberation_room_turn: 'substream_room_turn',
    administer_deliberation_room: 'substream_room_turn',
    request_cotw_floor: 'cotw_floor_intent',
    deliver_cotw_speech: 'cotw_speech',
    listen_to_cotw_speech: 'cotw_listen',
    present_draft_resolution: 'draft_resolution_presentation',
    ask_draft_resolution_question: 'draft_resolution_question',
    answer_draft_resolution_question: 'draft_resolution_answer',
  };
  private activityByKey = new Map<string, PlannedActivity>();
  /** §remediation 7.2: validated submissions consumed by this attempt —
   * committed atomically with the step via CommitEffects. */
  private readonly consumedSubmissions = new Map<string, string[]>();

  activityKey(activity: PlannedActivity): string {
    const reason = this.activityReason[activity.activityType];
    return reason && activity.actorId ? `${activity.actorId}:${reason}` : 'system';
  }

  activityFor(delegateId: string, reason: InvocationReason): PlannedActivity {
    const activity = this.activityByKey.get(`${delegateId}:${reason}`);
    if (!activity) throw new Error(`No planned activity for ${delegateId}:${reason}`);
    return activity;
  }

  async invoke(run: RunView, delegate: DelegateView, reason: InvocationReason, continuation: number, opportunityId: string, messages: ProviderMessage[], executed: Set<string>, availableToolNames=toolsFor(reason), perRequestTimeoutMs=run.config.provider.timeoutSeconds*1000, links?: ActivityLinks, ctx?: AttemptContext): Promise<ProviderCallResult> {
    const signal = ctx?.signal ?? new AbortController().signal;
    const deadlineAt = ctx?.deadlineAt ?? Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000;
    assertActive(signal);
    const invocationId=this.invocationId(run,links,continuation); // §6.2/§6.4: run hash + attempt + activity + continuation + provider-attempt ordinal
    const sessionPhase=reason.startsWith('preparation')?'preparation':'conference';const activeSession=this.store.activeSessionInfo(run.id,delegate.id,sessionPhase);
    // §8.5: invocation row + provider.invocation_started are one transaction.
    this.store.transaction(() => {
      this.store.upsertInvocation(invocationId,run.id,delegate.id,reason,'running',links?.attemptId??null,links?.activityId??null,JSON.stringify({opportunityId,continuation}),new Date().toISOString());
      this.providerEvent(run,links,ctx,invocationId,'provider.invocation_started',{reason,continuation});
    });
    let invocationNode: string | null = null; let contextNode: string | null = null; let result: ProviderCallResult | undefined;
    try { const allowedToolNames=availableToolNames; const input={runSeed:run.seed,delegateId:delegate.id,country:delegate.country,reason,continuation,opportunityId,messages,allowedToolNames,reasoningEffort:run.config.provider.reasoningEffort,signal,deadlineAt,perRequestTimeoutMs,correlationId:invocationId,tools:allowedToolNames.map((name)=>({type:'function' as const,function:{name,strict:true,parameters:ToolSchemas[name]}}))};this.store.setInvocationPayload(invocationId,JSON.stringify({opportunityId,continuation,promptTemplateVersion:PROMPT_TEMPLATE_VERSION,messages,allowedToolNames}));assertActive(signal);const counted=await this.provider.countTokens({text:JSON.stringify(input)});const estimatedTokens=counted.tokens+8192;const level=contextLevel(estimatedTokens);this.store.saveContextTelemetry(`ctx_${invocationId}`,run.id,delegate.id,activeSession?.id??null,invocationId,estimatedTokens,level,1,counted.method,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());if(sessionPhase==='conference'&&level==='hard_stop')throw Object.assign(new Error('The conference session reached the recall limit.'),{code:'context_hard_stop',delegateId:delegate.id});invocationNode=ctx&&links?this.invocationNode(ctx,links.activityId,`Provider invocation ${continuation + 1}`,{invocationId,model:run.config.provider.model,reason}):null;if(invocationNode&&links)this.invocationNodes.set(links.activityId,invocationNode);contextNode=ctx&&links&&invocationNode?this.childNode(ctx,links.activityId,invocationNode,'context_delivery','Context delivered',{estimatedTokens,level}):null;assertActive(signal);result=await this.provider.complete(input);assertActive(signal);this.providerEvent(run,links,ctx,invocationId,'provider.invocation_completed',{usage:result.usage,finishReason:result.finishReason??null});if(contextNode&&ctx)this.completeNode(ctx,contextNode,'completed',{estimatedTokens,level});
      // §9.5: tool nodes are created at receipt, never pre-validated.
      for(const call of result.toolCalls){
        if(ctx&&links&&invocationNode){
          const toolNode=this.childNode(ctx,links.activityId,invocationNode,'tool_call',call.name,{providerCallId:call.id,status:'received'});
          this.toolCallNodes.set(`${links.activityId}:${call.id}:${continuation}`,toolNode);
        }
      }
      const validation=result.toolCalls.some((call)=>!allowedToolNames.includes(call.name as never))?toolError('tool_unavailable','That action is not available during this opportunity.',true):validateToolBatch(result.toolCalls as ToolCallInput[],reason,continuation,new Set(),allowedToolNames);
      const status=validation.ok?'validated':'format_failure';
      this.store.saveProviderMessage(`pmsg_${invocationId}`,run.id,activeSession?.id??null,invocationId,0,'assistant',result.content,JSON.stringify(assistantMessage(result)),JSON.stringify(result.rawRequest),JSON.stringify(result.rawResponse),links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());
      for(const call of result.toolCalls){if(executed.has(call.id))continue; // §6.7: a replayed call reuses its committed row; never a second one
        this.store.insertToolCall(`tool_${invocationId}_${call.id}`,run.id,invocationId,call.id,call.name,JSON.stringify(call.arguments),JSON.stringify(validation),status,call.id,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());}
      this.store.setInvocationStatus(invocationId,status);
      for(const call of result.toolCalls){
        const toolNode=this.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if(toolNode&&ctx)this.completeNode(ctx,toolNode,validation.ok?'completed':'failed',{validation:validation.ok?undefined:validation.error});
        if(toolNode&&ctx)this.node(ctx,links!.activityId,toolNode,this.takeOrdinal(ctx,links!.activityId,toolNode),'tool_result',validation.ok?'completed':'failed','validation',{providerCallId:call.id,code:validation.ok?null:validation.error.code,message:validation.ok?null:validation.error.message});
      }
      if(!validation.ok)throw Object.assign(new Error(validation.error.message),{code:validation.error.code,response:result,toolResult:validation});if(ctx&&links)this.completeNode(ctx,invocationNode!,'completed',{usage:result.usage,finishReason:result.finishReason??null});return result;
    } catch(error) {
      if(!(error&&typeof error==='object'&&'response' in error)){
        this.store.failInvocation(invocationId);
        if (signal.aborted) this.providerEvent(run,links,ctx,invocationId,'provider.invocation_cancelled',{});
        else this.providerEvent(run,links,ctx,invocationId,'provider.invocation_failed',{normalizedFailureCode:toExecutionError(error instanceof Error?error:new Error(String(error))).kind});
      }
      if (ctx) {
        if (invocationNode) this.completeNode(ctx, invocationNode, signal.aborted ? 'cancelled' : 'failed', { error: error instanceof Error ? error.message : String(error) });
        if (contextNode) this.completeNode(ctx, contextNode, signal.aborted ? 'cancelled' : 'failed');
        for (const call of result?.toolCalls ?? []) {
          const toolNode = this.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
          if (toolNode) this.completeNode(ctx, toolNode, signal.aborted ? 'cancelled' : 'failed');
        }
      }
      throw error;
    }
  }

  /**
   * §Phase-1: the common session execution path — one plan, one all-settled
   * barrier. System activities settle locally (no provider work); delegate
   * activities run the provider/tool loop with the reason their activity
   * type implies. Mirrors the engine's executeParallel semantics: stop_now
   * cancels the attempt and commits nothing; a rejected branch throws.
   */
  /** §remediation 7.2: the validated submissions consumed by this attempt
   * (deduplicated), to be committed atomically with the step. */
  pendingSubmissionConsumptions(ctx: AttemptContext): NonNullable<CommitEffects['submissionConsumptions']> {
    return (this.consumedSubmissions.get(ctx.attemptId) ?? []).map((id) => ({ id }));
  }

  private consumeSubmissionForAttempt(ctx: AttemptContext, submissionId: string): void {
    const existing = this.consumedSubmissions.get(ctx.attemptId) ?? [];
    if (!existing.includes(submissionId)) {
      this.consumedSubmissions.set(ctx.attemptId, [...existing, submissionId]);
      // §remediation S4: live participation state — the consuming attempt
      // announces the consumption so open participation surfaces refresh.
      const row = this.store.submissionRows(ctx.runId).find((item) => item.id === submissionId) as { delegate_id?: string; opportunity_id?: string } | undefined;
      this.spine.emit({ runId: ctx.runId, eventType: 'delegate.submission_updated', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', status: 'consumed', summary: 'Submission consumed.', payload: { submissionId, delegateId: row?.delegate_id ?? null, windowId: row?.opportunity_id ?? null, status: 'consumed' } });
    }
  }

  async executePlan(ctx: AttemptContext, plan: ResolutionPlan, run: RunView): Promise<{ outcomes: ActivityOutcome[]; cancelled: boolean; deferred: boolean; windowSettlements: NonNullable<CommitEffects['participationWindowSettlements']> }> {
    const delegates = this.store.delegates(run.id);
    const settlements = await settleActivities(plan.activities, run.config.provider.concurrency, ctx, async (activity) => {
      if (activity.actorId === null) {
        this.startActivity(ctx, activity);
        this.completeActivity(ctx, activity, { type: 'observation', summary: `${activity.activityType} completed.` });
        return { activityId: activity.id, actorId: null, status: 'completed' as const, memoryWrites: [], sourceReads: 0, diagnostics: {} };
      }
      const delegate = delegates.find((item) => item.id === activity.actorId);
      if (!delegate) throw new Error(`No delegate for activity ${activity.id}.`);
      const opportunityId = activity.opportunityId;
      if (!opportunityId) throw new Error(`Delegate activity ${activity.id} lacks an opportunity id.`);
      // §Phase-1: point activities need the point tool in their opportunity.
      const pointsEnabled = activity.activityType === 'raise_point' || activity.activityType === 'answer_point';
      const reason = reasonForActivityType(activity.activityType);
      // §remediation 7.4: resolve the authoritative controller AT the
      // intended step; human/assisted delegates bypass the provider loop —
      // but only for covered action kinds (listening has no durable
      // opportunity and stays with the agent).
      if (this.delegateControl && windowKindForReason(reason) !== null && this.delegateControl.controllerAtStep(run.id, delegate.id, ctx.intendedStepSeq) !== 'agent') {
        return this.humanControlledOutcome(ctx, run, delegate, activity, reason, opportunityId);
      }
      const result = await this.runToolLoop(ctx, run, delegate, reason, opportunityId, 0, 0, 0, pointsEnabled);
      return {
        activityId: activity.id,
        actorId: delegate.id,
        status: 'completed' as const,
        ...(result.toolCalls[0] ? { terminalAction: { id: result.toolCalls[0].id, name: result.toolCalls[0].name as ToolName, arguments: result.toolCalls[0].arguments } } : {}),
        memoryWrites: result.memoryWrites,
        sourceReads: result.sourceReads,
        diagnostics: { safeOutcome: result.rawResponse.safeOutcome === true, modelContinuations: result.modelContinuations, budgetExhausted: result.budgetExhausted },
      };
    });
    if (ctx.signal.aborted && ctx.abortReason === STOP_NOW_REASON) {
      this.cancelAttempt(ctx);
      this.settlePlanWindowsDirect(ctx, run, 'cancelled');
      return { outcomes: [], cancelled: true, deferred: false, windowSettlements: [] };
    }
    const rejected = settlements.find((entry): entry is Extract<ActivitySettlement<ActivityOutcome | DeferredAnswer>, { status: 'rejected' }> => entry.status === 'rejected');
    if (rejected) {
      // §remediation 8.1: the step will not commit — cancel its windows so
      // no open window outlives the failed attempt.
      this.settlePlanWindowsDirect(ctx, run, 'cancelled');
      throw rejected.error;
    }
    if (ctx.signal.aborted) {
      this.cancelAttempt(ctx);
      this.settlePlanWindowsDirect(ctx, run, 'cancelled');
      return { outcomes: [], cancelled: true, deferred: false, windowSettlements: [] };
    }
    // §remediation 7.2: one or more human-controlled delegates have no
    // validated submission — abandon the attempt, keep the windows OPEN,
    // and pause the run until a submission wakes it.
    if (settlements.some((entry) => entry.status === 'fulfilled' && isDeferredAnswer(entry.value))) {
      this.abandonAttempt(ctx, 'awaiting_delegate_input');
      return { outcomes: [], cancelled: false, deferred: true, windowSettlements: [] };
    }
    const outcomes = settlements.map((entry): ActivityOutcome => {
      if (entry.status !== 'fulfilled') throw new Error(`Unexpected ${entry.status} branch settlement; the attempt cannot commit.`);
      return entry.value as ActivityOutcome;
    });
    // §remediation 8.1: windows settle at the PLAN boundary — atomically
    // with the committing step via CommitEffects, never inside a provider
    // loop's finally.
    const windowSettlements = this.planWindowSettlements(ctx, run, 'settled');
    return { outcomes, cancelled: false, deferred: false, windowSettlements };
  }

  /** §remediation 7.2-7.4: the human/assisted delegate branch of a planned
   * activity — no provider invocation for a human controller; an assisted
   * controller produces a private nonauthoritative suggestion, and only a
   * validated human submission can commit. Returns a deferred marker when
   * no submission has landed yet. */
  private async humanControlledOutcome(ctx: AttemptContext, run: RunView, delegate: DelegateView, activity: PlannedActivity, reason: InvocationReason, opportunityId: string): Promise<ActivityOutcome | DeferredAnswer> {
    if (!this.delegateControl) return { deferred: true, blockingReason: 'awaiting_delegate_input' };
    this.startActivity(ctx, activity);
    const windowKind = windowKindForReason(reason);
    if (!windowKind) {
      // No durable opportunity for this action kind — the controller has
      // nothing to act on; the step cannot commit.
      return { deferred: true, blockingReason: 'awaiting_delegate_input' };
    }
    this.openParticipationWindow(ctx, run, windowKind, opportunityId);
    const submission = this.delegateControl.validatedSubmissionFor(run.id, delegate.id, `win_${run.id}_${windowKind}_${ctx.intendedStepSeq}`);
    if (submission) {
      this.consumeSubmissionForAttempt(ctx, submission.submissionId);
      const call = terminalToolCallFor(reason, submission.payload);
      this.completeActivity(ctx, activity, { type: 'terminal_action', ref: `human_${submission.commandId}`, summary: `${reason} completed by human submission.` });
      return {
        activityId: activity.id,
        actorId: delegate.id,
        status: 'completed' as const,
        terminalAction: { id: `human_${submission.commandId}`, name: call.name, arguments: call.arguments },
        memoryWrites: [],
        sourceReads: 0,
        diagnostics: { safeOutcome: true, source: 'human' },
      };
    }
    if (this.delegateControl.controllerTypeOf(run.id, delegate.id) === 'assisted') {
      // Private nonauthoritative suggestion — provider work is staged but
      // never committed; the human submission remains the sole authority.
      const suggestion = await this.runToolLoop(ctx, run, delegate, reason, opportunityId, 0, 0, 0, false);
      const call = suggestion.toolCalls[0];
      if (call) {
        this.delegateControl.recordSuggestion(run.id, delegate.id, reason, opportunityId, call.name, call.arguments);
        this.completeActivity(ctx, activity, { type: 'suggestion', ref: call.id, summary: `${reason} suggestion produced; awaiting human submission.` });
      }
    }
    return { deferred: true, blockingReason: 'awaiting_delegate_input' };
  }

  /** §corrective S5: derive the AUTHORITATIVE typed execution context at the
   * exact procedural point the opportunity opens. All non-user-authored
   * terminal-tool values (ballot id, room id, document head, clause ids,
   * revisions) come from committed state — never from client free text. */
  private buildWindowContext(run: RunView, windowKind: ParticipationWindowKind, opportunityId: string, sessionId: string | null): ParticipationWindowContext {
    const state = this.store.state(run.id) as {
      selectedMotionId: string | null;
      activeSession: {
        id: string;
        kind?: string;
        cycle?: number;
        draftResolutionId?: string;
        approvedRevision?: number;
        activeQuestionId?: string | null;
      } | null;
    };
    switch (windowKind) {
      case 'motion_intent': {
        // §corrective S5: approved/FROZEN drafts are the only presentable
        // choices — the UI shows a selector, never free text. The eligible
        // set is the repository's canonical query (approved + frozen +
        // submitted + approved step recorded), not a loose status filter.
        const repository = new SqliteDocumentRepository(this.store.db);
        const eligibleIds = new Set(repository.listApprovedDraftResolutionIds(run.id));
        const approvedDraftResolutions: Array<{ id: string; title: string; revision: number }> = [];
        for (const document of repository.listAll(run.id)) {
          if (!eligibleIds.has(document.id)) continue;
          let title = document.id;
          let revision = 0;
          try {
            const revisionRow = repository.currentRevision(run.id, document.id);
            revision = revisionRow.revision;
            title = revisionRow.content.title || document.id;
          } catch { revision = 0; }
          approvedDraftResolutions.push({ id: document.id, title, revision });
        }
        // §corrective S5: allowedMotionTypes derives from the SCENARIO's
        // procedural contract (never the global enum) — and
        // present_draft_resolution is only presentable while eligible
        // approved/frozen drafts exist.
        const scenario = this.store.scenario(run.id);
        const scenarioAllowed = scenario?.procedure.allowedMotionTypes ?? MOTION_TYPE_VALUES;
        const allowedMotionTypes = scenarioAllowed.filter((motionType) => motionType !== 'present_draft_resolution' || approvedDraftResolutions.length > 0);
        return {
          kind: 'motion_intent',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'raise_motion',
            allowNoAction: true,
          },
          allowedMotionTypes,
          approvedDraftResolutions,
        };
      }
      case 'procedural_vote': {
        // §corrective S5: the REAL ballot id (the reducer's canonical
        // derivation for the ballot opening at the next step) replaces the
        // 'ballot_current' placeholder everywhere.
        const ballotId = state.selectedMotionId !== null && run.phase === 'motion_ballot'
          ? `${run.id}_bal_${String(run.stepSeq + 1).padStart(6, '0')}`
          : '';
        return {
          kind: 'procedural_vote',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'cast_vote',
            allowNoAction: false,
          },
          ballotId,
          motionId: state.selectedMotionId ?? '',
        };
      }
      case 'floor_request': {
        // §corrective post-9afd2cc §9.3: COTW floor windows require the
        // COTW terminal tool — window.kind alone is not authority.
        const cotw = state.activeSession?.kind === 'consultation_of_whole';

        return {
          kind: 'floor_request',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: cotw ? 'request_cotw_floor' : 'request_floor',
            allowNoAction: true,
          },
          sessionId: state.activeSession?.id ?? sessionId ?? '',
        };
      }
      case 'recognized_speech': {
        // §corrective post-9afd2cc §9.4: COTW speech windows require
        // give_cotw_speech — the exact terminal tool travels with context.
        const cotw = state.activeSession?.kind === 'consultation_of_whole';

        return {
          kind: 'recognized_speech',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: cotw ? 'give_cotw_speech' : 'give_speech',
            allowNoAction: false,
          },
          sessionId: state.activeSession?.id ?? sessionId ?? '',
        };
      }
      case 'substream_room_turn': {
        const parsed = parseRoomOpportunityId(opportunityId);
        const roomId = parsed?.roomId ?? '';
        const shared = this.roomContextOverride?.context;
        const cycle = this.roomContextOverride?.session?.cycle ?? state.activeSession?.cycle ?? 0;
        const latestRoomSeq = shared !== undefined && roomId !== ''
          ? (shared.latestMessages.get(roomId)?.roomSeq ?? this.store.roomLatestSeq(run.id, roomId))
          : this.store.roomLatestSeq(run.id, roomId);
        let primaryDocument: { id: string; currentRevision: number; clauseIds: string[] } | null = null;
        if (shared !== undefined && roomId !== '') {
          const link = shared.workspaceLinks.find((item) => item.roomId === roomId && item.isPrimary);
          if (link !== undefined) {
            const document = shared.documents.get(link.documentId);

            if (document !== undefined) {
              const revision =
                shared.documentRevisions.get(document.id)
                ?? document.currentRevision
                ?? 0;

              let clauseIds: string[] = [];

              try {
                const content = new SqliteDocumentRepository(this.store.db)
                  .currentRevision(run.id, document.id)
                  .content;

                clauseIds = [
                  ...content.preambulatoryClauses,
                  ...content.operativeClauses,
                ].flatMap((clause) => [
                  clause.id,
                  ...(clause.subclauses ?? []).map((subclause) => subclause.id),
                ]);
              } catch {
                clauseIds = [];
              }

              primaryDocument = {
                id: document.id,
                currentRevision: revision,
                clauseIds,
              };
            }
          }
        }
        // §corrective post-9afd2cc §9.5: human participation supports only
        // message/yield/leave — hidden room-management operations are not
        // exposed until the context carries their full authority.
        const humanTerminalActions = ROOM_TURN_TERMINAL_VALUES.filter(
          (value) =>
            value === 'post_room_message'
            || value === 'yield_room_turn'
            || value === 'leave_room',
        );
        return {
          kind: 'substream_room_turn',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'submit_room_turn',
            allowNoAction: false,
          },
          roomId,
          parentSessionId: state.activeSession?.id ?? sessionId ?? '',
          cycle,
          latestRoomSeq,
          allowedTerminalActions: humanTerminalActions,
          primaryDocument,
        };
      }
      case 'presentation_question':
      case 'presentation_answer': {
        const draftResolutionId = state.activeSession?.draftResolutionId ?? '';
        let revision = state.activeSession?.approvedRevision ?? 0;
        const clauseOptions: Array<{ id: string; label: string }> = [];
        if (draftResolutionId !== '') {
          const documents = new SqliteDocumentRepository(this.store.db);
          try {
            const content = documents.currentRevision(run.id, draftResolutionId).content;
            revision = documents.currentRevision(run.id, draftResolutionId).revision;
            for (const clause of [...content.preambulatoryClauses, ...content.operativeClauses]) {
              clauseOptions.push({ id: clause.id, label: String(clause.text).slice(0, 80) || clause.id });
            }
          } catch { /* a missing revision degrades to empty clause options */ }
        }
        if (windowKind === 'presentation_question') {
          return {
            kind: 'presentation_question',
            toolOpportunityId: opportunityId,
            terminalContract: {
              type: 'tool',
              primaryTool: 'ask_draft_resolution_question',
              allowNoAction: true,
            },
            draftResolutionId,
            revision,
            clauseOptions,
          };
        }
        return {
          kind: 'presentation_answer',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'answer_draft_resolution_question',
            allowNoAction: false,
          },
          draftResolutionId,
          revision,
          questionId: state.activeSession?.activeQuestionId ?? '',
          clauseOptions,
        };
      }
      case 'document_action': {
        // §corrective S5: document_action windows are not opened by the
        // engine today; the shape is ready for the session path that will.
        const documentId = state.activeSession?.draftResolutionId ?? '';
        const documents = new SqliteDocumentRepository(this.store.db);
        let currentRevision = 0;
        let clauses: Array<{ id: string; section: 'preambulatory' | 'operative'; revision: number; subclauses: Array<{ id: string; revision: number }> }> = [];
        if (documentId !== '') {
          try {
            const revision = documents.currentRevision(run.id, documentId);
            currentRevision = revision.revision;
            clauses = [...revision.content.preambulatoryClauses.map((clause) => ({ ...clause, section: 'preambulatory' as const })), ...revision.content.operativeClauses.map((clause) => ({ ...clause, section: 'operative' as const }))]
              .map((clause) => ({ id: clause.id, section: clause.section, revision: clause.revision, subclauses: (clause.subclauses ?? []).map((subclause) => ({ id: subclause.id, revision: subclause.revision })) }));
          } catch { /* degraded to empty clause list */ }
        }
        return {
          kind: 'document_action',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'document_operation_batch',
          },
          documentId,
          currentRevision,
          clauses,
        };
      }
    }
  }

  /** §Phase-7: open the durable participation window for a step-kind
   * opportunity (shared by parallel delegates; idempotent). Returns the
   * window id when this call created it (creator announces the public
   * opportunity event). §remediation 8.3: the window records the required
   * responder set (from the plan's activities for that kind, or the
   * explicit delegate list on engine-side paths). §corrective S5: the
   * window also persists the terminal-tool opportunity id and the
   * authoritative execution context. */
  openParticipationWindow(ctx: AttemptContext, run: RunView, windowKind: ParticipationWindowKind, opportunityId: string, requiredDelegateIds?: string[]): string | undefined {
    if (!this.delegateControl) return undefined;
    const sessionId = (this.store.state(run.id) as { activeSession: { id: string } | null }).activeSession?.id ?? null;
    const required = requiredDelegateIds ?? this.requiredDelegatesForWindow(windowKind);
    const context = this.buildWindowContext(run, windowKind, opportunityId, sessionId);
    const { window, created } = this.delegateControl.openWindow(run.id, windowKind, windowKind === 'motion_intent' || windowKind === 'procedural_vote' ? 'all_required' : 'deadline', sessionId, ctx.intendedStepSeq, required, opportunityId, context);
    if (created) {
      // §Phase-7: durable opportunities are announced on the public
      // stream — no private data (the window is not delegate-scoped).
      this.spine.emit({ runId: run.id, eventType: 'delegate.opportunity_opened', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', stepAttemptId: ctx.attemptId, status: 'open', summary: `${windowKind} opportunity opened.`, payload: { windowId: window.id, kind: windowKind, opportunityId, intendedStepSeq: ctx.intendedStepSeq } });
    }
    return created ? window.id : undefined;
  }

  /** §corrective post-9afd2cc §3.1: current durable runtime-event tail for this run. */
  runtimeTail(runId: string): number {
    return this.spine.latestSeq(runId);
  }

  /**
   * §corrective post-9afd2cc §3.1: publish a durable runtime-event interval
   * that has already committed. Used by StepCommitter to preserve
   * commit-range-before-post-commit ordering.
   */
  publishCommittedRuntimeRange(
    runId: string,
    afterExclusive: number,
    throughInclusive: number,
  ): void {
    this.spine.publishStoredRange(
      runId,
      afterExclusive,
      throughInclusive,
    );
  }

  /** §remediation 8.3: the delegates whose activities map to a window kind
   * — the window's required responders (plan paths). */
  private requiredDelegatesForWindow(windowKind: ParticipationWindowKind): string[] {
    const ids = new Set<string>();
    for (const activity of this.activityByKey.values()) {
      const reason = this.activityReason[activity.activityType];
      if (reason && windowKindForReason(reason) === windowKind && activity.actorId) ids.add(activity.actorId);
    }
    return [...ids];
  }

  /** §remediation 8.1: window settlements for the plan's step — applied
   * atomically WITH the committing step via CommitEffects. Only windows
   * keyed to this step (intendedStepSeq) are included. */
  planWindowSettlements(ctx: AttemptContext, run: RunView, status: 'settled' | 'cancelled'): NonNullable<CommitEffects['participationWindowSettlements']> {
    if (!this.delegateControl) return [];
    const kinds = new Set<string>();
    for (const activity of this.activityByKey.values()) {
      const reason = this.activityReason[activity.activityType];
      if (!reason) continue;
      const kind = windowKindForReason(reason);
      if (kind) kinds.add(kind);
    }
    const settlements: NonNullable<CommitEffects['participationWindowSettlements']> = [];
    for (const kind of kinds) {
      const id = `win_${run.id}_${kind}_${ctx.intendedStepSeq}`;
      const window = this.delegateControl.window(run.id, id);
      if (window && window.status === 'open') settlements.push({ id, status });
    }
    return settlements;
  }

  /** §remediation 8.1: cancel a step's windows directly (no commit on the
   * error/cancel path — the attempt is being torn down). */
  settlePlanWindowsDirect(ctx: AttemptContext, run: RunView, status: 'settled' | 'cancelled'): void {
    for (const settlement of this.planWindowSettlements(ctx, run, status)) {
      this.delegateControl?.settleWindow(run.id, settlement.id, status);
    }
  }

  /** Window settlements for an explicit kind set (engine-side motion/ballot
   * paths that do not flow through a plan's activity map). */
  windowSettlementsForKinds(ctx: AttemptContext, run: RunView, kinds: readonly ParticipationWindowKind[], status: 'settled' | 'cancelled'): NonNullable<CommitEffects['participationWindowSettlements']> {
    if (!this.delegateControl) return [];
    const settlements: NonNullable<CommitEffects['participationWindowSettlements']> = [];
    for (const kind of kinds) {
      const id = `win_${run.id}_${kind}_${ctx.intendedStepSeq}`;
      const window = this.delegateControl.window(run.id, id);
      if (window && window.status === 'open') settlements.push({ id, status });
    }
    return settlements;
  }

  /** Direct, non-transactional window settlement (error/cancel paths where
   * no commit follows). */
  settleWindowDirect(runId: string, windowId: string, status: 'settled' | 'cancelled'): void {
    this.delegateControl?.settleWindow(runId, windowId, status);
    // §remediation S4: live participation state — the UI must see the
    // settlement the moment it happens, not on the next step commit.
    this.announceWindowSettlements(runId, [{ id: windowId, status }]);
  }

  /** §remediation S4: announce windows settled ATOMICALLY with a committing
   * step (the commit-path settlements are applied inside the store
   * transaction, so they never flow through settleWindowDirect). */
  announceCommittedWindowSettlements(runId: string, settlements: NonNullable<CommitEffects['participationWindowSettlements']>): void {
    this.announceWindowSettlements(runId, settlements);
  }

  private announceWindowSettlements(runId: string, settlements: Array<{ id: string; status: string }>): void {
    for (const settlement of settlements) {
      this.spine.emit({ runId, eventType: 'delegate.window_closed', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', status: settlement.status, summary: `Participation window ${settlement.status}.`, payload: { windowId: settlement.id, status: settlement.status } });
    }
  }

  /** §remediation 7.2: the engine-side (non-plan) delegate answer — a
   * human/assisted controller submits through the durable window, an agent
   * controller runs the provider loop. Returns the tool-loop-shaped result
   * or a deferred marker. */
  async delegateAnswer(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, requiredDelegateIds?: string[]): Promise<ToolLoopResult | DeferredAnswer> {
    const windowKind = windowKindForReason(reason);
    if (!this.delegateControl || windowKind === null || this.delegateControl.controllerAtStep(run.id, delegate.id, ctx.intendedStepSeq) === 'agent') {
      return this.runToolLoop(ctx, run, delegate, reason, opportunityId);
    }
    this.openParticipationWindow(ctx, run, windowKind, opportunityId, requiredDelegateIds);
    const submission = this.delegateControl.validatedSubmissionFor(run.id, delegate.id, `win_${run.id}_${windowKind}_${ctx.intendedStepSeq}`);
    if (submission) {
      this.consumeSubmissionForAttempt(ctx, submission.submissionId);
      // The planned activity must reach a terminal state — the commit
      // fencing gate rejects any attempt with open activities.
      const activity = this.activityFor(delegate.id, reason);
      this.startActivity(ctx, activity);
      this.completeActivity(ctx, activity, { type: 'terminal_action', ref: `human_${submission.commandId}`, summary: `${reason} completed by human submission.` });
      const call = terminalToolCallFor(reason, submission.payload);
      return {
        content: '',
        toolCalls: [{ id: `human_${submission.commandId}`, name: call.name, arguments: call.arguments }],
        rawRequest: { source: 'human' },
        rawResponse: { source: 'human', safeOutcome: true },
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        finishReason: 'tool_calls',
        modelContinuations: 0,
        sourceReads: 0,
        memoryWrites: [],
      };
    }
    if (this.delegateControl.controllerTypeOf(run.id, delegate.id) === 'assisted') {
      const suggestion = await this.runToolLoop(ctx, run, delegate, reason, opportunityId);
      const call = suggestion.toolCalls[0];
      if (call) this.delegateControl.recordSuggestion(run.id, delegate.id, reason, opportunityId, call.name, call.arguments);
    }
    return { deferred: true, blockingReason: 'awaiting_delegate_input' };
  }

  async runToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false): Promise<ToolLoopResult> {
    const activity=this.activityFor(delegate.id,reason);const links:ActivityLinks={attemptId:ctx.attemptId,activityId:activity.id};
    this.startActivity(ctx,activity);
    // §Phase-7: the loop is a durable human opportunity — one window per
    // opportunity (step-kind), shared by parallel delegates. Settlement
    // happens at the PLAN boundary (§remediation 8.1), never in a finally.
    const windowKind = this.delegateControl ? windowKindForReason(reason) : null;
    if (windowKind) this.openParticipationWindow(ctx, run, windowKind, opportunityId);
    try{const result=await this.runToolLoopInner(run,delegate,reason,opportunityId,continuationStart,sourceReadsStart,finalizationStart,pointsEnabled,links,ctx);this.completeActivity(ctx,activity,{type:'terminal_action',ref:result.toolCalls[0]?.id??null,summary:`${reason} completed.`});return result;}catch(error){if(toExecutionError(error).kind!=='cancelled')this.failActivity(ctx,activity,error instanceof Error?error:new Error(String(error)));throw error;}
  }

  async runToolLoopInner(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, links: ActivityLinks, ctx?: AttemptContext): Promise<ToolLoopResult> {
    const phase=reason.startsWith('preparation')?'preparation':'conference';
    const scenario=this.store.scenario(run.id);const session=this.store.activeSessionInfo(run.id,delegate.id,phase);// §audit PERF-01: bounded public tail after the delegate cursor — never the full history.
      const unseen=this.store.publicEventsAfter(run.id, session?.cursor ?? 0, 400).map((item)=>item.content);const baseTools=toolsFor(reason,pointsEnabled);const allowedTools=reason==='preparation_research'&&sourceReadsStart>=run.config.limits.sourceReads?baseTools.filter((tool)=>tool!=='search_sources'&&tool!=='read_source'):baseTools;const mandatory=reason==='procedural_vote'||reason==='recognized_speech'||reason==='listen_to_utterance'||reason==='answer_directed_point'||reason==='cotw_speech'||reason==='draft_resolution_presentation'||reason==='draft_resolution_answer';
    // §Phase-4: room turns carry their committed room context inline so the
    // deterministic mock can script from state alone (no invented ids).
    let roomContextLine = '';
    if (reason === 'substream_room_turn') {
      const parsed = parseRoomOpportunityId(opportunityId);
      if (parsed) {
        // §audit PERF-03: derive the prompt line from the engine's shared
        // planning snapshot when one is in flight — never re-read the store.
        const shared = this.roomContextOverride?.context;
        const session = this.roomContextOverride?.session ?? null;
        roomContextLine = shared !== undefined
          ? `${roomContextPromptForSnapshot(shared, delegate.id, parsed.roomId, session)}\n\n`
          : `${roomContextPromptFor(this.store, new SqliteDocumentRepository(this.store.db), run, delegate.id, parsed.roomId)}\n\n`;
      }
    }
    // §Phase-5: COTW speeches may cite prior public events; the mock reads
    // the id list from its own prompt (same-run, public-visibility ids).
    if (reason === 'cotw_speech') {
      // §audit PERF-01: latest tail slice — never the full history.
      const citeable = this.store.latestPublicEvents(run.id, 12).map((item) => ({ id: item.id, type: item.type }));
      if (citeable.length > 0) roomContextLine = `COTW_CITEABLE ${JSON.stringify(citeable)}\n\n`;
    }
    // §Phase-6: draft-resolution presentation sessions embed the frozen
    // document facts (approved revision, clause ids, sponsors, active
    // question) so the deterministic mock can script from state alone.
    if (reason === 'draft_resolution_presentation' || reason === 'draft_resolution_question' || reason === 'draft_resolution_answer') {
      const session = this.store.state(run.id).activeSession as { draftResolutionId?: string; approvedRevision?: number; presentingSponsorIds?: string[]; leadSponsorId?: string | null; activeQuestionId?: string | null } | null;
      if (session?.draftResolutionId) {
        const document = new SqliteDocumentRepository(this.store.db).get(run.id, session.draftResolutionId);
        let clauseIds: string[] = [];
        if (document) {
          const content = new SqliteDocumentRepository(this.store.db).currentRevision(run.id, session.draftResolutionId).content;
          clauseIds = [...content.preambulatoryClauses, ...content.operativeClauses].map((clause) => clause.id);
        }
        roomContextLine = `PRESENTATION_CONTEXT ${JSON.stringify({ draftResolutionId: session.draftResolutionId, revision: session.approvedRevision ?? 0, clauseIds, sponsorIds: session.presentingSponsorIds ?? [], leadSponsorId: session.leadSponsorId ?? null, activeQuestionId: session.activeQuestionId ?? null })}\n\n`;
      }
    }
    const messages:ProviderMessage[]=[
      {role:'system',content:buildProtocolPrompt()},
      {role:'system',content:buildAssignmentPrompt({country:delegate.country,committee:scenario.committee,agenda:scenario.agenda,knowledgeDate:scenario.knowledgeDate})},
      ...(session?.history??[]),
      {role:'user',content:`${roomContextLine}${buildInvocationPrompt({reason,publicEvents:unseen,phase:run.phase,tools:allowedTools,obligation:mandatory?'mandatory':'optional'})}\n\nProcedure snapshot:\n${JSON.stringify(buildDelegateProceduralView({ store: this.store, documents: new SqliteDocumentRepository(this.store.db), run, state: this.store.state(run.id) as unknown as import('./step-committer.js').ProceduralState, delegateId: delegate.id }))}\n\nOpportunity ID: ${opportunityId}.`}
    ];
    const executed=new Set<string>(session?this.store.executedProviderCallIds(run.id,session.id):[]); const deadline=ctx?.deadlineAt??Date.now()+run.config.provider.opportunityTimeoutSeconds*1000;let correctionUsed=false;let sourceReads=sourceReadsStart;let conferenceReads=0;const memoryWrites:PendingMemoryWrite[]=[];
    const maxContinuations=reason==='preparation_finalize'?Math.max(0,2-finalizationStart):phase==='preparation'?Math.max(0,run.config.limits.preparationContinuations-continuationStart):run.config.limits.conferenceContinuations;
    for(let localContinuation=0;localContinuation<maxContinuations;localContinuation+=1){
      // §5.6: the attempt signal gates every continuation.
      assertActive(ctx?.signal);
      const continuation=continuationStart+localContinuation;
      // §D1/§D2: every tool message in this continuation is provenance-linked
      // to the deterministic invocation-lineage id (never reverse-resolved
      // from the raw provider call id).
      links.invocationId=this.invocationId(run,links,continuation);
      const remaining=remainingMs(deadline);if(remaining<=0)throw new OpportunityDeadlineExceededError();let available=reason==='preparation_research'&&sourceReads>=run.config.limits.sourceReads?baseTools.filter((tool)=>tool!=='search_sources'&&tool!=='read_source'):baseTools;if(phase==='conference'&&conferenceReads>=8)available=available.filter((tool)=>!conferenceReadTools.has(tool));let result:ProviderCallResult;try{result=await this.invoke(run,delegate,reason,continuation,opportunityId,messages,executed,available,Math.min(run.config.provider.timeoutSeconds*1000,remaining),links,ctx);}catch(error){const failure=error as Error&{code?:string;response?:ProviderCallResult;toolResult?:ToolResult};if(!failure.response||!failure.toolResult||failure.toolResult.ok)throw error;if(correctionUsed||failure.toolResult.error.retryable===false)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[]};correctionUsed=true;const content=JSON.stringify(failure.toolResult);const correctionPayload=(callId:string,role:'tool'|'user',text:string)=>JSON.stringify({role,content:text,...(role==='tool'?{toolCallId:callId}:{})});if(failure.response.toolCalls.length){messages.push(assistantMessage(failure.response));for(const call of failure.response.toolCalls)messages.push(toolMessage(call.id,content));}else{messages.push({role:'user',content:JSON.stringify(failure.toolResult)});}const sessionInfo=this.store.activeSessionInfo(run.id,delegate.id,phase);const invocationId=this.invocationId(run,links,continuation);if(failure.response.toolCalls.length){for(const [index,call] of failure.response.toolCalls.entries())this.store.saveProviderMessage(`pmsg_correction_${invocationId}_${index}`,run.id,sessionInfo?.id??null,invocationId,1,'tool',content,correctionPayload(call.id,'tool',content),null,null,links.attemptId,links.activityId,'staged',new Date().toISOString());}else this.store.saveProviderMessage(`pmsg_correction_${invocationId}_user`,run.id,sessionInfo?.id??null,invocationId,1,'user',JSON.stringify(failure.toolResult),correctionPayload('','user',JSON.stringify(failure.toolResult)),null,null,links.attemptId,links.activityId,'staged',new Date().toISOString());this.providerEvent(run,links,ctx,invocationId,'provider.retry_scheduled',{reason:'correction_required'});continue;}
      messages.push(assistantMessage(result));
      const replayed=result.toolCalls.filter((call)=>executed.has(call.id));
      if(replayed.length){if(replayed.length!==result.toolCalls.length)throw new InternalInvariantError('A replayed tool call cannot be combined with a new call.', 'duplicate_tool_call');messages.push(assistantMessage(result));for(const call of replayed){const saved=this.store.toolCallResult(run.id,call.id);if(!saved)throw new Error('The original tool result is unavailable.');messages.push(toolMessage(call.id,saved));storeToolMessage(this.store,run.id,delegate.id,phase,call.id,saved,links);const replayedInvocation=this.store.toolCallInvocationId(run.id,call.id)??this.invocationId(run,links,continuation);this.toolEvent(run,links,replayedInvocation,call.id,call.name,call.arguments,'tool.call_replayed','replayed');const replayedNode=this.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);if(replayedNode&&ctx)this.completeNode(ctx,replayedNode,'completed',{replayed:true});}continue;}
      const validation=validateToolBatch(result.toolCalls as ToolCallInput[],reason,continuation,executed,available);
      if(!validation.ok)throw Object.assign(new Error(validation.error.message),{code:validation.error.code});
      for(const call of result.toolCalls)executed.add(call.id);
      const resultData=validation.data as {readOnly:boolean;terminal:boolean};
      if(resultData.terminal){const content=JSON.stringify(validation);for(const call of result.toolCalls){storeToolMessage(this.store,run.id,delegate.id,phase,call.id,content,links);messages.push(toolMessage(call.id,content));const terminalNode=this.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);if(terminalNode&&ctx)this.completeNode(ctx,terminalNode,'completed',{terminal:true});}return {...result,modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites};}
      const mutation=result.toolCalls.find((call)=>call.name==='write_research_bank'||call.name==='write_conference_notes');
      if(mutation){
        const mutationInvocationId=this.invocationId(run,links,continuation);
        this.toolEvent(run,links,mutationInvocationId,mutation.id,mutation.name,mutation.arguments,'tool.call_started','running');
        const kind=mutation.name==='write_research_bank'?'research':'notebook';const stored=this.store.readMemory(kind,run.id,delegate.id);const priorWrites=memoryWrites.filter((write)=>write.kind===kind);const current={...stored,revision:stored.revision+priorWrites.length};const content=normalizeText(String(mutation.arguments.content??''));const codePoints=codePointLength(content);const limit=kind==='research'?run.config.limits.bankCodePoints:run.config.limits.notebookCodePoints;const mutationLimit=phase==='conference'&&kind==='notebook'?3:1;
        const toolResult:ToolResult=priorWrites.length>=mutationLimit||priorWrites.some((write)=>write.content===content)?toolError('duplicate_mutation','The Chair can accept only distinct permitted memory updates in this opportunity.',true):Number(mutation.arguments.expected_revision)!==current.revision?toolError('revision_conflict','The stored revision changed. Read the latest revision before you write again.',true):codePoints>limit?toolError('content_too_large','The submitted content exceeds the allowed size.',false):{ok:true,data:{staged:true,kind,revision:current.revision+1,codePoints}};
        this.toolEvent(run,links,mutationInvocationId,mutation.id,mutation.name,mutation.arguments,toolResult.ok?'tool.call_completed':'tool.call_failed',toolResult.ok?'completed':String(toolResult.error?.code));
        const mutationNode=this.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${mutation.id}:${continuation}`);
        if(mutationNode&&ctx){this.node(ctx,links!.activityId,mutationNode,this.takeOrdinal(ctx,links!.activityId,mutationNode),'artifact_write',toolResult.ok?'completed':'failed','memory write',{kind,revision:current.revision+1,codePoints,ok:toolResult.ok});}
        this.store.updateToolCallResult(run.id,mutation.id,JSON.stringify(toolResult),mutationInvocationId);const contentResult=JSON.stringify(toolResult);messages.push(toolMessage(mutation.id,contentResult));const sessionInfo=this.store.activeSessionInfo(run.id,delegate.id,phase);this.store.saveProviderMessage(`pmsg_tool_${mutationInvocationId}_${mutation.id}`,run.id,sessionInfo?.id??null,mutationInvocationId,1,'tool',contentResult,JSON.stringify(toolMessage(mutation.id,contentResult)),null,null,links.attemptId,links.activityId,'staged',new Date().toISOString());
        if(!toolResult.ok){if(correctionUsed||toolResult.error.retryable===false)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[]};this.providerEvent(run,links,ctx,mutationInvocationId,'provider.retry_scheduled',{reason:'mutation_correction'});correctionUsed=true;continue;}
        // §5.6: the attempt signal gates staging a memory mutation.
        assertActive(ctx?.signal);
        memoryWrites.push({kind,delegateId:delegate.id,content,codePoints});ctx?.stagedWrites.push({kind,delegateId:delegate.id,content,codePoints});this.artifactEvent(run,links,mutationInvocationId,'artifact.write_staged',kind,delegate.id,{revision:current.revision+1,codePoints});if(kind==='research')return {...result,modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites};continue;
      }
      if(!resultData.readOnly)return {...result,modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites};
      const readBatch=result.toolCalls.filter((call)=>conferenceReadTools.has(call.name)).length;
      if(phase==='conference'&&conferenceReads+readBatch>8){const toolResult=toolError('budget_exhausted','The available reading time for this opportunity has ended.',true);const budgetInvocationId=this.invocationId(run,links,continuation);for(const call of result.toolCalls)this.store.updateToolCallResult(run.id,call.id,JSON.stringify(toolResult),budgetInvocationId);const content=JSON.stringify(toolResult);for(const call of result.toolCalls){messages.push(toolMessage(call.id,content));storeToolMessage(this.store,run.id,delegate.id,phase,call.id,content,links);}if(correctionUsed)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[]};this.providerEvent(run,links,ctx,budgetInvocationId,'provider.retry_scheduled',{reason:'budget_exhausted'});correctionUsed=true;continue;}
      conferenceReads+=readBatch;
      sourceReads+=result.toolCalls.filter((call)=>call.name==='search_sources'||call.name==='read_source').length;
      for(const call of result.toolCalls){
        // §5.6: the attempt signal gates each tool execution.
        assertActive(ctx?.signal);
        const invocationId=this.invocationId(run,links,continuation);
        this.toolEvent(run,links,invocationId,call.id,call.name,call.arguments,'tool.call_started','running');
        const toolResult=this.executeReadOnlyTool(run,delegate,call as ToolCallInput,links);
        this.toolEvent(run,links,invocationId,call.id,call.name,call.arguments,toolResult.ok?'tool.call_completed':'tool.call_failed',toolResult.ok?'completed':String(toolResult.error?.code));
        const readKind=call.name==='search_sources'||call.name==='read_source'?'source':call.name==='read_research_bank'?'research':call.name==='read_conference_notes'?'notebook':call.name==='read_transcript'?'transcript':'procedural_state';
        this.artifactEvent(run,links,invocationId,'artifact.read',readKind,delegate.id,{toolName:call.name,ok:toolResult.ok});
        const readNode=this.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if(readNode&&ctx){this.node(ctx,links!.activityId,readNode,this.takeOrdinal(ctx,links!.activityId,readNode),'artifact_read',toolResult.ok?'completed':'failed',readKind,{toolName:call.name,ok:toolResult.ok});}
        this.store.updateToolCallResult(run.id,call.id,JSON.stringify(toolResult),invocationId);
        const content=JSON.stringify(toolResult);
        messages.push(toolMessage(call.id,content));
        const session=this.store.activeSessionInfo(run.id,delegate.id,phase);
        this.store.saveProviderMessage(`pmsg_tool_${invocationId}_${call.id}`,run.id,session?.id??null,invocationId,1,'tool',content,JSON.stringify(toolMessage(call.id,content)),null,null,links.attemptId,links.activityId,'staged',new Date().toISOString());
      }
    }
    return {...this.safeResolution(reason,opportunityId),modelContinuations:maxContinuations,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[],budgetExhausted:true};
  }

  safeResolution(reason:InvocationReason,opportunityId:string):ProviderCallResult{const callFor:Record<InvocationReason,{name:string;arguments:Record<string,unknown>}>={preparation_research:{name:'end_preparation',arguments:{outcome:'complete'}},preparation_finalize:{name:'end_preparation',arguments:{outcome:'complete'}},motion_intent:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},procedural_vote:{name:'cast_vote',arguments:{opportunity_id:opportunityId,ballot_id:'ballot_current',choice:'no'}},floor_intent:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},recognized_speech:{name:'give_speech',arguments:{opportunity_id:opportunityId,text:''}},listen_to_utterance:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'observation_complete'}},formal_point:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},answer_directed_point:{name:'answer_point',arguments:{opportunity_id:opportunityId,point_event_id:'point_current',text:'The Chair records no further response.'}},substream_room_turn:{name:'submit_room_turn',arguments:{opportunity_id:opportunityId,room_id:'room_current',room_actions:[],terminal_action:'yield_room_turn'}},substream_direct_response:{name:'submit_room_turn',arguments:{opportunity_id:opportunityId,room_id:'room_current',room_actions:[],terminal_action:'yield_room_turn'}},substream_document_conflict:{name:'submit_room_turn',arguments:{opportunity_id:opportunityId,room_id:'room_current',room_actions:[],terminal_action:'yield_room_turn'}},cotw_floor_intent:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},cotw_speech:{name:'give_cotw_speech',arguments:{opportunity_id:opportunityId,text:'',references:[]}},cotw_listen:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'observation_complete'}},draft_resolution_presentation:{name:'present_draft_resolution',arguments:{opportunity_id:opportunityId,draft_resolution_id:'res_current',revision:1,text:'',highlighted_clause_ids:[]}},draft_resolution_question:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},draft_resolution_answer:{name:'answer_draft_resolution_question',arguments:{opportunity_id:opportunityId,draft_resolution_id:'res_current',question_id:'q_current',text:'',cited_clause_ids:[]}}};const call=callFor[reason];return{content:'',toolCalls:[{id:`safe_${reason}_${opportunityId}`,name:call.name,arguments:call.arguments}],rawRequest:{},rawResponse:{safeOutcome:true},usage:{inputTokens:0,outputTokens:0}};}

  executeReadOnlyTool(run: RunView, delegate: DelegateView, call: ToolCallInput, links?: ActivityLinks): ToolResult {
    const tools=new DelegateToolExecutor(this.store,run.id,delegate.id,links);
    switch(call.name){
      case 'search_sources': return tools.searchSources({query:String(call.arguments.query),maxResults:Number(call.arguments.max_results)});
      case 'read_source': return tools.readSource({sourceId:String(call.arguments.source_id),chunkIndex:Number(call.arguments.chunk_index)});
      case 'read_research_bank': return tools.readResearchBank();
      case 'read_conference_notes': return tools.readConferenceNotes();
      case 'read_transcript': return tools.readTranscript({anchorEventId:String(call.arguments.anchor_event_id),maxEvents:Number(call.arguments.max_events)});
      case 'inspect_current_state': return tools.inspectCurrentState();
      default: throw new Error(`Tool ${call.name} is not read-only.`);
    }
  }


  constructor(private readonly store: HarnessDatabase, private readonly spine: RuntimeEventService, private readonly provider: ProviderAdapter, private readonly delegateControl: DelegateControlService | undefined = undefined) {
    this.activities = new SqliteActivityRepository(store.db);
  }

  /** §12.1: attempt row, step_attempt.started, scheduled activities, events. */
  openAttempt(run: RunView, plan: ResolutionPlan, opts?: { workerOwner?: string; signal?: AbortSignal }): AttemptContext {
    const workerEpoch = plan.workerEpoch;
    const workerOwner = opts?.workerOwner ?? `test-${this.ids.stepAttemptId(run.id, plan.intendedStepSeq, workerEpoch, plan.retryOrdinal)}`;
    const retryOf = this.latestAttemptId(run.id, plan.intendedStepSeq, workerEpoch);
    const attemptId = this.ids.stepAttemptId(run.id, plan.intendedStepSeq, workerEpoch, plan.retryOrdinal);
    const controller = new AbortController();
    const parent = opts?.signal;
    let removeParentAbort = () => {};
    if (parent) {
      const forward = () => { this.spine.emit({ runId: run.id, eventType: 'step_attempt.cancel_requested', authority: 'observational', visibility: 'system', channel: 'technical', stepAttemptId: attemptId, status: 'cancelling', summary: `Stop requested for step attempt ${plan.intendedStepSeq}.`, payload: { attemptId, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerEpoch } }); controller.abort(STOP_NOW_REASON); };
      if (parent.aborted) forward(); else { parent.addEventListener('abort', forward, { once: true }); removeParentAbort = () => parent.removeEventListener('abort', forward); }
    }
    const context: AttemptContext = { attemptId, runId: run.id, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerOwner, workerEpoch, firstStreamSeq: 0, signal: controller.signal, abort: (reason?: unknown) => { context.abortReason = reason; controller.abort(reason); }, deadlineAt: Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000, stagedWrites: [], dispose: () => removeParentAbort() };
    this.store.transaction(() => {
      // §corrective S1: append the started event FIRST (its streamSeq seeds
      // the attempt row), but publish it only after insertAttempt — the live
      // projection's technical-notice moment FK-references step_attempts and
      // a listener folding the event mid-transaction must find the row.
      const started = this.spine.append({ runId: run.id, eventType: 'step_attempt.started', authority: 'observational', visibility: 'system', channel: 'technical', stepAttemptId: attemptId, status: 'running', summary: `Step attempt ${plan.intendedStepSeq} started.`, payload: { attemptId, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerEpoch, ...(retryOf ? { retryOfAttemptId: retryOf } : {}) } });
      context.firstStreamSeq = started.streamSeq;
      this.store.insertAttempt(attemptId, run.id, retryOf, plan.intendedStepSeq, plan.phaseBefore, plan.resolutionType, 'running', workerOwner, workerEpoch, started.streamSeq, null, started.occurredAt, null, null, sha256Canonical(this.store.state(run.id)), plan.retryOrdinal);
      this.store.setActiveAttempt(run.id, attemptId, workerOwner);
      this.spine.publishStaged(started);
      for (const activity of plan.activities) { this.store.insertActivity(activity.id, run.id, attemptId, null, null, null, activity.opportunityId ?? null, activity.actorId, activity.activityType, activity.triggerType, activity.triggerRef ?? null, 'scheduled', null, null, null, started.streamSeq, null, started.occurredAt, null); this.spine.emit({ runId: run.id, eventType: 'activity.scheduled', authority: 'observational', visibility: 'omniscient', channel: 'ambient', stepAttemptId: attemptId, activityId: activity.id, ...(activity.actorId ? { actorId: activity.actorId } : {}), status: 'scheduled', summary: `${activity.activityType} scheduled.`, payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, ...(activity.triggerRef ? { triggerRef: activity.triggerRef } : {}) } }); }
    });
    this.activityByKey = new Map(plan.activities.map((activity) => [this.activityKey(activity), activity]));
    return context;
  }

  private latestAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | null {
    return this.store.priorAttemptId(runId, intendedStepSeq, workerEpoch) ?? null;
  }

  /** §13: mark the activity running, create root + trigger trace nodes. */
  startActivity(ctx: AttemptContext, activity: PlannedActivity): void {
    this.guard(ctx);
    const started = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.started',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'running',
      summary: `${activity.activityType} started.`,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'running', completedAt: null, startedStreamSeq: started.streamSeq });
    const rootId = this.node(ctx, activity.id, null, 0, 'activity_root', 'running', activity.activityType, {});
    this.node(ctx, activity.id, rootId, 1, 'trigger', 'completed', activity.triggerType, { triggerRef: activity.triggerRef ?? null, opportunityId: activity.opportunityId ?? null });
    this.nextOrdinal.set(activity.id, 2);
  }

  /** A provider-invocation node under the activity root (§3.5). */
  invocationNode(ctx: AttemptContext, activityId: string, label: string, metadata: Record<string, unknown>): string {
    this.guard(ctx);
    const rootId = this.rootNodeId(activityId) ?? null;
    return this.node(ctx, activityId, rootId, this.takeOrdinal(ctx, activityId, rootId), 'provider_invocation', 'running', label, metadata);
  }

  /** A child node under an invocation node (tool call, context delivery...). */
  childNode(ctx: AttemptContext, activityId: string, parentNodeId: string, nodeType: TraceNodeType, label: string, metadata: Record<string, unknown>): string {
    this.guard(ctx);
    return this.node(ctx, activityId, parentNodeId, this.takeOrdinal(ctx, activityId, parentNodeId), nodeType, 'running', label, metadata);
  }

  completeNode(ctx: AttemptContext, nodeId: string, status: TraceNodeStatus, outputRef?: unknown): void {
    const node = this.store.traceNodeById(nodeId);
    if (!node) return;
    const completed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'trace.node_completed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'trace',
      stepAttemptId: ctx.attemptId,
      activityId: node.activity_id,
      traceNodeId: nodeId,
      status,
      payload: { activityId: node.activity_id, nodeId, parentNodeId: node.parent_node_id, nodeType: node.node_type, revision: node.revision, status, label: node.label },
    });
    this.store.completeTraceNode(nodeId, status, completed.occurredAt, outputRef === undefined ? null : JSON.stringify(outputRef));
  }

  /** §13.1 end: completed activity + outcome node + event. */
  completeActivity(ctx: AttemptContext, activity: PlannedActivity, outcome: { type: ActivityOutcomeType; ref?: string | null; summary: string }): void {
    this.guard(ctx);
    const completed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.completed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'completed',
      summary: outcome.summary,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'completed', completedAt: completed.occurredAt, endedStreamSeq: completed.streamSeq, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null, summary: outcome.summary });
    const rootId = this.rootNodeId(activity.id);
    if (rootId) this.completeNode(ctx, rootId, 'completed');
    this.node(ctx, activity.id, rootId ?? null, this.takeOrdinal(ctx, activity.id, rootId ?? null), 'outcome', 'completed', outcome.type, { outcomeRef: outcome.ref ?? null });
  }

  /** Failed activity: failure node + event. */
  failActivity(ctx: AttemptContext, activity: PlannedActivity, error: Error): void {
    const failed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.failed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'failed',
      summary: error.message,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, error: { message: error.message } },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'failed', completedAt: failed.occurredAt, endedStreamSeq: failed.streamSeq, outcomeType: 'failure', outcomeRef: null, summary: error.message });
    // §9.4: open tool/invocation/context nodes are failed, not left running.
    this.settleOpenNodes(ctx, activity.id, 'failed');
    const rootId = this.rootNodeId(activity.id);
    if (rootId) this.completeNode(ctx, rootId, 'failed');
    this.node(ctx, activity.id, rootId ?? null, this.takeOrdinal(ctx, activity.id, rootId ?? null), 'failure', 'failed', 'failure', { message: error.message });
  }

  /** §16.4 stop_now: settle activities as cancelled, mark the attempt cancelled, commit nothing. Traces are preserved (nodes were written per activity). */
  cancelAttempt(ctx: AttemptContext): void {
    const attempt = this.store.attemptStatus(ctx.attemptId);
    if (attempt?.status !== 'running') return;
    const now = new Date().toISOString();
    this.store.cancelAttempt(ctx.attemptId, now);
    // §6.1: abandon staged records BEFORE settling activities, so no
    // abandoned row can be relinked by a racing branch.
    this.store.abandonAttemptRecords(ctx.runId, ctx.attemptId);
    this.store.abandonAttemptInvocations(ctx.runId, ctx.attemptId);
    const open = this.store.openActivities(ctx.attemptId, ['scheduled', 'running', 'waiting']);
    for (const activity of open) {
      // §9.4/§9.6.3: open trace nodes are cancelled with the activity.
      this.settleOpenNodes(ctx, activity.id, 'cancelled');
      this.store.cancelActivity(activity.id, now);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.cancelled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: activity.id,
        ...(activity.actor_id ? { actorId: activity.actor_id } : {}),
        status: 'cancelled',
        summary: `${activity.activity_type} cancelled by stop_now.`,
        payload: { activityId: activity.id, activityType: activity.activity_type, actorId: activity.actor_id, triggerType: activity.trigger_type },
      });
    }
    this.store.clearActiveAttempt(ctx.runId, ctx.attemptId);
    this.emitAbandonedArtifacts(ctx);
    // §6.1: the terminal lifecycle event is emitted LAST, after every
    // staged record is abandoned and every activity is settled.
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.cancelled',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'cancelled',
      summary: `Step attempt ${ctx.intendedStepSeq} cancelled by stop_now.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch },
    });
  }

  /** §7.6/§4: a fenced attempt is abandoned — commit was rejected, the run
   * stays alive, and the current owner continues. Records stay linked. */
  abandonAttempt(ctx: AttemptContext, reason: string): void {
    const now = new Date().toISOString();
    // §9.4/§9.6.4: open trace nodes are abandoned with the attempt.
    for (const activity of this.store.openActivities(ctx.attemptId, ['scheduled','running','waiting'])) this.settleOpenNodes(ctx, activity.id, 'abandoned');
    this.store.abandonAttempt(ctx.attemptId, now);
    this.store.abandonAttemptRecords(ctx.runId, ctx.attemptId);
    this.store.abandonAttemptInvocations(ctx.runId, ctx.attemptId);
    this.store.clearActiveAttempt(ctx.runId, ctx.attemptId);
    this.emitAbandonedArtifacts(ctx);
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.abandoned',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'abandoned',
      summary: `Step attempt ${ctx.intendedStepSeq} abandoned: ${reason}.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch, reason },
    });
  }

  /** §12.6: attempt failed; every open activity failed. Records stay linked for recovery. */
  failAttempt(ctx: AttemptContext, error: Error): void {
    const now = new Date().toISOString();
    this.store.failAttempt(ctx.attemptId, now, JSON.stringify({ message: error.message }));
    // §6.1: abandon staged records BEFORE settling activities, so no
    // abandoned row can be relinked by a racing branch.
    this.store.abandonAttemptRecords(ctx.runId, ctx.attemptId);
    this.store.abandonAttemptInvocations(ctx.runId, ctx.attemptId);
    // §6.1: never-started scheduled activities settle as CANCELLED; only
    // branches that were already running when the attempt failed are failed.
    const scheduled = this.store.openActivities(ctx.attemptId, ['scheduled']);
    for (const row of scheduled) {
      this.store.cancelActivity(row.id, now);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.cancelled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: row.id,
        ...(row.actor_id ? { actorId: row.actor_id } : {}),
        status: 'cancelled',
        summary: `${row.activity_type} cancelled; the attempt failed before it started.`,
        payload: { activityId: row.id, activityType: row.activity_type, actorId: row.actor_id, triggerType: row.trigger_type },
      });
    }
    const open = this.store.openActivities(ctx.attemptId, ['running', 'waiting']);
    for (const row of open) {
      this.settleOpenNodes(ctx, row.id, 'failed');
      this.store.failActivity(row.id, now, error.message);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.failed',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: row.id,
        ...(row.actor_id ? { actorId: row.actor_id } : {}),
        status: 'failed',
        summary: error.message,
        payload: { activityId: row.id, activityType: row.activity_type, actorId: row.actor_id, triggerType: row.trigger_type, error: { message: error.message } },
      });
    }
    this.store.clearActiveAttempt(ctx.runId, ctx.attemptId);
    this.emitAbandonedArtifacts(ctx);
    // §6.1: the terminal lifecycle event is emitted LAST, after every
    // staged record is abandoned and every activity is settled.
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.failed',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'failed',
      summary: error.message,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch, error: { message: error.message } },
    });
  }

  /** System activities that were planned but never started (pure transitions). */
  completeSystemActivities(ctx: AttemptContext, plan: ResolutionPlan): void {
    for (const activity of plan.activities) {
      // §Phase-7: chair-command activities are pure system rulings — planned
      // by the Chair service, never started by a delegate loop.
      if (activity.triggerType !== 'system' && activity.triggerType !== 'context_compaction' && activity.triggerType !== 'chair_command') continue;
      const rowStatus = this.store.activityStatus(activity.id);
      if (rowStatus !== 'scheduled') continue;
      this.startActivity(ctx, activity);
      this.completeActivity(ctx, activity, { type: 'observation', summary: `${activity.activityType} completed.` });
    }
  }

  /** §9.4: every open trace node of an activity reaches a terminal state. */
  private settleOpenNodes(ctx: AttemptContext, activityId: string, status: 'failed' | 'cancelled' | 'abandoned'): void {
    for (const node of this.store.openTraceNodes(activityId)) {
      this.completeNode(ctx, node.id, status, { settled: status });
    }
  }

  /** §8.4: the commit phase begins (observational, before the transaction). */
  emitCommitStarted(runId: string, ctx: AttemptContext): void {
    this.spine.emit({
      runId,
      eventType: 'step_attempt.commit_started',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'committing',
      summary: `Step attempt ${ctx.intendedStepSeq} is committing.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch },
    });
  }

  /** §8.3: staged memory writes of a terminalized attempt are abandoned. */
  private emitAbandonedArtifacts(ctx: AttemptContext): void {
    for (const write of ctx.stagedWrites) {
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'artifact.write_abandoned',
        authority: 'observational',
        visibility: 'system',
        channel: 'technical',
        stepAttemptId: ctx.attemptId,
        status: 'abandoned',
        summary: `${write.kind} write abandoned for ${write.delegateId}.`,
        payload: { kind: write.kind, delegateId: write.delegateId, attemptId: ctx.attemptId, codePoints: write.codePoints },
      });
    }
  }

  /** §7.3: mark a planned activity skipped with a structured reason. */
  skipActivity(ctx: AttemptContext, activity: PlannedActivity, reason: 'procedure_not_applicable' | 'window_disabled' | 'time_expired' | 'actor_unavailable' | 'short_circuited'): void {
    const now = new Date().toISOString();
    this.activities.updateStatus({ activityId: activity.id, status: 'skipped', completedAt: now, endedStreamSeq: null, summary: reason });
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.skipped',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'skipped',
      summary: `${activity.activityType} skipped: ${reason}.`,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, reason },
    });
  }

  private guard(ctx: AttemptContext): void {
    const status = this.activities.attemptState(ctx.attemptId);
    if (status !== 'running') throw new Error(`Attempt ${ctx.attemptId} is ${status ?? 'unknown'}; no further activity writes are allowed.`);
  }

  /** §6.2: invocation identity = run hash + attempt + activity + continuation
   * ordinal + provider-attempt ordinal, so retries and parallel activities
   * can never collide. The run hash matches DeterministicIdGenerator. */
  private invocationId(run: RunView, links: ActivityLinks | undefined, continuation: number, providerAttempt = 1): string {
    const runHash = createHash('sha256').update(run.id).digest('hex').slice(0, 24);
    return `inv_${runHash}_${links?.attemptId ?? 'sat_unknown'}_${links?.activityId ?? 'act_unknown'}_c${continuation}_p${providerAttempt}`;
  }

  /** §8.1: provider lifecycle events carry ids + model + usage, never payloads. */
  private providerEvent(run: RunView, links: ActivityLinks | undefined, ctx: AttemptContext | undefined, invocationId: string, eventType: 'provider.invocation_started' | 'provider.invocation_completed' | 'provider.invocation_failed' | 'provider.invocation_cancelled' | 'provider.retry_scheduled', extra: Record<string, unknown>): void {
    this.spine.emit({
      runId: run.id,
      eventType,
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      ...(links?.attemptId ? { stepAttemptId: links.attemptId } : {}),
      ...(links?.activityId ? { activityId: links.activityId } : {}),
      invocationId,
      status: eventType === 'provider.invocation_failed' ? 'failed' : eventType === 'provider.invocation_cancelled' ? 'cancelled' : eventType === 'provider.invocation_completed' ? 'completed' : eventType === 'provider.retry_scheduled' ? 'scheduled' : 'running',
      summary: `${eventType} for ${invocationId}.`,
      payload: { invocationId, attemptId: links?.attemptId ?? null, activityId: links?.activityId ?? null, providerRequestOrdinal: 1, model: run.config.provider.model, ...extra },
    });
  }

  /** §8.2: tool lifecycle events with the harness id + provider call id metadata. */
  private toolEvent(run: RunView, links: ActivityLinks | undefined, invocationId: string, providerCallId: string, toolName: string, argumentsJson: unknown, eventType: 'tool.call_started' | 'tool.call_completed' | 'tool.call_failed' | 'tool.call_replayed', status: string): void {
    this.spine.emit({
      runId: run.id,
      eventType,
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      ...(links?.attemptId ? { stepAttemptId: links.attemptId } : {}),
      ...(links?.activityId ? { activityId: links.activityId } : {}),
      invocationId,
      status,
      summary: `${toolName} ${eventType.replace('tool.call_', '')}.`,
      payload: { toolCallId: `tool_${invocationId}_${providerCallId}`, providerCallId, invocationId, activityId: links?.activityId ?? null, attemptId: links?.attemptId ?? null, toolName, argumentHash: sha256Canonical(argumentsJson), status },
    });
  }

  /** §8.3: artifact reads and staged writes. */
  private artifactEvent(run: RunView, links: ActivityLinks | undefined, invocationId: string, eventType: 'artifact.read' | 'artifact.write_staged', kind: string, delegateId: string, extra: Record<string, unknown> = {}): void {
    this.spine.emit({
      runId: run.id,
      eventType,
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      ...(links?.attemptId ? { stepAttemptId: links.attemptId } : {}),
      ...(links?.activityId ? { activityId: links.activityId } : {}),
      invocationId,
      status: 'staged',
      summary: `${eventType}: ${kind}.`,
      payload: { kind, delegateId, invocationId, attemptId: links?.attemptId ?? null, activityId: links?.activityId ?? null, ...extra },
    });
  }

  private rootNodeId(activityId: string): string | null {
    return this.store.rootNodeId(activityId);
  }

  private takeOrdinal(ctx: AttemptContext, activityId: string, _parentNodeId: string | null): number {
    // Ordinals are unique per ACTIVITY, not per parent: trace node ids are
    // `trn_<activityId>_<ordinal>` and would collide across parents (the
    // trigger under the root and the first tool under an invocation both
    // take ordinal 1), silently dropping child nodes via INSERT OR IGNORE.
    const key = activityId;
    const next = this.nextOrdinal.get(key) ?? 1;
    this.nextOrdinal.set(key, next + 1);
    return next;
  }

  private node(ctx: AttemptContext, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: TraceNodeType, status: TraceNodeStatus, label: string, metadata: Record<string, unknown>): string {
    const nodeId = this.ids.traceNodeId(activityId, ordinal);
    const added = this.spine.emit({
      runId: ctx.runId,
      eventType: 'trace.node_added',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'trace',
      stepAttemptId: ctx.attemptId,
      activityId,
      traceNodeId: nodeId,
      status,
      summary: label,
      payload: { activityId, nodeId, parentNodeId, nodeType, revision: 1, status, label },
    });
    this.store.insertTraceNode(nodeId, ctx.runId, activityId, parentNodeId, ordinal, nodeType, status, label, label, null, null, JSON.stringify(metadata), added.occurredAt, null);
    return nodeId;
  }
}
