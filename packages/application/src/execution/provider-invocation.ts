/**
 * §12.4: provider invocation — the provider round-trip (countTokens,
 * provider.complete), invocation identity, provider lifecycle events,
 * provider-message/tool-call persistence, validation, and read-only tool
 * execution. Also hosts the shared ActivityLinks/provenance helpers used by
 * the tool loop.
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged. Trace-node work delegates to TraceLifecycleService.
 */
import { createHash } from 'node:crypto';
import { HarnessDatabase } from '../../../persistence/src/index.js';
import { ToolSchemas, type DelegateView, type InvocationReason, type RunView, type ToolCallInput, type ToolResult } from '../../../contracts/src/index.js';
import { MOTION_TYPE_VALUES } from '../../../contracts/src/enums.js';
import { contextLevel } from '../../../domain/src/context.js';
import { toolError, toolsFor, validateToolBatch } from '../../../domain/src/tools.js';
import { PROMPT_TEMPLATE_VERSION } from '../../../prompts/src/index.js';
import type { ProviderAdapter, ProviderCallResult, ProviderMessage } from '../../../providers/src/index.js';
import { DelegateToolExecutor } from '../tool-executor.js';
import { assertActive, toExecutionError } from '../execution.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { TraceLifecycleService } from './trace-lifecycle.js';
import { choosePreparationTask } from '../preparation-orchestration.js';
import type { HarnessExtensionRegistry } from '../../../extensions/src/index.js';
import { toolCatalogView } from './tool-catalog-view.js';
import { delegationTypeFor } from '../../../domain/src/scenario-policy.js';

export type ActivityLinks = { attemptId: string; activityId: string; invocationId?: string };
export const assistantMessage = (result: ProviderCallResult): ProviderMessage => ({ role: 'assistant', content: result.content, ...(result.toolCalls.length ? { toolCalls: result.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })) } : {}) });
export const toolMessage = (toolCallId: string, content: string): ProviderMessage => ({ role: 'tool', content, toolCallId });

/**
 * OpenAI-compatible providers reject strict schemas that contain unions or
 * optional fields. The application remains the canonical validator after a
 * tool call arrives, so send the complete TypeBox schema without claiming
 * provider-side strict conformance.
 */
const raiseMotionProviderSchema = {
  type: 'object',
  properties: {
    opportunity_id: { type: 'string' },
    motion_type: { type: 'string', enum: [...MOTION_TYPE_VALUES] },
    topic: { type: 'string' },
    purpose: { type: 'string' },
    total_duration_seconds: { type: 'integer' },
    speaker_time_seconds: { type: 'integer' },
    turn_duration_seconds: { type: 'integer' },
    draft_resolution_id: { type: 'string' },
  },
  required: ['opportunity_id', 'motion_type'],
  additionalProperties: false,
};

export function providerToolDefinitions(names: readonly string[], registry?: HarnessExtensionRegistry) {
  return names.map((name) => ({ type: 'function' as const, function: { name, strict: false, parameters: name === 'raise_motion' ? raiseMotionProviderSchema : ToolSchemas[name as keyof typeof ToolSchemas] ?? registry?.toolByName(name)?.manifest.inputSchema } }));
}

