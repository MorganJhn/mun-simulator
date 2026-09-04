/**
 * §12.5: the tool loop — continuation loop, read budget, correction retry,
 * terminal return, replayed tool calls, safe resolutions, and memory-write
 * staging hooks into MemoryWriteService. Prompt assembly delegates to
 * PromptContextBuilder; the provider round-trip delegates to
 * ProviderInvocationService; trace/artifact events delegate to their
 * owning services. Participation-window opening is injected as a call-time
 * callback to break the tool-loop↔participation construction cycle.
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged.
 */
import { InternalInvariantError } from '../errors.js';
import { HarnessDatabase, SqliteDocumentRepository } from '../../../persistence/src/index.js';
import { TOOL_NAMES, type DelegateView, type InvocationReason, type ParticipationWindowKind, type RunView, type ToolCallInput, type ToolName, type ToolResult } from '../../../contracts/src/index.js';
import { classifyTool, toolsFor, validateToolBatch, toolError } from '../../../domain/src/tools.js';
import type { ProviderCallResult, ProviderMessage } from '../../../providers/src/index.js';
import { assertActive, toExecutionError } from '../execution.js';
import { remainingMs, OpportunityDeadlineExceededError } from '../../../domain/src/cancellation.js';
import { windowKindForReason, isMandatoryInvocation, terminalToolForReason, invocationSpec } from '../../../domain/src/invocation-registry.js';
import type { DelegateControlService } from '../delegate-control-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { ActivityLifecycleService } from './activity-lifecycle.js';
import type { TraceLifecycleService } from './trace-lifecycle.js';
import { assistantMessage, toolMessage, type ActivityLinks, type ProviderInvocationService } from './provider-invocation.js';
import type { HarnessExtensionRegistry } from '../../../extensions/src/index.js';
import { toolCatalogView } from './tool-catalog-view.js';
import type { MemoryWriteService, PendingMemoryWrite } from './memory-writes.js';
import type { StagedExecutionState } from './staged-state.js';
import type { PromptContextBuilder } from './prompt-context.js';
import { DocumentService } from '../document-service.js';
import { positionPaperReplaceOperations } from '../../../domain/src/document-operations.js';
import { sha256Canonical } from '../../../domain/src/canonical-json.js';
import { semanticPreparationConcerns, validatePreparationCompletion } from '../preparation-orchestration.js';
import { delegationHasRight, isToolBlockedForDelegation, toolsAllowedForDelegation } from '../../../domain/src/scenario-policy.js';

export type ToolLoopResult = ProviderCallResult & { modelContinuations: number; sourceReads: number; memoryWrites: PendingMemoryWrite[]; budgetExhausted?: boolean };

const conferenceReadTools = new Set(['read_research_bank', 'read_conference_notes', 'read_direct_notes', 'read_transcript', 'inspect_current_state']);
function readBudgetForReason(reason: string): number {
  if (reason === 'roll_call') return 2;
  if (reason === 'gsl_request') return 2;
  if (reason === 'gsl_speech') return 2;
  return 8;
}
function maxContinuationsForReason(reason: string, phase: string, run: RunView, continuationStart: number, finalizationStart: number): number {
  if (reason === 'roll_call') return 3;
  if (reason === 'gsl_request') return 4;
  if (reason === 'gsl_speech') return 3;
  if (reason === 'preparation_finalize') return Math.max(0, 2 - finalizationStart);
  if (phase === 'preparation') return Math.max(0, run.config.limits.preparationContinuations - continuationStart);
  return run.config.limits.conferenceContinuations;
}

const storeToolMessage = (store: HarnessDatabase, runId: string, delegateId: string, phase: 'preparation' | 'conference', providerCallId: string, content: string, links?: ActivityLinks): void => {
  const sessionInfo = store.activeSessionInfo(runId, delegateId, phase);
  const invocation = links?.invocationId;
  if (!invocation) throw new Error('Tool message provenance requires an invocation id.');
  store.saveProviderMessage(`pmsg_tool_${invocation}_${providerCallId}`, runId, sessionInfo?.id ?? null, invocation, 1, 'tool', content, JSON.stringify(toolMessage(providerCallId, content)), null, null, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString());
};

/** §12.5: the provider/tool continuation loop. */
export class ToolLoopService {
  /** §18: the immutable catalog view derived from the app-owned registry
   * (undefined = core-only). Domain code never touches the runtime. */
  private readonly catalog: import('../../../domain/src/tools.js').ToolCatalogView | undefined;
  constructor(
    private readonly store: HarnessDatabase,
    private readonly delegateControl: DelegateControlService | undefined,
    private readonly activities: ActivityLifecycleService,
    /** §Phase-7: open the durable participation window for an opportunity;
     * wired by the facade to ParticipationExecutionService (breaks the
     * tool-loop↔participation construction cycle). */
    private readonly openWindow: (ctx: AttemptContext, run: RunView, windowKind: ParticipationWindowKind, opportunityId: string) => string | undefined,
    private readonly provider: ProviderInvocationService,
    private readonly trace: TraceLifecycleService,
    private readonly memory: MemoryWriteService,
    private readonly prompts: PromptContextBuilder,
    private readonly extensions?: HarnessExtensionRegistry,
  ) {
    this.catalog = toolCatalogView(this.extensions);
  }

