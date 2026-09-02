/**
 * Activity executor (revision directive §5.1, §13) — thin facade over the
 * phase-7 execution services (§12). The facade owns the constructor wiring
 * (including the injected document repository and the two call-time
 * cycle-breaking callbacks) and keeps the FULL public surface: every public
 * method, the exported types, and the `roomContextOverride` field.
 * Behavior and public surface are unchanged from the pre-split module.
 */
import { HarnessDatabase, SqliteActivityRepository, SqliteDocumentRepository } from '../../persistence/src/index.js';
import type { DelegateView, InvocationReason, ParticipationWindowKind, RunView, ToolCallInput, ToolName, ToolResult } from '../../contracts/src/index.js';
import type { TraceNodeStatus, TraceNodeType, ActivityOutcomeType } from '../../domain/src/activity.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';
import type { ActivityOutcome, CommitEffects } from '../../domain/src/resolution-outcome.js';
import { toolsFor } from '../../domain/src/tools.js';
import { reasonForActivityType, windowKindForReason } from '../../domain/src/invocation-registry.js';
import { settleActivities, STOP_NOW_REASON, type ActivitySettlement } from './execution.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/index.js';
import type { ProviderConfigurationService } from './provider-configuration.js';
import type { HybridSourceSearch } from './source-search/hybrid-source-search.js';
import type { ProviderAdapter, ProviderCallResult, ProviderMessage } from '../../providers/src/index.js';
import type { DelegateControlService } from './delegate-control-service.js';
import { AttemptLifecycleService, type AttemptContext } from './execution/attempt-lifecycle.js';
import { ActivityLifecycleService } from './execution/activity-lifecycle.js';
import { TraceLifecycleService } from './execution/trace-lifecycle.js';
import { ProviderInvocationService, type ActivityLinks } from './execution/provider-invocation.js';
import { ToolLoopService, type ToolLoopResult } from './execution/tool-loop.js';
import { MemoryWriteService } from './execution/memory-writes.js';
import { ParticipationExecutionService, isDeferredAnswer, type DeferredAnswer } from './execution/participation-execution.js';
import { PromptContextBuilder, type RoomContextOverride } from './execution/prompt-context.js';

export type { ToolLoopResult } from './execution/tool-loop.js';
export { isDeferredAnswer, type DeferredAnswer } from './execution/participation-execution.js';
export type { AttemptContext } from './execution/attempt-lifecycle.js';
export { STOP_NOW_REASON } from './execution.js';

export class ActivityExecutor {
  /** §audit PERF-03: the engine's shared unmoderated-caucus planning snapshot
   * for the in-flight advance — prompt construction reuses it instead of
   * re-reading the store per invocation. */
  roomContextOverride: RoomContextOverride = null;