/** §12.4: provider invocation + read-only tool execution. */
export class ProviderInvocationService {
  /** §9: provider-invocation node id per activity (children attach under it). */
  private readonly invocationNodes = new Map<string, string>();
  /** §18: the immutable catalog view for domain classification (undefined
   * = core-only); the registry itself stays app-owned for handler dispatch. */
  private readonly catalog: import('../../../domain/src/tools.js').ToolCatalogView | undefined;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly provider: ProviderAdapter,
    private readonly trace: TraceLifecycleService,
    private readonly extensions?: HarnessExtensionRegistry,
  ) {
    this.catalog = toolCatalogView(this.extensions);
  }

  async invoke(run: RunView, delegate: DelegateView, reason: InvocationReason, continuation: number, opportunityId: string, messages: ProviderMessage[], executed: Set<string>, availableToolNames = toolsFor(reason), perRequestTimeoutMs = run.config.provider.timeoutSeconds * 1000, links?: ActivityLinks, ctx?: AttemptContext): Promise<ProviderCallResult> {
    const signal = ctx?.signal ?? new AbortController().signal;
    const deadlineAt = ctx?.deadlineAt ?? Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000;
    assertActive(signal);
    const invocationId = this.invocationId(run, links, continuation); // §6.2/§6.4: run hash + attempt + activity + continuation + provider-attempt ordinal
    const sessionPhase = reason.startsWith('preparation') ? 'preparation' : 'conference'; const activeSession = this.store.activeSessionInfo(run.id, delegate.id, sessionPhase);
    // §8.5: invocation row + provider.invocation_started are one transaction.
    this.store.transaction(() => {
      this.store.upsertInvocation(invocationId, run.id, delegate.id, reason, 'running', links?.attemptId ?? null, links?.activityId ?? null, JSON.stringify({ opportunityId, continuation }), new Date().toISOString());
      this.providerEvent(run, links, ctx, invocationId, 'provider.invocation_started', { reason, continuation });
    });
    let invocationNode: string | null = null; let contextNode: string | null = null; let result: ProviderCallResult | undefined;
    try {
      const allowedToolNames = availableToolNames;
      let preparationTask: import('../../../contracts/src/index.js').PreparationTask | null = null;
      const streamOrdinals = new Map<string, number>();
      const streamBuffers = new Map<string, string>();
      const flushStream = (channel: 'output' | 'reasoning' | 'tool', force = false): void => {
        const content = streamBuffers.get(channel) ?? '';
        if (!content || (!force && content.length < 200 && channel !== 'tool')) return;
        const ordinal = streamOrdinals.get(channel) ?? 0;
        this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel, ordinal, content, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 });
        streamOrdinals.set(channel, ordinal + 1);
        streamBuffers.set(channel, '');
      };
      const invocationMessages = [...messages];
      if (sessionPhase === 'preparation') {
        this.store.preparation.ensureRun(run.id, run.config.limits.preparationGeneratedTokens ?? 48_000);
        const summary = this.store.preparation.overview(run.id).delegates.find((item) => item.delegateId === delegate.id);
        const selection = choosePreparationTask(summary?.tasks ?? [], summary?.currentTask ?? null);
        preparationTask = selection.task;
        this.store.preparation.setDelegateStatus(run.id, delegate.id, 'working', selection.task);
        this.store.preparation.updateTask({ runId: run.id, delegateId: delegate.id, task: selection.task, status: 'working', selectionReason: selection.reason });
        if (!ctx) throw new Error('Preparation intervention consumption requires an attempt context.');
        const intervention = this.store.preparation.consumeNextIntervention(run.id, delegate.id, ctx.attemptId);
        invocationMessages.push({ role: 'user', content: `Preparation monitor: focus this opportunity on ${selection.task.replaceAll('_', ' ')}. Maintain useful work already completed in other preparation artifacts.${intervention?.kind === 'nudge' && intervention.text ? ` Operator nudge: ${String(intervention.text)}` : ''}` });
        this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'scheduler', ordinal: 0, content: `Focus: ${selection.task.replaceAll('_', ' ')} (${selection.reason}).`, status: 'complete', relativeStartMs: 0, relativeEndMs: 0 });
      }
      const registry = this.extensions;
      // §remediation: the deterministic mock must script from state alone —
      // the committed memory revisions let it compute correct
      // `expected_revision` for conference writes even though the prep
      // reset and the system listener observations advance the notebook
      // revision outside the visible message history.
      const memoryRevisions = { research: this.store.readMemory('research', run.id, delegate.id).revision, notebook: this.store.readMemory('notebook', run.id, delegate.id).revision };
      const input = { runSeed: run.seed, delegateId: delegate.id, country: delegate.country, reason, continuation, opportunityId, messages: invocationMessages, allowedToolNames, reasoningEffort: run.config.provider.reasoningEffort, signal, deadlineAt, perRequestTimeoutMs, correlationId: invocationId, maxAttempts: run.config.provider.maxAttempts ?? 3, streamingIdleTimeoutMs: (run.config.provider.streamingIdleTimeoutSeconds ?? 60) * 1000, memoryRevisions, ...(sessionPhase === 'preparation' ? { onEvent: (event: import('../../../providers/src/index.js').ProviderStreamEvent) => { streamBuffers.set(event.channel, (streamBuffers.get(event.channel) ?? '') + event.content); flushStream(event.channel); } } : {}), tools: providerToolDefinitions(allowedToolNames, registry) };
      this.store.setInvocationPayload(invocationId, JSON.stringify({ opportunityId, continuation, promptTemplateVersion: PROMPT_TEMPLATE_VERSION, messages, allowedToolNames }));
      assertActive(signal);
      const counted = await this.provider.countTokens({ text: JSON.stringify(input) });
      const estimatedTokens = counted.tokens + 8192;
      const level = contextLevel(estimatedTokens);
      this.store.saveContextTelemetry(`ctx_${invocationId}`, run.id, delegate.id, activeSession?.id ?? null, invocationId, estimatedTokens, level, 1, counted.method, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString());
      if (sessionPhase === 'conference' && level === 'hard_stop') throw Object.assign(new Error('The conference session reached the recall limit.'), { code: 'context_hard_stop', delegateId: delegate.id });
      invocationNode = ctx && links ? this.trace.invocationNode(ctx, links.activityId, `Provider invocation ${continuation + 1}`, { invocationId, model: run.config.provider.model, reason }) : null;
      if (invocationNode && links) this.invocationNodes.set(links.activityId, invocationNode);
      contextNode = ctx && links && invocationNode ? this.trace.childNode(ctx, links.activityId, invocationNode, 'context_delivery', 'Context delivered', { estimatedTokens, level }) : null;
      assertActive(signal);
      result = await this.provider.complete(input);
      for (const channel of ['output', 'reasoning', 'tool'] as const) flushStream(channel, true);
      if (preparationTask) this.store.preparation.addGeneratedUsage(run.id, delegate.id, preparationTask, result.usage.outputTokens);
      assertActive(signal);
      this.providerEvent(run, links, ctx, invocationId, 'provider.invocation_completed', { usage: result.usage, finishReason: result.finishReason ?? null });
      if (contextNode && ctx) this.trace.completeNode(ctx, contextNode, 'completed', { estimatedTokens, level });
      // §9.5: tool nodes are created at receipt, never pre-validated.
      for (const call of result.toolCalls) {
        if (ctx && links && invocationNode) {
          const toolNode = this.trace.childNode(ctx, links.activityId, invocationNode, 'tool_call', call.name, { providerCallId: call.id, status: 'received' });
          this.trace.toolCallNodes.set(`${links.activityId}:${call.id}:${continuation}`, toolNode);
        }
      }
      const validation = result.toolCalls.some((call) => !allowedToolNames.includes(call.name as never)) ? toolError('tool_unavailable', 'That action is not available during this opportunity.', true) : validateToolBatch(result.toolCalls as ToolCallInput[], reason, continuation, new Set(), allowedToolNames, this.catalog);
      const status = validation.ok ? 'validated' : 'format_failure';
      this.store.saveProviderMessage(`pmsg_${invocationId}`, run.id, activeSession?.id ?? null, invocationId, 0, 'assistant', result.content, JSON.stringify(assistantMessage(result)), JSON.stringify(result.rawRequest), JSON.stringify(result.rawResponse), links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString());
      for (const call of result.toolCalls) { if (executed.has(call.id)) continue; // §6.7: a replayed call reuses its committed row; never a second one
        this.store.insertToolCall(`tool_${invocationId}_${call.id}`, run.id, invocationId, call.id, call.name, JSON.stringify(call.arguments), JSON.stringify(validation), status, call.id, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString()); }
      this.store.setInvocationStatus(invocationId, status);
      for (const call of result.toolCalls) {
        const toolNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if (toolNode && ctx) this.trace.completeNode(ctx, toolNode, validation.ok ? 'completed' : 'failed', { validation: validation.ok ? undefined : validation.error });
        if (toolNode && ctx) this.trace.node(ctx, links!.activityId, toolNode, this.trace.takeOrdinal(ctx, links!.activityId, toolNode), 'tool_result', validation.ok ? 'completed' : 'failed', 'validation', { providerCallId: call.id, code: validation.ok ? null : validation.error.code, message: validation.ok ? null : validation.error.message });
      }
      if (!validation.ok) throw Object.assign(new Error(validation.error.message), { code: validation.error.code, response: result, toolResult: validation }); if (ctx && links) this.trace.completeNode(ctx, invocationNode!, 'completed', { usage: result.usage, finishReason: result.finishReason ?? null }); return result;
    } catch (error) {
      if (!(error && typeof error === 'object' && 'response' in error)) {
        this.store.failInvocation(invocationId);
        if (signal.aborted) this.providerEvent(run, links, ctx, invocationId, 'provider.invocation_cancelled', {});
        else this.providerEvent(run, links, ctx, invocationId, 'provider.invocation_failed', { normalizedFailureCode: toExecutionError(error instanceof Error ? error : new Error(String(error))).kind });
      }
      if (ctx) {
        if (invocationNode) this.trace.completeNode(ctx, invocationNode, signal.aborted ? 'cancelled' : 'failed', { error: error instanceof Error ? error.message : String(error) });
        if (contextNode) this.trace.completeNode(ctx, contextNode, signal.aborted ? 'cancelled' : 'failed');
        for (const call of result?.toolCalls ?? []) {
          const toolNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
          if (toolNode) this.trace.completeNode(ctx, toolNode, signal.aborted ? 'cancelled' : 'failed');
        }
      }
      throw error;
    }
  }

  executeReadOnlyTool(run: RunView, delegate: DelegateView, call: ToolCallInput, links?: ActivityLinks): ToolResult {
    const tools = new DelegateToolExecutor(this.store, run.id, delegate.id, links);
    switch (call.name) {
      case 'search_sources': return tools.searchSources({ query: String(call.arguments.query), maxResults: Number(call.arguments.max_results) });
      case 'read_source': return tools.readSource({ sourceId: String(call.arguments.source_id), chunkIndex: Number(call.arguments.chunk_index) });
      case 'read_research_bank': return tools.readResearchBank();
      case 'read_conference_notes': return tools.readConferenceNotes();
      case 'read_direct_notes': return tools.readDirectNotes({ scope: String(call.arguments.scope) as 'inbox'|'conversation'|'all', ...(typeof call.arguments.other_delegate_id==='string'?{otherDelegateId:call.arguments.other_delegate_id}:{}), maxMessages: Number(call.arguments.max_messages) });
      case 'read_transcript': return tools.readTranscript({ anchorEventId: String(call.arguments.anchor_event_id), maxEvents: Number(call.arguments.max_events) });
      case 'inspect_current_state': return tools.inspectCurrentState();
      default: throw new Error(`Tool ${call.name} is not read-only.`);
    }
  }

  async executeExtensionTool(run: RunView, delegate: DelegateView, reason: InvocationReason, call: ToolCallInput, signal: AbortSignal): Promise<ToolResult> {
    const registry = this.extensions;
    const registration = registry?.toolByName(call.name);
    if (!registration?.handler) return toolError('tool_unavailable', `Tool handler is not installed: ${call.name}`, false);
    const scenario = this.store.scenario(run.id);
    const delegationType = delegationTypeFor(scenario, delegate);
    const calls = this.store.toolCallCount(run.id, delegate.id, call.name);
    const accruedCost = calls * registration.manifest.cost.amount;
    const configuredLimits = [scenario.toolPolicy.budgets[registration.manifest.id], delegationType.toolPolicy.budgets[registration.manifest.id]].filter((limit): limit is number => Number.isFinite(limit));
    if (configuredLimits.some((limit) => accruedCost > limit)) return toolError('budget_exhausted', `${registration.manifest.title} exceeded the configured ${registration.manifest.cost.unit} budget.`, false);
    const dependencyId = registration.manifest.providerDependencyId;
    const providerRegistration = dependencyId ? registry?.toolProvider(dependencyId) : undefined;
    const provider = providerRegistration ? await providerRegistration.factory(scenario.toolPolicy.configurations[dependencyId!] ?? {}, { resolveSetting: (settingId) => this.store.setting(settingId)?.value }) : undefined;
    try {
      return await registration.handler({ runId: run.id, delegateId: delegate.id, invocationReason: reason, phase: reason.startsWith('preparation') ? 'preparation' : 'conference', arguments: call.arguments, configuration: scenario.toolPolicy.configurations[registration.manifest.id] ?? {}, signal }, provider);
    } catch (error) {
      if (signal.aborted) throw error;
      return toolError('provider_failure', error instanceof Error ? error.message : String(error), true);
    }
  }

  /** §6.2: invocation identity = run hash + attempt + activity + continuation
   * ordinal + provider-attempt ordinal, so retries and parallel activities
   * can never collide. The run hash matches DeterministicIdGenerator. */
  invocationId(run: RunView, links: ActivityLinks | undefined, continuation: number, providerAttempt = 1): string {
    const runHash = createHash('sha256').update(run.id).digest('hex').slice(0, 24);
    return `inv_${runHash}_${links?.attemptId ?? 'sat_unknown'}_${links?.activityId ?? 'act_unknown'}_c${continuation}_p${providerAttempt}`;
  }

  /** §8.1: provider lifecycle events carry ids + model + usage, never payloads. */
  providerEvent(run: RunView, links: ActivityLinks | undefined, ctx: AttemptContext | undefined, invocationId: string, eventType: 'provider.invocation_started' | 'provider.invocation_completed' | 'provider.invocation_failed' | 'provider.invocation_cancelled' | 'provider.retry_scheduled', extra: Record<string, unknown>): void {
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
}
