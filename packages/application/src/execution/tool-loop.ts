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
import { HarnessDatabase } from '../../../persistence/src/index.js';
import { TOOL_NAMES, type DelegateView, type InvocationReason, type ParticipationWindowKind, type RunView, type ToolCallInput, type ToolResult } from '../../../contracts/src/index.js';
import { toolsFor, validateToolBatch, toolError } from '../../../domain/src/tools.js';
import type { ProviderCallResult } from '../../../providers/src/index.js';
import { assertActive, toExecutionError } from '../execution.js';
import { remainingMs, OpportunityDeadlineExceededError } from '../../../domain/src/cancellation.js';
import { windowKindForReason } from '../../../domain/src/invocation-registry.js';
import type { DelegateControlService } from '../delegate-control-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { ActivityLifecycleService } from './activity-lifecycle.js';
import type { TraceLifecycleService } from './trace-lifecycle.js';
import { assistantMessage, toolMessage, type ActivityLinks, type ProviderInvocationService } from './provider-invocation.js';
import type { MemoryWriteService, PendingMemoryWrite } from './memory-writes.js';
import type { PromptContextBuilder } from './prompt-context.js';

export type ToolLoopResult = ProviderCallResult & { modelContinuations: number; sourceReads: number; memoryWrites: PendingMemoryWrite[]; budgetExhausted?: boolean };

const conferenceReadTools = new Set(['read_research_bank', 'read_conference_notes', 'read_direct_notes', 'read_transcript', 'inspect_current_state']);

const storeToolMessage = (store: HarnessDatabase, runId: string, delegateId: string, phase: 'preparation' | 'conference', providerCallId: string, content: string, links?: ActivityLinks): void => {
  const sessionInfo = store.activeSessionInfo(runId, delegateId, phase);
  const invocation = links?.invocationId;
  if (!invocation) throw new Error('Tool message provenance requires an invocation id.');
  store.saveProviderMessage(`pmsg_tool_${invocation}_${providerCallId}`, runId, sessionInfo?.id ?? null, invocation, 1, 'tool', content, JSON.stringify(toolMessage(providerCallId, content)), null, null, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString());
};