  private readonly attempts: AttemptLifecycleService;
  private readonly activities: ActivityLifecycleService;
  private readonly trace: TraceLifecycleService;
  private readonly providerInvocation: ProviderInvocationService;
  private readonly toolLoop: ToolLoopService;
  private readonly memory: MemoryWriteService;
  private readonly participation: ParticipationExecutionService;
  private readonly prompts: PromptContextBuilder;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly provider: ProviderAdapter,
    private readonly delegateControl: DelegateControlService | undefined = undefined,
    extensions?: HarnessExtensionRegistry,
    providerConfig?: ProviderConfigurationService,
    private readonly sourceSearch?: Pick<HybridSourceSearch, 'search'>,
  ) {
    const repo = new SqliteActivityRepository(store.db);
    const documents = new SqliteDocumentRepository(store.db);
    // The attempt↔activity guard cycle is broken by a call-time guard
    // closure: it runs only after every service below is constructed.
    let attempts!: AttemptLifecycleService;
    const guard = (ctx: AttemptContext) => attempts.guard(ctx);
    this.trace = new TraceLifecycleService(store, spine, guard);
    this.activities = new ActivityLifecycleService(store, spine, repo, this.trace, guard);
    attempts = new AttemptLifecycleService(store, spine, repo, this.activities);
    this.attempts = attempts;
    this.memory = new MemoryWriteService(store, spine);
    this.prompts = new PromptContextBuilder(store, documents, () => this.roomContextOverride);
    this.providerInvocation = new ProviderInvocationService(store, spine, provider, this.trace, extensions, providerConfig, this.sourceSearch);
    // The tool-loop↔participation cycle is broken the same way: the loop
    // opens windows through a call-time callback into this service.
    let participation!: ParticipationExecutionService;
    this.toolLoop = new ToolLoopService(
      store,
      delegateControl,
      this.activities,
      (ctx, run, windowKind, opportunityId) => participation.openParticipationWindow(ctx, run, windowKind, opportunityId),
      this.providerInvocation,
      this.trace,
      this.memory,
      this.prompts,
      extensions,
    );
    participation = new ParticipationExecutionService(store, spine, delegateControl, documents, this.activities, this.toolLoop, () => this.roomContextOverride);
    this.participation = participation;
  }

  activityKey(activity: PlannedActivity): string {
    return this.activities.activityKey(activity);
  }

  activityFor(delegateId: string, reason: InvocationReason): PlannedActivity {
    return this.activities.activityFor(delegateId, reason);
  }

  async invoke(run: RunView, delegate: DelegateView, reason: InvocationReason, continuation: number, opportunityId: string, messages: ProviderMessage[], executed: Set<string>, availableToolNames = toolsFor(reason), perRequestTimeoutMs = run.config.provider.timeoutSeconds * 1000, links?: ActivityLinks, ctx?: AttemptContext): Promise<ProviderCallResult> {
    return this.providerInvocation.invoke(run, delegate, reason, continuation, opportunityId, messages, executed, availableToolNames, perRequestTimeoutMs, links, ctx);
  }

  /** §remediation 7.2: the validated submissions consumed by this attempt
   * (deduplicated), to be committed atomically with the step. */
  pendingSubmissionConsumptions(ctx: AttemptContext): NonNullable<CommitEffects['submissionConsumptions']> {
    return this.participation.pendingSubmissionConsumptions(ctx);
  }

  async executePlan(ctx: AttemptContext, plan: ResolutionPlan, run: RunView): Promise<{ outcomes: ActivityOutcome[]; cancelled: boolean; deferred: boolean; windowSettlements: NonNullable<CommitEffects['participationWindowSettlements']> }> {
    const delegates = this.store.delegates(run.id);
    const settlements = await settleActivities(plan.activities, run.config.provider.concurrency, ctx, async (activity) => {
      if (activity.actorId === null) {
        this.activities.startActivity(ctx, activity);
        this.activities.completeActivity(ctx, activity, { type: 'observation', summary: `${activity.activityType} completed.` });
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
        return this.participation.humanControlledOutcome(ctx, run, delegate, activity, reason, opportunityId);
      }
      const result = await this.participation.delegateToolLoop(ctx, run, delegate, reason, opportunityId, pointsEnabled);
      if (isDeferredAnswer(result)) return result;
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
      this.attempts.cancelAttempt(ctx);
      this.participation.settlePlanWindowsDirect(ctx, run, 'cancelled');
      return { outcomes: [], cancelled: true, deferred: false, windowSettlements: [] };
    }
    const rejected = settlements.find((entry): entry is Extract<ActivitySettlement<ActivityOutcome | DeferredAnswer>, { status: 'rejected' }> => entry.status === 'rejected');
    if (rejected) {
      // §remediation 8.1: the step will not commit — cancel its windows so
      // no open window outlives the failed attempt.
      this.participation.settlePlanWindowsDirect(ctx, run, 'cancelled');
      throw rejected.error;
    }
    if (ctx.signal.aborted) {
      this.attempts.cancelAttempt(ctx);
      this.participation.settlePlanWindowsDirect(ctx, run, 'cancelled');
      return { outcomes: [], cancelled: true, deferred: false, windowSettlements: [] };
    }
    // §remediation 7.2: one or more human-controlled delegates have no
    // validated submission — abandon the attempt, keep the windows OPEN,
    // and pause the run until a submission wakes it.
    if (settlements.some((entry) => entry.status === 'fulfilled' && isDeferredAnswer(entry.value))) {
      this.attempts.abandonAttempt(ctx, 'awaiting_delegate_input');
      return { outcomes: [], cancelled: false, deferred: true, windowSettlements: [] };
    }
    const outcomes = settlements.map((entry): ActivityOutcome => {
      if (entry.status !== 'fulfilled') throw new Error(`Unexpected ${entry.status} branch settlement; the attempt cannot commit.`);
      return entry.value as ActivityOutcome;
    });
    // §remediation 8.1: windows settle at the PLAN boundary — atomically
    // with the committing step via CommitEffects, never inside a provider
    // loop's finally.
    const windowSettlements = this.participation.planWindowSettlements(ctx, run, 'settled');
    return { outcomes, cancelled: false, deferred: false, windowSettlements };
  }

  /** §Phase-7: open the durable participation window for a step-kind
   * opportunity (shared by parallel delegates; idempotent). */
  openParticipationWindow(ctx: AttemptContext, run: RunView, windowKind: ParticipationWindowKind, opportunityId: string, requiredDelegateIds?: string[]): string | undefined {
    return this.participation.openParticipationWindow(ctx, run, windowKind, opportunityId, requiredDelegateIds);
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

  /** §remediation 8.1: window settlements for the plan's step — applied
   * atomically WITH the committing step via CommitEffects. */
  planWindowSettlements(ctx: AttemptContext, run: RunView, status: 'settled' | 'cancelled'): NonNullable<CommitEffects['participationWindowSettlements']> {
    return this.participation.planWindowSettlements(ctx, run, status);
  }

  /** §remediation 8.1: cancel a step's windows directly (error/cancel path). */
  settlePlanWindowsDirect(ctx: AttemptContext, run: RunView, status: 'settled' | 'cancelled'): void {
    this.participation.settlePlanWindowsDirect(ctx, run, status);
  }

  /** Window settlements for an explicit kind set (engine-side paths). */
  windowSettlementsForKinds(ctx: AttemptContext, run: RunView, kinds: readonly ParticipationWindowKind[], status: 'settled' | 'cancelled'): NonNullable<CommitEffects['participationWindowSettlements']> {
    return this.participation.windowSettlementsForKinds(ctx, run, kinds, status);
  }

  /** Direct, non-transactional window settlement (error/cancel paths). */
  settleWindowDirect(runId: string, windowId: string, status: 'settled' | 'cancelled'): void {
    this.participation.settleWindowDirect(runId, windowId, status);
  }

  /** §remediation S4: announce windows settled ATOMICALLY with a committing step. */
  announceCommittedWindowSettlements(runId: string, settlements: NonNullable<CommitEffects['participationWindowSettlements']>): void {
    this.participation.announceCommittedWindowSettlements(runId, settlements);
  }

  /** §remediation 7.2: the engine-side (non-plan) delegate answer. */
  async delegateAnswer(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, requiredDelegateIds?: string[]): Promise<ToolLoopResult | DeferredAnswer> {
    return this.participation.delegateAnswer(ctx, run, delegate, reason, opportunityId, requiredDelegateIds);
  }

  async runToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, delegateSignal?: AbortSignal): Promise<ToolLoopResult> {
    return this.toolLoop.runToolLoop(ctx, run, delegate, reason, opportunityId, continuationStart, sourceReadsStart, finalizationStart, pointsEnabled, delegateSignal);
  }

  /** §12.3: conference opportunities run through the durable pause watcher. */
  delegateToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, pointsEnabled = false): Promise<ToolLoopResult | DeferredAnswer> {
    return this.participation.delegateToolLoop(ctx, run, delegate, reason, opportunityId, pointsEnabled);
  }

  async runToolLoopInner(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, links: ActivityLinks, ctx?: AttemptContext): Promise<ToolLoopResult> {
    return this.toolLoop.runToolLoopInner(run, delegate, reason, opportunityId, continuationStart, sourceReadsStart, finalizationStart, pointsEnabled, links, ctx);
  }

  safeResolution(reason: InvocationReason, opportunityId: string): ProviderCallResult {
    return this.toolLoop.safeResolution(reason, opportunityId);
  }

  executeReadOnlyTool(run: RunView, delegate: DelegateView, call: ToolCallInput, links?: ActivityLinks): Promise<ToolResult> {
    return this.providerInvocation.executeReadOnlyTool(run, delegate, call, links);
  }

  /** §12.1: attempt row, step_attempt.started, scheduled activities, events. */
  openAttempt(run: RunView, plan: ResolutionPlan, opts?: { workerOwner?: string; signal?: AbortSignal }): AttemptContext {
    return this.attempts.openAttempt(run, plan, opts);
  }

  /** §13: mark the activity running, create root + trigger trace nodes. */
  startActivity(ctx: AttemptContext, activity: PlannedActivity): void {
    this.activities.startActivity(ctx, activity);
  }

  /** A provider-invocation node under the activity root (§3.5). */
  invocationNode(ctx: AttemptContext, activityId: string, label: string, metadata: Record<string, unknown>): string {
    return this.trace.invocationNode(ctx, activityId, label, metadata);
  }

  /** A child node under an invocation node (tool call, context delivery...). */
  childNode(ctx: AttemptContext, activityId: string, parentNodeId: string, nodeType: TraceNodeType, label: string, metadata: Record<string, unknown>): string {
    return this.trace.childNode(ctx, activityId, parentNodeId, nodeType, label, metadata);
  }

  completeNode(ctx: AttemptContext, nodeId: string, status: TraceNodeStatus, outputRef?: unknown): void {
    this.trace.completeNode(ctx, nodeId, status, outputRef);
  }

  /** §13.1 end: completed activity + outcome node + event. */
  completeActivity(ctx: AttemptContext, activity: PlannedActivity, outcome: { type: ActivityOutcomeType; ref?: string | null; summary: string }): void {
    this.activities.completeActivity(ctx, activity, outcome);
  }

  /** Failed activity: failure node + event. */
  failActivity(ctx: AttemptContext, activity: PlannedActivity, error: Error): void {
    this.activities.failActivity(ctx, activity, error);
  }

  /** §16.4 stop_now: settle activities as cancelled, mark the attempt cancelled, commit nothing. */
  cancelAttempt(ctx: AttemptContext): void {
    this.attempts.cancelAttempt(ctx);
  }

  /** §7.6/§4: a fenced attempt is abandoned — commit was rejected. */
  abandonAttempt(ctx: AttemptContext, reason: string): void {
    this.attempts.abandonAttempt(ctx, reason);
  }

  /** §12.6: attempt failed; every open activity failed. */
  failAttempt(ctx: AttemptContext, error: Error): void {
    this.attempts.failAttempt(ctx, error);
  }

  /** System activities that were planned but never started (pure transitions). */
  completeSystemActivities(ctx: AttemptContext, plan: ResolutionPlan): void {
    this.attempts.completeSystemActivities(ctx, plan);
  }

  /** §8.4: the commit phase begins (observational, before the transaction). */
  emitCommitStarted(runId: string, ctx: AttemptContext): void {
    this.attempts.emitCommitStarted(runId, ctx);
  }

  /** §7.3: mark a planned activity skipped with a structured reason. */
  skipActivity(ctx: AttemptContext, activity: PlannedActivity, reason: 'procedure_not_applicable' | 'window_disabled' | 'time_expired' | 'actor_unavailable' | 'short_circuited' | 'context_exhausted'): void {
    this.activities.skipActivity(ctx, activity, reason);
  }
}