  async runToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, delegateSignal?: AbortSignal): Promise<ToolLoopResult> {
    // §pause: compose the per-delegate pause signal so an operator pause
    // aborts the delegate's in-flight provider call immediately; the
    // composed context carries the same attempt identity for tracing.
    const active: AttemptContext = delegateSignal === undefined ? ctx : { ...ctx, signal: AbortSignal.any([ctx.signal, delegateSignal]) };
    const activity = this.activities.activityFor(delegate.id, reason); const links: ActivityLinks = { attemptId: ctx.attemptId, activityId: activity.id };
    this.activities.startActivity(active, activity);
    // §Phase-7: the loop is a durable human opportunity — one window per
    // opportunity (step-kind), shared by parallel delegates. Settlement
    // happens at the PLAN boundary (§remediation 8.1), never in a finally.
    const windowKind = this.delegateControl ? windowKindForReason(reason) : null;
    if (windowKind) this.openWindow(active, run, windowKind, opportunityId);
    try { const result = await this.runToolLoopInner(run, delegate, reason, opportunityId, continuationStart, sourceReadsStart, finalizationStart, pointsEnabled, links, active); this.activities.completeActivity(active, activity, { type: 'terminal_action', ref: result.toolCalls[0]?.id ?? null, summary: `${reason} completed.` }); if (reason.startsWith('preparation')) this.store.preparation.setDelegateActivity(run.id, delegate.id, 'idle'); return result; } catch (error) { if (reason.startsWith('preparation')) this.store.preparation.setDelegateActivity(run.id, delegate.id, 'idle'); if (toExecutionError(error).kind !== 'cancelled') this.activities.failActivity(active, activity, error instanceof Error ? error : new Error(String(error))); throw error; }
  }

  async runToolLoopInner(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, links: ActivityLinks, ctx?: AttemptContext): Promise<ToolLoopResult> {
    const phase = reason.startsWith('preparation') ? 'preparation' : 'conference';
    const session = this.store.activeSessionInfo(run.id, delegate.id, phase);
    const scenarioAllowedTools = new Set(this.store.scenario(run.id).allowedTools ?? TOOL_NAMES);
    const scenario = this.store.scenario(run.id);
    const extensionTools = (this.extensions?.catalog().tools ?? []).filter((tool) => !tool.id.startsWith('core.tool.') && tool.invocationReasons.includes(reason)).map((tool) => tool.name as ToolName);
    const spec = invocationSpec(reason);
    const reasonTools = toolsFor(reason, pointsEnabled).filter((tool) => scenarioAllowedTools.has(tool));
    let baseTools = toolsAllowedForDelegation(scenario, delegate, [...reasonTools, ...extensionTools], this.catalog);
    if (run.phase === 'substantive_voting' && reason === 'procedural_vote' && delegationHasRight(scenario, delegate, 'substantive_vote') && !baseTools.includes('cast_vote')) baseTools = [...baseTools, 'cast_vote'];
    // Mandatory terminal must remain available even if scenario's allowed_tools predates the tool (e.g., roll_call before extension).
    const mandatoryTerminal = isMandatoryInvocation(reason) ? terminalToolForReason(reason) : null;
    if (mandatoryTerminal && !baseTools.includes(mandatoryTerminal as ToolName)) {
      baseTools = [...baseTools, mandatoryTerminal as ToolName];
    }
    // The turn's terminal tools must survive a stale scenario snapshot
    // (observed live: gsl_request offered only set_draft_resolution_role
    // while the nudge named request_gsl/end_turn — GSL queues stayed empty
    // forever). Re-asserted AFTER the delegation filter so explicit denials
    // and missing rights (observer silence, chair-only tools) still win;
    // only absence from the baked allowlist is overridden. end_turn is the
    // pass option the nudge promises for allowNoAction reasons, but toolsFor
    // never includes it.
    const terminalSurvivors = [spec.primaryTerminalTool, ...(spec.allowNoAction ? ['end_turn' as ToolName] : [])];
    for (const survivor of terminalSurvivors) {
      const name = survivor as ToolName;
      if (name && !baseTools.includes(name) && !isToolBlockedForDelegation(scenario, delegate, name, this.catalog)) baseTools = [...baseTools, name];
    }
    if (!baseTools.length) throw new InternalInvariantError(`Scenario ${run.config.scenarioId} disables every tool for ${reason}.`, 'tool_unavailable');
    const allowedTools = reason === 'preparation_research' && sourceReadsStart >= run.config.limits.sourceReads ? baseTools.filter((tool) => tool !== 'search_sources' && tool !== 'read_source') : baseTools;
    const messages = this.prompts.buildPrompt(run, delegate, reason, opportunityId, session, allowedTools);
    const executed = new Set<string>(session ? this.store.executedProviderCallIds(run.id, session.id) : []); const deadline = ctx?.deadlineAt ?? Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000; let consecutiveToolFailures = 0; let sourceReads = sourceReadsStart; let conferenceReads = 0; let toolsReducedNoticed = false; const memoryWrites: PendingMemoryWrite[] = [];
    const maxContinuations = maxContinuationsForReason(reason, phase, run, continuationStart, finalizationStart);
    for (let localContinuation = 0; localContinuation < maxContinuations; localContinuation += 1) {
      // §5.6: the attempt signal gates every continuation.
      assertActive(ctx?.signal);
      const continuation = continuationStart + localContinuation;
      // §D1/§D2: every tool message in this continuation is provenance-linked
      // to the deterministic invocation-lineage id (never reverse-resolved
      // from the raw provider call id).
      links.invocationId = this.provider.invocationId(run, links, continuation);
      const remaining = remainingMs(deadline); if (remaining <= 0) throw new OpportunityDeadlineExceededError(); let available = reason === 'preparation_research' && sourceReads >= run.config.limits.sourceReads ? baseTools.filter((tool) => tool !== 'search_sources' && tool !== 'read_source') : baseTools; if (phase === 'conference' && conferenceReads >= readBudgetForReason(reason)) available = available.filter((tool) => !conferenceReadTools.has(tool)); if (available.length < baseTools.length && !toolsReducedNoticed) { toolsReducedNoticed = true; messages.push({ role: 'user', content: `Tool availability changed this turn (read budget spent). Remaining tools: ${available.join(', ') || 'none — conclude without further tool calls'}. Do not call any other tool.` }); } let result: ProviderCallResult; if (phase === 'preparation') this.store.preparation.setDelegateActivity(run.id, delegate.id, 'thinking'); try { result = await this.provider.invoke(run, delegate, reason, continuation, opportunityId, messages, executed, available, Math.min(run.config.provider.timeoutSeconds * 1000, remaining), links, ctx); } catch (error) { const failure = error as Error & { code?: string; response?: ProviderCallResult; toolResult?: ToolResult }; if (!failure.response || !failure.toolResult || failure.toolResult.ok) throw error; if (failure.toolResult.error.retryable === false) return { ...this.safeExit(run, delegate, reason, opportunityId, ctx?.staged, memoryWrites, sourceReads), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites }; consecutiveToolFailures += 1; const content = JSON.stringify(failure.toolResult); const correctionPayload = (callId: string, role: 'tool' | 'user', text: string) => JSON.stringify({ role, content: text, ...(role === 'tool' ? { toolCallId: callId } : {}) }); if (failure.response.toolCalls.length) { messages.push(assistantMessage(failure.response)); for (const call of failure.response.toolCalls) messages.push(toolMessage(call.id, content)); } else { messages.push({ role: 'user', content: JSON.stringify(failure.toolResult) }); } const sessionInfo = this.store.activeSessionInfo(run.id, delegate.id, phase); const invocationId = this.provider.invocationId(run, links, continuation); if (failure.response.toolCalls.length) { for (const [index, call] of failure.response.toolCalls.entries()) this.store.saveProviderMessage(`pmsg_correction_${invocationId}_${index}`, run.id, sessionInfo?.id ?? null, invocationId, 1, 'tool', content, correctionPayload(call.id, 'tool', content), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString()); } else this.store.saveProviderMessage(`pmsg_correction_${invocationId}_user`, run.id, sessionInfo?.id ?? null, invocationId, 1, 'user', JSON.stringify(failure.toolResult), correctionPayload('', 'user', JSON.stringify(failure.toolResult)), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString()); const toolName = failure.response.toolCalls[0]?.name ?? 'tool'; const segOrdinal = this.store.preparation.countSegments(run.id, delegate.id, invocationId, 'scheduler'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'scheduler', ordinal: segOrdinal, content: `Tool '${toolName}' correction ${consecutiveToolFailures}/3: ${failure.toolResult.error.message}`, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 }); if (consecutiveToolFailures >= 3) { const reasonMsg = `Tool '${toolName}' failed 3 times: ${failure.toolResult.error.message} -- pausing for operator`; this.store.preparation.setDelegateStatus(run.id, delegate.id, 'blocked_provider', null); const ord2 = this.store.preparation.countSegments(run.id, delegate.id, invocationId, 'lifecycle'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'lifecycle', ordinal: ord2, content: reasonMsg, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 }); const ord3 = this.store.preparation.countSegments(run.id, delegate.id, invocationId, 'scheduler'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'scheduler', ordinal: ord3, content: reasonMsg, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 }); return { ...this.safeExit(run, delegate, reason, opportunityId, ctx?.staged, memoryWrites, sourceReads), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites }; } this.provider.providerEvent(run, links, ctx, invocationId, 'provider.retry_scheduled', { reason: 'correction_required' }); continue; }
      // §Phase H (§48): the assistant tool-call message is pushed EXACTLY
      // ONCE per provider round-trip. The replay branch below only appends
      // the replayed TOOL RESULTS — never a second assistant message
      // (canonical outbound order: assistant(tool_calls), tool result 1,
      // tool result 2, ..., next assistant continuation).
      if (phase === 'preparation') this.store.preparation.setDelegateActivity(run.id, delegate.id, 'executing');
      messages.push(assistantMessage(result));
      const replayed = result.toolCalls.filter((call) => executed.has(call.id));
      if (replayed.length) { if (replayed.length !== result.toolCalls.length) throw new InternalInvariantError('A replayed tool call cannot be combined with a new call.', 'duplicate_tool_call');  for (const call of replayed) { const saved = this.store.toolCallResult(run.id, call.id); if (!saved) throw new Error('The original tool result is unavailable.'); messages.push(toolMessage(call.id, saved)); storeToolMessage(this.store, run.id, delegate.id, phase, call.id, saved, links); const replayedInvocation = this.store.toolCallInvocationId(run.id, call.id) ?? this.provider.invocationId(run, links, continuation); this.trace.toolEvent(run, links, replayedInvocation, call.id, call.name, call.arguments, 'tool.call_replayed', 'replayed'); const replayedNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`); if (replayedNode && ctx) this.trace.completeNode(ctx, replayedNode, 'completed', { replayed: true }); } continue; }
      const validation = validateToolBatch(result.toolCalls as ToolCallInput[], reason, continuation, executed, available, this.catalog);
      if (!validation.ok) throw Object.assign(new Error(validation.error.message), { code: validation.error.code });
      for (const call of result.toolCalls) executed.add(call.id);
      // §7: ONE batch executor for every assistant tool_calls batch. It
      // classifies each call from canonical metadata (classifyTool — never
      // a hand-maintained name list), executes calls in PROVIDER order with
      // the correct side-effect semantics, answers every call with exactly
      // one tool message, and returns flags the loop maps to its control
      // flow (correction retry, research terminal, terminal outcomes).
      const batch = await this.executeBatch({
        run, delegate, phase, reason, opportunityId, continuation, links, ctx, messages,
        calls: result.toolCalls, sourceReads, conferenceReads, consecutiveToolFailures, localContinuation, maxContinuations, memoryWrites, validation,
      });
      sourceReads = batch.sourceReads;
      conferenceReads = batch.conferenceReads;
      // §transcript invariant: N provider calls in the assistant message
      // must produce exactly N tool results before the loop continues —
      // never rely on the next provider rejection to detect a malformed
      // history.
      if (batch.answered.length !== result.toolCalls.length) throw new InternalInvariantError(`The batch executor answered ${batch.answered.length} of ${result.toolCalls.length} calls.`, 'unanswered_tool_call');
      if (batch.terminal) {
        if (batch.terminalState === 'safe') return { ...this.safeExit(run, delegate, reason, opportunityId, ctx?.staged, memoryWrites, sourceReads), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites };
        if (batch.terminalState === 'retry') { consecutiveToolFailures += 1; if (consecutiveToolFailures >= 3) { const tName = result.toolCalls[0]?.name ?? 'tool'; const taskLabel = (run as unknown as { config?: unknown }) ? (this.store.preparation.overview(run.id).delegates.find((d) => d.delegateId === delegate.id)?.currentTask ?? reason) : reason; const specific = `terminal retry exhausted`; const reasonMsg = `Delegate ${delegate.country} — ${String(taskLabel)}: tool '${tName}' blocked after 3/3 failures (${specific}) — operator action required (nudge / extend_budget / accept_incomplete)`; this.store.preparation.setDelegateStatus(run.id, delegate.id, 'blocked_provider', null); const invId = this.provider.invocationId(run, links, continuation); const o1 = this.store.preparation.countSegments(run.id, delegate.id, invId, 'scheduler'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId: invId, channel: 'scheduler', ordinal: o1, content: reasonMsg, status: 'failed', relativeStartMs: 0, relativeEndMs: 0 }); const o2 = this.store.preparation.countSegments(run.id, delegate.id, invId, 'lifecycle'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId: invId, channel: 'lifecycle', ordinal: o2, content: reasonMsg, status: 'failed', relativeStartMs: 0, relativeEndMs: 0 }); return { ...this.safeExit(run, delegate, reason, opportunityId, ctx?.staged, memoryWrites, sourceReads), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites }; } const tName2 = result.toolCalls[0]?.name ?? 'tool'; const invId2 = this.provider.invocationId(run, links, continuation); const ord2 = this.store.preparation.countSegments(run.id, delegate.id, invId2, 'scheduler'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId: invId2, channel: 'scheduler', ordinal: ord2, content: `Delegate ${delegate.country} — ${String(this.store.preparation.overview(run.id).delegates.find((d) => d.delegateId === delegate.id)?.currentTask ?? reason)}: tool '${tName2}' failed ${consecutiveToolFailures}/3 (terminal) — feedback sent, retrying`, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 }); this.provider.providerEvent(run, links, ctx, invId2, 'provider.retry_scheduled', { reason: 'tool_correction' }); continue; }
        if (batch.terminalState === 'budget_exhausted') return { ...result, modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites, budgetExhausted: true };
        // 'valid': the terminal call was answered; the round reducer executes it.
        return { ...result, modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites };
      }
      // §research terminal: staging the research bank fixes the round's
      // content — but only after EVERY call of the batch was answered, and
      // not when a sibling failed (the model must get the retry).
      if (batch.researchStaged && !batch.retryRequired) return { ...result, modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites };
      if (batch.retryRequired) {
        consecutiveToolFailures += 1;
        const tName = result.toolCalls[0]?.name ?? 'tool'; const taskLabel = String(this.store.preparation.overview(run.id).delegates.find((d) => d.delegateId === delegate.id)?.currentTask ?? reason); const lastError = (() => { try { const last = result.toolCalls[0]; return last ? `${last.name}: ${JSON.stringify(last.arguments).slice(0,80)}` : 'tool validation failed'; } catch { return 'tool failed'; } })();
        if (consecutiveToolFailures >= 3) { const reasonMsg = `Delegate ${delegate.country} — ${taskLabel}: tool '${tName}' blocked after 3/3 failures (${lastError}) — operator action required (nudge / extend_budget / accept_incomplete)`; this.store.preparation.setDelegateStatus(run.id, delegate.id, 'blocked_provider', null); const invId = this.provider.invocationId(run, links, continuation); const o1 = this.store.preparation.countSegments(run.id, delegate.id, invId, 'scheduler'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId: invId, channel: 'scheduler', ordinal: o1, content: reasonMsg, status: 'failed', relativeStartMs: 0, relativeEndMs: 0 }); const o2 = this.store.preparation.countSegments(run.id, delegate.id, invId, 'lifecycle'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId: invId, channel: 'lifecycle', ordinal: o2, content: reasonMsg, status: 'failed', relativeStartMs: 0, relativeEndMs: 0 }); return { ...this.safeExit(run, delegate, reason, opportunityId, ctx?.staged, memoryWrites, sourceReads), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites }; }
        const invId = this.provider.invocationId(run, links, continuation); const ord = this.store.preparation.countSegments(run.id, delegate.id, invId, 'scheduler'); this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId: invId, channel: 'scheduler', ordinal: ord, content: `Delegate ${delegate.country} — ${taskLabel}: tool '${tName}' failed ${consecutiveToolFailures}/3 (${lastError}) — feedback sent, retrying`, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 }); this.provider.providerEvent(run, links, ctx, invId, 'provider.retry_scheduled', { reason: 'tool_correction' });
      } else {
        consecutiveToolFailures = 0;
      }
      continue;
    }
    // §prep: staged memory writes survive every settlement — the model was
    // told they are staged (revision N), so a safe/budget end must not make
    // them evaporate; dropping them forced delegates to redo the same work
    // until their allowance ran out (observed live: notes staged at revision
    // 1 vanished, end_preparation kept rejecting, delegate ended incomplete).
    // §73: the allowance-exhausted end ALSO re-validates completion — a
    // delegate that finished every artifact but kept making successful
    // calls until the continuation allowance ran out was force-closed as
    // incomplete (observed live: research rev 5, paper rev 5, notes rev 2,
    // status still incomplete_budget_exhausted).
    const allowanceExit = this.safeExit(run, delegate, reason, opportunityId, ctx?.staged, memoryWrites, sourceReads);
    const summary = this.store.preparation.overview(run.id).delegates.find((item) => item.delegateId === delegate.id);
    const tokenExhausted = summary ? summary.generatedTokensUsed >= summary.generatedTokenBudget : false;
    return { ...allowanceExit, modelContinuations: maxContinuations, sourceReads: sourceReads - sourceReadsStart, memoryWrites, ...(allowanceExit.rawResponse.safeOutcome === false || !tokenExhausted ? {} : { budgetExhausted: true }) };
  }

  /** §7: the batch executor. Classifies every call from canonical metadata
   * and executes in provider order. Returns the answered call ids (the
   * transcript invariant is asserted by the caller), the flags the loop
   * needs, and the mutated counters. */
  private async executeBatch(input: {
    run: RunView; delegate: DelegateView; phase: 'preparation' | 'conference'; reason: InvocationReason; opportunityId: string;
    continuation: number; links: ActivityLinks; ctx: AttemptContext | undefined; messages: ProviderMessage[];
    calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    sourceReads: number; conferenceReads: number; consecutiveToolFailures: number; localContinuation: number; maxContinuations: number;
    memoryWrites: PendingMemoryWrite[];
    validation: ToolResult;
  }): Promise<{
    answered: string[];
    terminal: boolean;
    terminalState: 'valid' | 'retry' | 'safe' | 'budget_exhausted';
    safeResolution?: ProviderCallResult | undefined;
    retryRequired: boolean;
    researchStaged: boolean;
    sourceReads: number;
    conferenceReads: number;
  }> {
    const { run, delegate, phase, reason, opportunityId, continuation, links, ctx, messages, calls, sourceReads, conferenceReads, consecutiveToolFailures, localContinuation, maxContinuations, memoryWrites, validation } = input;
    const outcome = { answered: [] as string[], terminal: false, terminalState: 'valid' as 'valid' | 'retry' | 'safe' | 'budget_exhausted', retryRequired: false, researchStaged: false, sourceReads, conferenceReads, safeResolution: undefined as ProviderCallResult | undefined };
    // §7: when a failed write abandons the batch at a terminal safe settle,
    // every later sibling still receives a tool result — the transcript
    // invariant (N provider calls → N tool results) must hold even on the
    // safe path, exactly like the end_preparation rejection which answers
    // the whole batch with the terminal result.
    const settleRemainingSiblings = (failedCall: (typeof calls)[number], contentResult: string, mutationInvocationId: string) => {
      const index = calls.indexOf(failedCall);
      for (const sibling of calls.slice(index + 1)) {
        this.store.updateToolCallResult(run.id, sibling.id, contentResult, mutationInvocationId);
        messages.push(toolMessage(sibling.id, contentResult));
        storeToolMessage(this.store, run.id, delegate.id, phase, sibling.id, contentResult, links);
        outcome.answered.push(sibling.id);
      }
    };
    // §read budget: one precheck per batch — when the batch's reads would
    // exceed the eight-read allowance, every read call is answered with a
    // targeted budget_exhausted result and the non-read calls still run.
    const readClassCalls = calls.filter((call) => classifyTool(call.name, this.catalog) === 'read');
    const hasCoreWrites = calls.some((call) => classifyTool(call.name, this.catalog) === 'write' && TOOL_NAMES.includes(call.name as ToolName));
    const hasExtensions = calls.some((call) => classifyTool(call.name, this.catalog) === 'external' || (classifyTool(call.name, this.catalog) === 'write' && !TOOL_NAMES.includes(call.name as ToolName)));
    const readBudgetExhausted = phase === 'conference' && conferenceReads + readClassCalls.length > readBudgetForReason(reason);
    if (readBudgetExhausted) {
      const budgetInvocationId = this.provider.invocationId(run, links, continuation);
      const toolResult = toolError('budget_exhausted', 'The available reading time for this opportunity has ended.', true);
      for (const call of readClassCalls) {
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), budgetInvocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        outcome.answered.push(call.id);
      }
      this.provider.providerEvent(run, links, ctx, budgetInvocationId, 'provider.retry_scheduled', { reason: 'budget_exhausted' });
      // §7: the batch-level retry semantics match the legacy branches — a
      // pure-read or extension-mixed batch retries; a mutation-mixed batch
      // still runs its mutations and continues without a retry flag.
      if (hasExtensions || !hasCoreWrites) outcome.retryRequired = true;
    }
    for (const call of calls) {
      if (outcome.answered.includes(call.id)) continue;
      // §roll-call/gsl: handle new core tools before generic classification.
      // These are write-like delegate/chair actions that mutate via
      // RollCall/GSL repositories and must be recorded as tool results.
      if (['submit_roll_call','request_gsl','cancel_gsl_request','give_gsl_speech','approve_gsl','remove_gsl','recognize_gsl_speaker','close_roll_call'].includes(call.name)) {
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        let toolResult: ToolResult;
        try {
          if (call.name === 'submit_roll_call') {
            const attendance_type_id = String((call.arguments as Record<string, unknown>).attendance_type_id ?? '');
            const scenario = this.store.scenario(run.id);
            const type = scenario.procedure.rollCall?.attendanceTypes?.find((t) => t.id === attendance_type_id);
            if (!type) throw Object.assign(new Error(`Invalid attendance type ${attendance_type_id}`), { code: 'invalid_arguments' });
            const branch = this.store.timelines.activeBranch(run.id);
            const instanceId = branch ? (this.store.timelines.activeScheduledSession(run.id, branch.id)?.id ?? null) : null;
            const existing = this.store.rollCall.getOpenForRun(run.id, instanceId);
            let sessId = existing?.id as string | undefined;
            if (!sessId) {
              const stepId = `${run.id}_step_${String(run.stepSeq + 1).padStart(6, '0')}`;
              sessId = this.store.rollCall.createSession(run.id, instanceId, stepId);
            }
            const stepId = `${run.id}_step_${String(run.stepSeq + 1).padStart(6, '0')}`;
            this.store.rollCall.addResponse(sessId, delegate.id, attendance_type_id, stepId);
            toolResult = { ok: true, data: { attendance_type_id, staged: true } };
          } else if (call.name === 'request_gsl') {
            const branch = this.store.timelines.activeBranch(run.id);
            const instance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id) : undefined;
            if (!instance) throw Object.assign(new Error('No scheduled session for GSL'), { code: 'invalid_arguments' });
            const runView = this.store.getRun(run.id);
            const stepId = `${run.id}_step_${String(runView!.stepSeq + 1).padStart(6, '0')}`;
            const existingQ = this.store.gsl.getQueue(run.id, instance.id);
            let qId = existingQ?.id as string | undefined;
            if (!qId) qId = this.store.gsl.createQueue(run.id, instance.id, stepId);
            this.store.gsl.request(qId, delegate.id, stepId);
            toolResult = { ok: true, data: { queueId: qId, delegateId: delegate.id } };
          } else if (call.name === 'cancel_gsl_request') {
            const branch = this.store.timelines.activeBranch(run.id);
            const instance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id) : undefined;
            if (!instance) throw Object.assign(new Error('No GSL queue'), { code: 'invalid_arguments' });
            const q = this.store.gsl.getQueue(run.id, instance.id);
            if (q) {
              this.store.db.prepare("UPDATE gsl_entries SET status='removed' WHERE queue_id=? AND delegate_id=?").run((q as unknown as { id: string }).id, delegate.id);
            }
            toolResult = { ok: true, data: { cancelled: true } };
          } else if (call.name === 'give_gsl_speech') {
            const text = String((call.arguments as Record<string, unknown>).text ?? '');
            if (!text.trim()) throw Object.assign(new Error('Speech text required'), { code: 'invalid_arguments' });
            const branch = this.store.timelines.activeBranch(run.id);
            const instance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id) : undefined;
            if (!instance) throw Object.assign(new Error('No GSL queue'), { code: 'invalid_arguments' });
            const q = this.store.gsl.getQueue(run.id, instance.id) as unknown as { id: string } | undefined;
            if (q) {
              const entries = this.store.gsl.listEntries(q.id) as Array<{ id: string; delegate_id: string; status: string }>;
              const entry = entries.find((e) => e.delegate_id === delegate.id && e.status === 'approved');
              if (entry) this.store.gsl.setSpoken(entry.id, `${run.id}_step_${String(run.stepSeq + 1).padStart(6, '0')}`);
            }
            toolResult = { ok: true, data: { spoken: true } };
          } else if (call.name === 'approve_gsl') {
            const targetDelegateId = String((call.arguments as Record<string, unknown>).delegate_id ?? '');
            const position = (call.arguments as Record<string, unknown>).position !== undefined ? Number((call.arguments as Record<string, unknown>).position) : undefined;
            const branch = this.store.timelines.activeBranch(run.id);
            const instance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id) : undefined;
            if (!instance) throw Object.assign(new Error('No GSL queue'), { code: 'invalid_arguments' });
            const q = this.store.gsl.getQueue(run.id, instance.id) as unknown as { id: string } | undefined;
            if (!q) throw Object.assign(new Error('No GSL queue'), { code: 'invalid_arguments' });
            const entries = this.store.gsl.listEntries(q.id) as Array<{ id: string; delegate_id: string; status: string; position: number | null }>;
            const entry = entries.find((e) => e.delegate_id === targetDelegateId);
            if (!entry) throw Object.assign(new Error('GSL entry not found'), { code: 'invalid_arguments' });
            const pos = position ?? (Math.max(0, ...entries.filter((e) => e.status === 'approved').map((e) => e.position ?? 0)) + 1);
            this.store.gsl.approve(entry.id, pos, `${run.id}_step_${String(run.stepSeq + 1).padStart(6, '0')}`);
            toolResult = { ok: true, data: { delegateId: targetDelegateId, position: pos } };
          } else if (call.name === 'remove_gsl') {
            const targetDelegateId = String((call.arguments as Record<string, unknown>).delegate_id ?? '');
            const branch = this.store.timelines.activeBranch(run.id);
            const instance = branch ? this.store.timelines.activeScheduledSession(run.id, branch.id) : undefined;
            if (instance) {
              const q = this.store.gsl.getQueue(run.id, instance.id) as unknown as { id: string } | undefined;
              if (q) this.store.db.prepare("UPDATE gsl_entries SET status='removed' WHERE queue_id=? AND delegate_id=?").run(q.id, targetDelegateId);
            }
            toolResult = { ok: true, data: { removed: true } };
          } else if (call.name === 'recognize_gsl_speaker') {
            const targetDelegateId = String((call.arguments as Record<string, unknown>).delegate_id ?? '');
            toolResult = { ok: true, data: { recognized: targetDelegateId } };
          } else if (call.name === 'close_roll_call') {
            const branch = this.store.timelines.activeBranch(run.id);
            const instanceId = branch ? (this.store.timelines.activeScheduledSession(run.id, branch.id)?.id ?? null) : null;
            const sess = this.store.rollCall.getOpenForRun(run.id, instanceId);
            if (!sess) throw Object.assign(new Error('No open roll call'), { code: 'invalid_arguments' });
            this.store.rollCall.closeSession(String((sess as unknown as { id: string }).id), `${run.id}_step_${String(run.stepSeq + 1).padStart(6, '0')}`);
            toolResult = { ok: true, data: { closed: true } };
          } else {
            toolResult = { ok: true, data: {} };
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const code = (error as { code?: string }).code ?? 'invalid_arguments';
          toolResult = toolError(code as ToolResult extends { ok:false; error:{code:infer C}} ? C : never, msg, true);
        }
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : String((toolResult as Extract<ToolResult,{ok:false}>).error.code));
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        outcome.answered.push(call.id);
        if (!toolResult.ok) outcome.retryRequired = true;
        // §gsl-speech-terminal: give_gsl_speech is the registry's TERMINAL
        // tool for reason gsl_speech — the loop must return the answer as
        // the invocation result (like generic terminal calls), otherwise
        // the provider is re-asked until the continuation budget burns and
        // the safe resolution ('', no speech) replaces the real speech.
        if (call.name === 'give_gsl_speech' && toolResult.ok) {
          outcome.terminal = true;
          outcome.terminalState = 'valid';
          return outcome;
        }
        continue;
      }
      // §abstain enforcement: present_and_voting cannot abstain in substantive voting.
      if (call.name === 'cast_vote' && String((call.arguments as Record<string, unknown>).choice) === 'abstain' && run.phase === 'substantive_voting') {
        const choice = String((call.arguments as Record<string, unknown>).choice);
        if (choice === 'abstain') {
          try {
            const scenario = this.store.scenario(run.id);
            // find attendance type for this delegate
            const rows = this.store.db.prepare("SELECT r.attendance_type_id FROM roll_call_responses r JOIN roll_call_sessions s ON s.id=r.roll_call_session_id WHERE r.delegate_id=? AND s.run_id=? ORDER BY r.created_at DESC LIMIT 1").get(delegate.id, run.id) as { attendance_type_id: string } | undefined;
            const typeId = rows?.attendance_type_id;
            if (typeId) {
              const type = scenario.procedure.rollCall?.attendanceTypes?.find((t) => t.id === typeId);
              if (type && !type.canAbstain) {
                const invocationId = this.provider.invocationId(run, links, continuation);
                this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_failed', 'abstain_not_allowed');
                const toolResult = toolError('invalid_arguments' as never, 'abstain_not_allowed: Present and voting cannot abstain', true);
                // override message to contain code
                (toolResult as Extract<ToolResult,{ok:false}>).error.message = 'abstain_not_allowed';
                this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
                const content = JSON.stringify(toolResult);
                messages.push(toolMessage(call.id, content));
                storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
                outcome.answered.push(call.id);
                outcome.retryRequired = true;
                continue;
              }
            }
          } catch {}
        }
      }
      // §5.6/§7: the attempt signal gates every tool execution.
      assertActive(ctx?.signal);
      const klass = classifyTool(call.name, this.catalog);
      // §18: extension tools may declare sideEffect 'read' (the bundled
      // web_search does). They must execute through the extension handler —
      // the core read-only executor knows only core tools and throws
      // "Tool X is not read-only." for anything else, which previously
      // failed the whole run mid-preparation.
      // Core tools are also present in the registry catalog (ids prefixed
      // core.tool.) but have no extension handler — they must keep the core
      // read executor below.
      const extensionReadEntry = this.extensions?.toolByName(call.name);
      const isExtensionRead = extensionReadEntry !== undefined && !extensionReadEntry.manifest.id.startsWith('core.tool.');
      if (klass === 'read' && isExtensionRead) {
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        const toolResult = await this.provider.executeExtensionTool(run, delegate, reason, call as ToolCallInput, ctx?.signal ?? new AbortController().signal);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : toolResult.error.code);
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        outcome.answered.push(call.id);
        // An extension read still consumes the conference reading allowance.
        outcome.conferenceReads += 1;
        if (!toolResult.ok) outcome.retryRequired = true;
        continue;
      }
      if (klass === 'read') {
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        const toolResult = await this.provider.executeReadOnlyTool(run, delegate, call as ToolCallInput, links, ctx?.staged ? ctx.staged.memoryWritesFor(delegate.id) : memoryWrites);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : String(toolResult.error?.code));
        const readKind = call.name === 'search_sources' || call.name === 'read_source' ? 'source' : call.name === 'read_research_bank' ? 'research' : call.name === 'read_conference_notes' ? 'notebook' : call.name === 'read_direct_notes' ? 'direct_notes' : call.name === 'read_transcript' ? 'transcript' : 'procedural_state';
        this.memory.artifactEvent(run, links, invocationId, 'artifact.read', readKind, delegate.id, { toolName: call.name, ok: toolResult.ok });
        const readNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if (readNode && ctx) { this.trace.node(ctx, links.activityId, readNode, this.trace.takeOrdinal(ctx, links.activityId, readNode), 'artifact_read', toolResult.ok ? 'completed' : 'failed', readKind, { toolName: call.name, ok: toolResult.ok }); }
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        if (call.name === 'search_sources' || call.name === 'read_source') outcome.sourceReads += 1;
        outcome.conferenceReads += 1;
        outcome.answered.push(call.id);
        continue;
      }
      if (klass === 'external') {
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        const toolResult = await this.provider.executeExtensionTool(run, delegate, reason, call as ToolCallInput, ctx?.signal ?? new AbortController().signal);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : toolResult.error.code);
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        outcome.answered.push(call.id);
        if (!toolResult.ok) outcome.retryRequired = true;
        continue;
      }
      if (klass === 'write' && !TOOL_NAMES.includes(call.name as ToolName)) {
        // §7: extension writes participate in the SAME batch protocol —
        // never a separate extension branch.
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        const toolResult = await this.provider.executeExtensionTool(run, delegate, reason, call as ToolCallInput, ctx?.signal ?? new AbortController().signal);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : toolResult.error.code);
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        outcome.answered.push(call.id);
        if (!toolResult.ok) outcome.retryRequired = true;
        continue;
      }
      if (klass === 'write') {
        const mutationInvocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, mutationInvocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        if (call.name === 'write_position_paper') {
          let toolResult: ToolResult;
          try {
            if (!ctx) throw new Error('Position-paper writes require an active preparation attempt.');
            const service = new DocumentService(this.store, new SqliteDocumentRepository(this.store.db));
            const existing = service.listVisible(run.id, delegate.id, true).find((document) => document.documentType === 'position_paper' && document.ownerDelegateId === delegate.id);
            const expectedRevision = Number(call.arguments.expected_revision);
            const title = String(call.arguments.title ?? '').trim();
            const topic = String(call.arguments.topic ?? '').trim();
            const clauses = [
              ...(call.arguments.preambulatory_clauses as string[]).map((text) => ({ section: 'preambulatory' as const, text: String(text).trim() })),
              ...(call.arguments.operative_clauses as string[]).map((text) => ({ section: 'operative' as const, text: String(text).trim() })),
            ];
            // §one paper write per round: the domain constraint is
            // evaluated against the STAGED VIEW (a staged create counts
            // directly; a staged revision of the delegate's existing paper
            // counts too — expected_revision still matches the committed
            // revision, so the invisible second update would otherwise
            // hard-fail the attempt commit).
            if (ctx.staged.hasPositionPaperWrite(delegate.id) || (existing !== undefined && ctx.staged.hasStagedRevisionFor(existing.id))) throw Object.assign(new Error('Only one position-paper write is accepted per preparation round.'), { code: 'duplicate_mutation' });
            if (!existing) {
              if (expectedRevision !== 0) throw Object.assign(new Error('The position paper has not been created; expected_revision must be 0.'), { code: 'revision_conflict' });
              const content = {
                title, topic,
                preambulatoryClauses: clauses.filter((clause) => clause.section === 'preambulatory').map((clause, index) => ({ id: `pp_${delegate.id}_p_${index + 1}`, kind: 'preambulatory' as const, orderKey: String(index + 1).padStart(6, '0'), text: clause.text, revision: 0, subclauses: [] })),
                operativeClauses: clauses.filter((clause) => clause.section === 'operative').map((clause, index) => ({ id: `pp_${delegate.id}_o_${index + 1}`, kind: 'operative' as const, orderKey: String(index + 1).padStart(6, '0'), text: clause.text, revision: 0, subclauses: [] })),
              };
              // §9: the document id comes from the durable run identity
              // sequence — parallel writers in the same attempt each get a
              // distinct reservation inside the committing transaction.
              const proposal = service.createDocument({ runId: run.id, delegateId: delegate.id, documentType: 'position_paper', title, topic, context: 'preparation', content });
              ctx.staged.applyDocumentCreate(proposal.effects);
              ctx.stagedEvents.push(...proposal.events);
              toolResult = { ok: true, data: { staged: true, documentId: proposal.effects.documentCreates?.[0]?.id, revision: 0 } };
            } else {
              if (expectedRevision !== existing.currentRevision) throw Object.assign(new Error(`The position paper is at revision ${existing.currentRevision}.`), { code: 'revision_conflict' });
              const current = service.getRevision(run.id, existing.id, existing.currentRevision);
              if (!current) throw new Error('The current position-paper revision is unavailable.');
              const operations = positionPaperReplaceOperations(current.content, { title, topic, clauses }, existing.id, existing.currentRevision);
              if (!operations.length) toolResult = { ok: true, data: { staged: false, documentId: existing.id, revision: existing.currentRevision, unchanged: true } };
              else {
                const proposal = service.settleAndStageDocumentOperations({ runId: run.id, delegateId: delegate.id, documentId: existing.id, opportunityId, rationale: 'Agent preparation position-paper revision', operations, context: 'preparation', controllerType: 'delegate', attemptId: links.attemptId, activityId: links.activityId, invocationId: mutationInvocationId });
                ctx.staged.applyDocumentRevision(proposal.effects);
                ctx.stagedEvents.push(...proposal.events);
                toolResult = { ok: true, data: { staged: true, documentId: existing.id, revision: existing.currentRevision + 1 } };
              }
            }
          } catch (error) {
            toolResult = toolError(String((error as { code?: string }).code ?? 'invalid_arguments') as 'invalid_arguments', error instanceof Error ? error.message : String(error), true);
          }
          this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), mutationInvocationId);
          const contentResult = JSON.stringify(toolResult); messages.push(toolMessage(call.id, contentResult)); storeToolMessage(this.store, run.id, delegate.id, phase, call.id, contentResult, links);
          outcome.answered.push(call.id);
          if (!toolResult.ok) {
            // §7: a per-call write conflict fails THAT call; the batch keeps
            // running so every sibling still gets its result. A second
            // failure (or a non-retryable one) abandons the batch with the
            // safe resolution, exactly like the legacy branches.
            if (toolResult.error.retryable === false) { outcome.terminal = true; outcome.terminalState = 'safe'; outcome.safeResolution = this.safeResolution(reason, opportunityId); settleRemainingSiblings(call, contentResult, mutationInvocationId); return outcome; }
            this.provider.providerEvent(run, links, ctx, mutationInvocationId, 'provider.retry_scheduled', { reason: 'mutation_correction' });
            outcome.retryRequired = true;
          }
          continue;
        }
        if (call.name === 'set_draft_resolution_role') {
          let toolResult: ToolResult;
          try {
            if (!ctx) throw new Error('Draft-resolution role changes require an active resolution attempt.');
            const proposed = new DocumentService(this.store, new SqliteDocumentRepository(this.store.db)).setRoles({ runId: run.id, documentId: String(call.arguments.draft_resolution_id), delegateId: delegate.id, role: String(call.arguments.role) as 'sponsor'|'signatory', action: String(call.arguments.action) as 'add'|'remove' });
            ctx.staged.applyRoleChange(proposed.effects);
            ctx.stagedEvents.push(...proposed.events);
            toolResult = { ok: true, data: { documentId: String(call.arguments.draft_resolution_id), role: call.arguments.role, action: call.arguments.action } };
          } catch (error) {
            toolResult = toolError('procedure_invalid', error instanceof Error ? error.message : String(error), true);
          }
          this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), mutationInvocationId);
          const contentResult = JSON.stringify(toolResult); messages.push(toolMessage(call.id, contentResult)); storeToolMessage(this.store, run.id, delegate.id, phase, call.id, contentResult, links);
          outcome.answered.push(call.id);
          if (!toolResult.ok) {
            if (toolResult.error.retryable === false) { outcome.terminal = true; outcome.terminalState = 'safe'; outcome.safeResolution = this.safeResolution(reason, opportunityId); settleRemainingSiblings(call, contentResult, mutationInvocationId); return outcome; }
            this.provider.providerEvent(run, links, ctx, mutationInvocationId, 'provider.retry_scheduled', { reason: 'mutation_correction' });
            outcome.retryRequired = true;
          }
          continue;
        }
        const { toolResult, kind, revision, content, codePoints, alreadyPending } = this.memory.evaluateMutation(run, delegate.id, phase, call, ctx?.staged, memoryWrites);
        this.trace.toolEvent(run, links, mutationInvocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : String(toolResult.error?.code));
        const mutationNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if (mutationNode && ctx) { this.trace.node(ctx, links.activityId, mutationNode, this.trace.takeOrdinal(ctx, links.activityId, mutationNode), 'artifact_write', toolResult.ok ? 'completed' : 'failed', 'memory write', { kind, revision, codePoints, ok: toolResult.ok }); }
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), mutationInvocationId); const contentResult = JSON.stringify(toolResult); messages.push(toolMessage(call.id, contentResult)); const sessionInfo = this.store.activeSessionInfo(run.id, delegate.id, phase); this.store.saveProviderMessage(`pmsg_tool_${mutationInvocationId}_${call.id}`, run.id, sessionInfo?.id ?? null, mutationInvocationId, 1, 'tool', contentResult, JSON.stringify(toolMessage(call.id, contentResult)), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString());
        outcome.answered.push(call.id);
        if (!toolResult.ok) {
          if (toolResult.error.retryable === false) { outcome.terminal = true; outcome.terminalState = 'safe'; outcome.safeResolution = this.safeResolution(reason, opportunityId); settleRemainingSiblings(call, contentResult, mutationInvocationId); return outcome; }
          this.provider.providerEvent(run, links, ctx, mutationInvocationId, 'provider.retry_scheduled', { reason: 'mutation_correction' });
          outcome.retryRequired = true;
          continue;
        }
        // §73: an identical write against the delegate's OWN pending
        // staged write is confirmed, not re-staged — re-staging would
        // double-count the revision math and re-trip the dedupe.
        if (alreadyPending) continue;
        // §5.6: the attempt signal gates staging a memory mutation.
        assertActive(ctx?.signal);
        memoryWrites.push({ kind, delegateId: delegate.id, content, codePoints }); ctx?.staged.applyMemoryWrite({ kind, delegateId: delegate.id, content, codePoints });
        this.memory.artifactEvent(run, links, mutationInvocationId, 'artifact.write_staged', kind, delegate.id, { revision, codePoints });
        if (kind === 'research') outcome.researchStaged = true;
        continue;
      }
      // §7: terminal action. A terminal call stands alone (validated), so
      // this is the last call of the batch.
      outcome.terminal = true;
      if (!TOOL_NAMES.includes(call.name as ToolName)) {
        // §7: extension terminal tools participate in the SAME batch
        // protocol as the core terminal tools.
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        const toolResult = await this.provider.executeExtensionTool(run, delegate, reason, call as ToolCallInput, ctx?.signal ?? new AbortController().signal);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : toolResult.error.code);
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links);
        messages.push(toolMessage(call.id, content));
        const terminalNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if (terminalNode && ctx) this.trace.completeNode(ctx, terminalNode, toolResult.ok ? 'completed' : 'failed', { terminal: true });
        outcome.answered.push(call.id);
        if (!toolResult.ok && toolResult.error.retryable && localContinuation + 1 < maxContinuations) { outcome.terminalState = 'retry'; return outcome; }
        if (!toolResult.ok) { outcome.terminalState = 'safe'; outcome.safeResolution = this.safeResolution(reason, opportunityId); return outcome; }
        outcome.terminalState = 'valid';
        return outcome;
      }
      if (phase === 'preparation' && call.name === 'end_preparation') {
        const completion = this.assessPreparationCompletion(run, delegate, ctx?.staged, memoryWrites, outcome.sourceReads);
        if (!completion.ready) {
          for (const finding of completion.findings) this.store.preparation.recordFinding({ runId: run.id, delegateId: delegate.id, ...finding });
          const summary = this.store.preparation.overview(run.id).delegates.find((item) => item.delegateId === delegate.id);
          const exhausted = summary !== undefined && summary.generatedTokensUsed >= summary.generatedTokenBudget;
          this.store.preparation.setDelegateStatus(run.id, delegate.id, exhausted ? 'incomplete_budget_exhausted' : 'validation_flagged', 'final_readiness');
          const correction = toolError('invalid_arguments', `Preparation is incomplete: ${completion.findings.map((finding) => finding.message).join(' ')}`, !exhausted);
          const content = JSON.stringify(correction);
          for (const batchCall of calls) { this.store.updateToolCallResult(run.id, batchCall.id, content, links.invocationId!); storeToolMessage(this.store, run.id, delegate.id, phase, batchCall.id, content, links); messages.push(toolMessage(batchCall.id, content)); }
          outcome.answered.push(...calls.map((batchCall) => batchCall.id));
          outcome.terminalState = exhausted ? 'budget_exhausted' : 'retry';
          return outcome;
        }
        this.store.preparation.setDelegateStatus(run.id, delegate.id, 'coverage_met', 'final_readiness');
      }
      // §note-exchange: the send_direct_note result is EXECUTED by the
      // note_passing reducer, not by the loop — the delegate's conversation
      // must still receive a real confirmation (message id, recipient) instead
      // of the generic validation echo. The id derivation matches the reducer
      // (sha256 of runId + committing step + sender + recipient + call id).
      let content = JSON.stringify(validation);
      if (reason === 'note_passing' && call.name === 'send_direct_note') {
        const recipientId = String(call.arguments.recipient_delegate_id ?? '');
        const messageId = `note_${sha256Canonical({ runId: run.id, stepSeq: run.stepSeq + 1, senderId: delegate.id, recipientId, callId: call.id }).slice(0, 24)}`;
        content = JSON.stringify({ ok: true, data: { messageId, recipientDelegateId: recipientId, subject: typeof call.arguments.subject === 'string' ? call.arguments.subject : null, staged: true } });
      }
      for (const batchCall of calls) { storeToolMessage(this.store, run.id, delegate.id, phase, batchCall.id, content, links); messages.push(toolMessage(batchCall.id, content)); const terminalNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${batchCall.id}:${continuation}`); if (terminalNode && ctx) this.trace.completeNode(ctx, terminalNode, 'completed', { terminal: true }); }
      outcome.answered.push(...calls.map((batchCall) => batchCall.id));
      outcome.terminalState = 'valid';
      return outcome;
    }
    return outcome;
  }

  /** §73: completion assessment shared by the end_preparation terminal
   * and the safe exits. Reads merge this opportunity's pending staged
   * writes, exactly like the model was told (staged revision N counts
   * toward the effective revision). */
  private assessPreparationCompletion(run: RunView, delegate: DelegateView, staged: StagedExecutionState | undefined, fallbackWrites: PendingMemoryWrite[], sourceReads: number): { ready: boolean; findings: ReturnType<typeof validatePreparationCompletion>['findings'] } {
    const storedResearch = this.store.readMemory('research', run.id, delegate.id);
    const storedNotebook = this.store.readMemory('notebook', run.id, delegate.id);
    const delegateWrites = staged?.memoryWritesFor(delegate.id) ?? fallbackWrites;
    const researchWrites = delegateWrites.filter((write) => write.kind === 'research');
    const notebookWrites = delegateWrites.filter((write) => write.kind === 'notebook');
    const research = researchWrites.at(-1) ?? storedResearch;
    const notebook = notebookWrites.at(-1) ?? storedNotebook;
    const documentService = new DocumentService(this.store, new SqliteDocumentRepository(this.store.db));
    const paper = documentService.listVisible(run.id, delegate.id, true).find((document) => document.documentType === 'position_paper' && document.ownerDelegateId === delegate.id);
    const paperRevision = paper ? documentService.getRevision(run.id, paper.id, paper.currentRevision) : undefined;
    const stagedPaper = staged?.stagedPaperFor(delegate.id);
    const paperContent = stagedPaper?.content ?? paperRevision?.content;
    const semanticConcerns = semanticPreparationConcerns({
      research: research.content,
      notes: notebook.content,
      positionPaper: paperContent ? {
        title: paperContent.title,
        topic: paperContent.topic,
        clauses: [...paperContent.preambulatoryClauses.map((clause) => clause.text), ...paperContent.operativeClauses.map((clause) => clause.text)],
      } : null,
    });
    const completion = validatePreparationCompletion({
      researchRevision: storedResearch.revision + researchWrites.length,
      researchCodePoints: research.codePoints,
      positionPaperRevision: stagedPaper ? 0 : paper?.currentRevision ?? null,
      positionPaperClauseCount: (paperContent?.preambulatoryClauses.length ?? 0) + (paperContent?.operativeClauses.length ?? 0),
      notebookRevision: storedNotebook.revision + notebookWrites.length,
      notebookCodePoints: notebook.codePoints,
      sourceReads,
      semanticConcerns,
    });
    return { ready: completion.ready, findings: completion.findings };
  }

  /** §prep-verify: synthesize the safe-exit terminal result. A preparation
   * opportunity that ends WITHOUT the delegate's own end_preparation call
   * (format-failure cap, non-retryable write failure, or allowance edge) is
   * NEVER a completion — the delegate is still working, so it is flagged on
   * final_readiness and the engine grants fresh revision allowances
   * (bounded by the session-context ceiling and the generated-token budget)
   * until it verifies or the review hold opens. The synthesized
   * end_preparation always carries safeOutcome=true so the reducer records
   * an unverified round instead of a delegate_closed. (Previously a
   * delegate whose artifacts happened to pass validation was auto-closed
   * 'ready' here even though it never verified — observed live: two
   * delegates marked complete with zero end_preparation calls.) */
  private safeExit(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, _staged: StagedExecutionState | undefined, _memoryWrites: PendingMemoryWrite[], _sourceReads: number): ProviderCallResult {
    const result = this.safeResolution(reason, opportunityId);
    if (!reason.startsWith('preparation')) return result;
    this.store.preparation.setDelegateStatus(run.id, delegate.id, 'validation_flagged', 'final_readiness');
    result.rawResponse.safeOutcome = true;
    return result;
  }

  safeResolution(reason: InvocationReason, opportunityId: string): ProviderCallResult {
    const callFor: Record<InvocationReason, { name: string; arguments: Record<string, unknown> }> = {
      preparation_research: { name: 'end_preparation', arguments: { outcome: 'complete' } },
      preparation_finalize: { name: 'end_preparation', arguments: { outcome: 'complete' } },
      note_passing: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      backroom_diplomacy: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      crisis_response: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      motion_intent: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      procedural_vote: { name: 'cast_vote', arguments: { opportunity_id: opportunityId, ballot_id: 'ballot_current', choice: 'no' } },
      floor_intent: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      recognized_speech: { name: 'give_speech', arguments: { opportunity_id: opportunityId, text: '' } },
      listen_to_utterance: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'observation_complete' } },
      formal_point: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      answer_directed_point: { name: 'answer_point', arguments: { opportunity_id: opportunityId, point_event_id: 'point_current', text: 'The Chair records no further response.' } },
      substream_room_turn: { name: 'submit_room_turn', arguments: { opportunity_id: opportunityId, room_id: 'room_current', room_actions: [], terminal_action: 'yield_room_turn' } },
      substream_direct_response: { name: 'submit_room_turn', arguments: { opportunity_id: opportunityId, room_id: 'room_current', room_actions: [], terminal_action: 'yield_room_turn' } },
      substream_document_conflict: { name: 'submit_room_turn', arguments: { opportunity_id: opportunityId, room_id: 'room_current', room_actions: [], terminal_action: 'yield_room_turn' } },
      cotw_floor_intent: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      cotw_speech: { name: 'give_cotw_speech', arguments: { opportunity_id: opportunityId, text: '', references: [] } },
      cotw_listen: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'observation_complete' } },
      draft_resolution_presentation: { name: 'present_draft_resolution', arguments: { opportunity_id: opportunityId, draft_resolution_id: 'res_current', revision: 1, text: '', highlighted_clause_ids: [] } },
      draft_resolution_question: { name: 'end_turn', arguments: { opportunity_id: opportunityId, outcome: 'no_action' } },
      draft_resolution_answer: { name: 'answer_draft_resolution_question', arguments: { opportunity_id: opportunityId, draft_resolution_id: 'res_current', question_id: 'q_current', text: '', cited_clause_ids: [] } },
      roll_call: { name: 'submit_roll_call', arguments: { opportunity_id: opportunityId, attendance_type_id: 'present' } },
      gsl_request: { name: 'request_gsl', arguments: { opportunity_id: opportunityId } },
      gsl_speech: { name: 'give_gsl_speech', arguments: { opportunity_id: opportunityId, text: '' } },
    };
    const call = callFor[reason];
    return { content: '', toolCalls: [{ id: `safe_${reason}_${opportunityId}`, name: call.name, arguments: call.arguments }], rawRequest: {}, rawResponse: { safeOutcome: true }, usage: { inputTokens: 0, outputTokens: 0 } };
  }
}