/** §12.5: the provider/tool continuation loop. */
export class ToolLoopService {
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
  ) {}

  async runToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false): Promise<ToolLoopResult> {
    const activity = this.activities.activityFor(delegate.id, reason); const links: ActivityLinks = { attemptId: ctx.attemptId, activityId: activity.id };
    this.activities.startActivity(ctx, activity);
    // §Phase-7: the loop is a durable human opportunity — one window per
    // opportunity (step-kind), shared by parallel delegates. Settlement
    // happens at the PLAN boundary (§remediation 8.1), never in a finally.
    const windowKind = this.delegateControl ? windowKindForReason(reason) : null;
    if (windowKind) this.openWindow(ctx, run, windowKind, opportunityId);
    try { const result = await this.runToolLoopInner(run, delegate, reason, opportunityId, continuationStart, sourceReadsStart, finalizationStart, pointsEnabled, links, ctx); this.activities.completeActivity(ctx, activity, { type: 'terminal_action', ref: result.toolCalls[0]?.id ?? null, summary: `${reason} completed.` }); return result; } catch (error) { if (toExecutionError(error).kind !== 'cancelled') this.activities.failActivity(ctx, activity, error instanceof Error ? error : new Error(String(error))); throw error; }
  }

  async runToolLoopInner(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, links: ActivityLinks, ctx?: AttemptContext): Promise<ToolLoopResult> {
    const phase = reason.startsWith('preparation') ? 'preparation' : 'conference';
    const session = this.store.activeSessionInfo(run.id, delegate.id, phase);
    const scenarioAllowedTools = new Set(this.store.scenario(run.id).allowedTools ?? TOOL_NAMES);
    const baseTools = toolsFor(reason, pointsEnabled).filter((tool) => scenarioAllowedTools.has(tool));
    if (!baseTools.length) throw new InternalInvariantError(`Scenario ${run.config.scenarioId} disables every tool for ${reason}.`, 'tool_unavailable');
    const allowedTools = reason === 'preparation_research' && sourceReadsStart >= run.config.limits.sourceReads ? baseTools.filter((tool) => tool !== 'search_sources' && tool !== 'read_source') : baseTools;
    const messages = this.prompts.buildPrompt(run, delegate, reason, opportunityId, session, allowedTools);
    const executed = new Set<string>(session ? this.store.executedProviderCallIds(run.id, session.id) : []); const deadline = ctx?.deadlineAt ?? Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000; let correctionUsed = false; let sourceReads = sourceReadsStart; let conferenceReads = 0; const memoryWrites: PendingMemoryWrite[] = [];
    const maxContinuations = reason === 'preparation_finalize' ? Math.max(0, 2 - finalizationStart) : phase === 'preparation' ? Math.max(0, run.config.limits.preparationContinuations - continuationStart) : run.config.limits.conferenceContinuations;
    for (let localContinuation = 0; localContinuation < maxContinuations; localContinuation += 1) {
      // §5.6: the attempt signal gates every continuation.
      assertActive(ctx?.signal);
      const continuation = continuationStart + localContinuation;
      // §D1/§D2: every tool message in this continuation is provenance-linked
      // to the deterministic invocation-lineage id (never reverse-resolved
      // from the raw provider call id).
      links.invocationId = this.provider.invocationId(run, links, continuation);
      const remaining = remainingMs(deadline); if (remaining <= 0) throw new OpportunityDeadlineExceededError(); let available = reason === 'preparation_research' && sourceReads >= run.config.limits.sourceReads ? baseTools.filter((tool) => tool !== 'search_sources' && tool !== 'read_source') : baseTools; if (phase === 'conference' && conferenceReads >= 8) available = available.filter((tool) => !conferenceReadTools.has(tool)); let result: ProviderCallResult; try { result = await this.provider.invoke(run, delegate, reason, continuation, opportunityId, messages, executed, available, Math.min(run.config.provider.timeoutSeconds * 1000, remaining), links, ctx); } catch (error) { const failure = error as Error & { code?: string; response?: ProviderCallResult; toolResult?: ToolResult }; if (!failure.response || !failure.toolResult || failure.toolResult.ok) throw error; if (correctionUsed || failure.toolResult.error.retryable === false) return { ...this.safeResolution(reason, opportunityId), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites: [] }; correctionUsed = true; const content = JSON.stringify(failure.toolResult); const correctionPayload = (callId: string, role: 'tool' | 'user', text: string) => JSON.stringify({ role, content: text, ...(role === 'tool' ? { toolCallId: callId } : {}) }); if (failure.response.toolCalls.length) { messages.push(assistantMessage(failure.response)); for (const call of failure.response.toolCalls) messages.push(toolMessage(call.id, content)); } else { messages.push({ role: 'user', content: JSON.stringify(failure.toolResult) }); } const sessionInfo = this.store.activeSessionInfo(run.id, delegate.id, phase); const invocationId = this.provider.invocationId(run, links, continuation); if (failure.response.toolCalls.length) { for (const [index, call] of failure.response.toolCalls.entries()) this.store.saveProviderMessage(`pmsg_correction_${invocationId}_${index}`, run.id, sessionInfo?.id ?? null, invocationId, 1, 'tool', content, correctionPayload(call.id, 'tool', content), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString()); } else this.store.saveProviderMessage(`pmsg_correction_${invocationId}_user`, run.id, sessionInfo?.id ?? null, invocationId, 1, 'user', JSON.stringify(failure.toolResult), correctionPayload('', 'user', JSON.stringify(failure.toolResult)), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString()); this.provider.providerEvent(run, links, ctx, invocationId, 'provider.retry_scheduled', { reason: 'correction_required' }); continue; }
      // §Phase H (§48): the assistant tool-call message is pushed EXACTLY
      // ONCE per provider round-trip. The replay branch below only appends
      // the replayed TOOL RESULTS — never a second assistant message
      // (canonical outbound order: assistant(tool_calls), tool result 1,
      // tool result 2, ..., next assistant continuation).
      messages.push(assistantMessage(result));
      const replayed = result.toolCalls.filter((call) => executed.has(call.id));
      if (replayed.length) { if (replayed.length !== result.toolCalls.length) throw new InternalInvariantError('A replayed tool call cannot be combined with a new call.', 'duplicate_tool_call');  for (const call of replayed) { const saved = this.store.toolCallResult(run.id, call.id); if (!saved) throw new Error('The original tool result is unavailable.'); messages.push(toolMessage(call.id, saved)); storeToolMessage(this.store, run.id, delegate.id, phase, call.id, saved, links); const replayedInvocation = this.store.toolCallInvocationId(run.id, call.id) ?? this.provider.invocationId(run, links, continuation); this.trace.toolEvent(run, links, replayedInvocation, call.id, call.name, call.arguments, 'tool.call_replayed', 'replayed'); const replayedNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`); if (replayedNode && ctx) this.trace.completeNode(ctx, replayedNode, 'completed', { replayed: true }); } continue; }
      const validation = validateToolBatch(result.toolCalls as ToolCallInput[], reason, continuation, executed, available);
      if (!validation.ok) throw Object.assign(new Error(validation.error.message), { code: validation.error.code });
      for (const call of result.toolCalls) executed.add(call.id);
      const resultData = validation.data as { readOnly: boolean; terminal: boolean };
      if (resultData.terminal) { const content = JSON.stringify(validation); for (const call of result.toolCalls) { storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links); messages.push(toolMessage(call.id, content)); const terminalNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`); if (terminalNode && ctx) this.trace.completeNode(ctx, terminalNode, 'completed', { terminal: true }); } return { ...result, modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites }; }
      const mutation = result.toolCalls.find((call) => call.name === 'write_research_bank' || call.name === 'write_conference_notes');
      if (mutation) {
        const mutationInvocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, mutationInvocationId, mutation.id, mutation.name, mutation.arguments, 'tool.call_started', 'running');
        const { toolResult, kind, revision, content, codePoints } = this.memory.evaluateMutation(run, delegate.id, phase, mutation, memoryWrites);
        this.trace.toolEvent(run, links, mutationInvocationId, mutation.id, mutation.name, mutation.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : String(toolResult.error?.code));
        const mutationNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${mutation.id}:${continuation}`);
        if (mutationNode && ctx) { this.trace.node(ctx, links.activityId, mutationNode, this.trace.takeOrdinal(ctx, links.activityId, mutationNode), 'artifact_write', toolResult.ok ? 'completed' : 'failed', 'memory write', { kind, revision, codePoints, ok: toolResult.ok }); }
        this.store.updateToolCallResult(run.id, mutation.id, JSON.stringify(toolResult), mutationInvocationId); const contentResult = JSON.stringify(toolResult); messages.push(toolMessage(mutation.id, contentResult)); const sessionInfo = this.store.activeSessionInfo(run.id, delegate.id, phase); this.store.saveProviderMessage(`pmsg_tool_${mutationInvocationId}_${mutation.id}`, run.id, sessionInfo?.id ?? null, mutationInvocationId, 1, 'tool', contentResult, JSON.stringify(toolMessage(mutation.id, contentResult)), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString());
        if (!toolResult.ok) { if (correctionUsed || toolResult.error.retryable === false) return { ...this.safeResolution(reason, opportunityId), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites: [] }; this.provider.providerEvent(run, links, ctx, mutationInvocationId, 'provider.retry_scheduled', { reason: 'mutation_correction' }); correctionUsed = true; continue; }
        // §5.6: the attempt signal gates staging a memory mutation.
        assertActive(ctx?.signal);
        memoryWrites.push({ kind, delegateId: delegate.id, content, codePoints }); ctx?.stagedWrites.push({ kind, delegateId: delegate.id, content, codePoints });
        this.memory.artifactEvent(run, links, mutationInvocationId, 'artifact.write_staged', kind, delegate.id, { revision, codePoints }); if (kind === 'research') return { ...result, modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites }; continue;
      }
      if (!resultData.readOnly) return { ...result, modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites };
      const readBatch = result.toolCalls.filter((call) => conferenceReadTools.has(call.name)).length;
      if (phase === 'conference' && conferenceReads + readBatch > 8) { const toolResult = toolError('budget_exhausted', 'The available reading time for this opportunity has ended.', true); const budgetInvocationId = this.provider.invocationId(run, links, continuation); for (const call of result.toolCalls) this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), budgetInvocationId); const content = JSON.stringify(toolResult); for (const call of result.toolCalls) { messages.push(toolMessage(call.id, content)); storeToolMessage(this.store, run.id, delegate.id, phase, call.id, content, links); } if (correctionUsed) return { ...this.safeResolution(reason, opportunityId), modelContinuations: localContinuation + 1, sourceReads: sourceReads - sourceReadsStart, memoryWrites: [] }; this.provider.providerEvent(run, links, ctx, budgetInvocationId, 'provider.retry_scheduled', { reason: 'budget_exhausted' }); correctionUsed = true; continue; }
      conferenceReads += readBatch;
      sourceReads += result.toolCalls.filter((call) => call.name === 'search_sources' || call.name === 'read_source').length;
      for (const call of result.toolCalls) {
        // §5.6: the attempt signal gates each tool execution.
        assertActive(ctx?.signal);
        const invocationId = this.provider.invocationId(run, links, continuation);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, 'tool.call_started', 'running');
        const toolResult = this.provider.executeReadOnlyTool(run, delegate, call as ToolCallInput, links);
        this.trace.toolEvent(run, links, invocationId, call.id, call.name, call.arguments, toolResult.ok ? 'tool.call_completed' : 'tool.call_failed', toolResult.ok ? 'completed' : String(toolResult.error?.code));
        const readKind = call.name === 'search_sources' || call.name === 'read_source' ? 'source' : call.name === 'read_research_bank' ? 'research' : call.name === 'read_conference_notes' ? 'notebook' : call.name === 'read_direct_notes' ? 'direct_notes' : call.name === 'read_transcript' ? 'transcript' : 'procedural_state';
        this.memory.artifactEvent(run, links, invocationId, 'artifact.read', readKind, delegate.id, { toolName: call.name, ok: toolResult.ok });
        const readNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if (readNode && ctx) { this.trace.node(ctx, links.activityId, readNode, this.trace.takeOrdinal(ctx, links.activityId, readNode), 'artifact_read', toolResult.ok ? 'completed' : 'failed', readKind, { toolName: call.name, ok: toolResult.ok }); }
        this.store.updateToolCallResult(run.id, call.id, JSON.stringify(toolResult), invocationId);
        const content = JSON.stringify(toolResult);
        messages.push(toolMessage(call.id, content));
        const session = this.store.activeSessionInfo(run.id, delegate.id, phase);
        this.store.saveProviderMessage(`pmsg_tool_${invocationId}_${call.id}`, run.id, session?.id ?? null, invocationId, 1, 'tool', content, JSON.stringify(toolMessage(call.id, content)), null, null, links.attemptId, links.activityId, 'staged', new Date().toISOString());
      }
    }
    return { ...this.safeResolution(reason, opportunityId), modelContinuations: maxContinuations, sourceReads: sourceReads - sourceReadsStart, memoryWrites: [], budgetExhausted: true };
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
      draft_resolution_answer: { name: 'answer_draft_resolution_question', arguments: { opportunity_id: opportunityId, draft_resolution_id: 'res_current', question_id: 'q_current', text: '', cited_clause_ids: [] } }
    };
    const call = callFor[reason];
    return { content: '', toolCalls: [{ id: `safe_${reason}_${opportunityId}`, name: call.name, arguments: call.arguments }], rawRequest: {}, rawResponse: { safeOutcome: true }, usage: { inputTokens: 0, outputTokens: 0 } };
  }
}
