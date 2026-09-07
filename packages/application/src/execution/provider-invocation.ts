/**
 * §12.4: provider invocation — the provider round-trip (countTokens,
 * provider.complete), invocation identity, provider lifecycle events,
 * provider-message/tool-call persistence, validation, and read-only tool
 * execution. Also hosts the shared ActivityLinks/provenance helpers used by
 * the tool loop.
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged. Trace-node work delegates to TraceLifecycleService.
 */
import { runHash } from '../../../domain/src/ids.js';
import { HarnessDatabase } from '../../../persistence/src/index.js';
import { ToolSchemas, type DelegateView, type InvocationReason, type RunView, type ToolCallInput, type ToolResult } from '../../../contracts/src/index.js';
import { contextLevel } from '../../../domain/src/context.js';
import { toolError, toolsFor, validateToolBatch } from '../../../domain/src/tools.js';
import { flattenNestedUnionObjectSchemas, type JsonSchema } from '../../../domain/src/provider-schema.js';
import { PROMPT_TEMPLATE_VERSION } from '../../../prompts/src/index.js';
import type { ProviderAdapter, ProviderCallResult, ProviderMessage } from '../../../providers/src/index.js';
import { budgetReminderPercentRemaining } from './budget-reminder.js';
import { DEFAULT_JUDGE_PROMPT, judgeProgressSurvey, judgeSystemPrompt, monitorReadPoint, shouldJudgeRead } from './monitor-rules.js';
import { resolveMonitorConfig } from './monitor-defaults.js';
import { leanTraceCapture } from './trace-capture.js';
import { assertActive, toExecutionError } from '../execution.js';
import { DelegateToolExecutor } from '../tool-executor.js';
import type { HybridSourceSearch } from '../source-search/hybrid-source-search.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { TraceLifecycleService } from './trace-lifecycle.js';
import { choosePreparationTask } from '../preparation-orchestration.js';
import type { HarnessExtensionRegistry } from '../../../extensions/src/index.js';
import { toolCatalogView } from './tool-catalog-view.js';
import type { ProviderConfigurationService } from '../provider-configuration.js';
import { delegationTypeFor } from '../../../domain/src/scenario-policy.js';

export type ActivityLinks = { attemptId: string; activityId: string; invocationId?: string };
export const assistantMessage = (result: ProviderCallResult): ProviderMessage => ({ role: 'assistant', content: result.content, ...(result.toolCalls.length ? { toolCalls: result.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })) } : {}) });
export const toolMessage = (toolCallId: string, content: string): ProviderMessage => ({ role: 'tool', content, toolCallId });

/** §audit PERF-02: flattened tool schemas are pure functions of the static
 * registry — flatten once per tool name, never per invocation. The registry
 * is process-static (extension manifests never change per run), so a
 * module-level cache is safe.
 * ponytail: unbounded Map of a bounded key space (tool names); no eviction. */
const flattenedSchemaCache = new Map<string, JsonSchema>();
function flattenedToolSchema(name: string, registry: { toolByName(name: string): { manifest: { inputSchema: unknown } } | undefined } | undefined): JsonSchema {
  const cached = flattenedSchemaCache.get(name);
  if (cached) return cached;
  const flattened = flattenNestedUnionObjectSchemas((ToolSchemas[name as keyof typeof ToolSchemas] ?? registry?.toolByName(name)?.manifest.inputSchema) as JsonSchema);
  flattenedSchemaCache.set(name, flattened);
  return flattened;
}

/** §audit PERF-02: token-count input WITHOUT re-stringifying the full
 * history. The byte-estimated counter only needs byte volume, so serialize
 * newest-first up to a cap ABOVE the hard-stop floor (recall ceiling 300k
 * tokens ≈ 600KB; hard_stop fires at 270k ≈ 540KB). Anything over the cap
 * already measures ≥310k tokens → hard_stop, exactly the level the full
 * text would produce; anything under it is measured exactly. Per-call work
 * is O(cap), never O(history). */
const TOKEN_COUNT_CAP_BYTES = 620_000;
function boundedCountText(invocationMessages: ProviderMessage[], headerText: string): string {
  const parts: string[] = [];
  let bytes = 0;
  const push = (text: string): void => { parts.push(text); bytes += Buffer.byteLength(text, 'utf8') + 1; };
  // The header carries every non-message input field in full — scalar params
  // AND the cached flattened tool schemas, exactly as JSON.stringify(input)
  // serializes them — so warning/compact/hard_stop match the original count.
  // Only the message history is newest-first bounded.
  push(headerText);
  for (let index = invocationMessages.length - 1; index >= 0 && bytes < TOKEN_COUNT_CAP_BYTES; index -= 1) {
    push(JSON.stringify(invocationMessages[index]));
  }
  return parts.join('');
}

/** §12.4: provider invocation + read-only tool execution. */
export class ProviderInvocationService {
  /** §9: provider-invocation node id per activity (children attach under it). */
  private readonly invocationNodes = new Map<string, string>();
  /** §18: the immutable catalog view for domain classification (undefined
   * = core-only); the registry itself stays app-owned for handler dispatch. */
  private readonly catalog: import('../../../domain/src/tools.js').ToolCatalogView | undefined;
  private readonly providerConfig: ProviderConfigurationService | undefined;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly provider: ProviderAdapter,
    private readonly trace: TraceLifecycleService,
    private readonly extensions?: HarnessExtensionRegistry,
    providerConfig?: ProviderConfigurationService,
    private readonly sourceSearch?: Pick<HybridSourceSearch, 'search'>,
  ) {
    this.catalog = toolCatalogView(this.extensions);
    this.providerConfig = providerConfig;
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
    let invocationNode: string | null = null; let contextNode: string | null = null; let reasoningNode: string | null = null; let reasoningOrdinal = 0; const reasoningChunks: Array<{ ordinal: number; content: string }> = []; let result: ProviderCallResult | undefined;
    const streamOrdinals = new Map<string, number>();
    const streamBuffers = new Map<string, string>();
    const streamTimers = new Map<string, NodeJS.Timeout>();
    const flushStream = (channel: 'output' | 'reasoning' | 'tool', force = false): void => {
        const content = streamBuffers.get(channel) ?? '';
        if (!content || (!force && content.length < 40 && channel !== 'tool')) return;
        const timer = streamTimers.get(channel);
        if (timer) { clearTimeout(timer); streamTimers.delete(channel); }
        const ordinal = streamOrdinals.get(channel) ?? 0;
        this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel, ordinal, content, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 });
        streamOrdinals.set(channel, ordinal + 1);
        streamBuffers.set(channel, '');
      };
    const scheduleTimedFlush = (channel: 'output' | 'reasoning'): void => {
        if (streamTimers.has(channel)) return;
        const timer = setTimeout(() => { streamTimers.delete(channel); flushStream(channel, true); }, 85);
        timer.unref?.();
        streamTimers.set(channel, timer);
      };
    try {
      const allowedToolNames = availableToolNames;
      let preparationTask: import('../../../contracts/src/index.js').PreparationTask | null = null;
      const invocationMessages = [...messages];
      if (sessionPhase === 'preparation') {
        const assembled = await this.assemblePreparationInvocation({ run, delegate, reason, continuation, opportunityId, invocationId, ctx });
        invocationMessages.push(...assembled.messages);
        preparationTask = assembled.preparationTask;
      }
      const registry = this.extensions;
      // §remediation: the deterministic mock must script from state alone —
      // the committed memory revisions let it compute correct
      // `expected_revision` for conference writes even though the prep
      // reset and the system listener observations advance the notebook
      // revision outside the visible message history.
      const memoryRevisions = { research: this.store.readMemory('research', run.id, delegate.id).revision, notebook: this.store.readMemory('notebook', run.id, delegate.id).revision };
      const resolvedModel = this.providerConfig?.resolveModelFor(run, delegate.id, reason) ?? run.config.provider.model;
      const input = { runSeed: run.seed, delegateId: delegate.id, country: delegate.country, reason, continuation, opportunityId, messages: invocationMessages, allowedToolNames, model: resolvedModel, reasoningEffort: run.config.provider.reasoningEffort, signal, deadlineAt, perRequestTimeoutMs, correlationId: invocationId, maxAttempts: run.config.provider.maxAttempts ?? 3, streamingIdleTimeoutMs: (run.config.provider.streamingIdleTimeoutSeconds ?? 60) * 1000, memoryRevisions, onEvent: (event: import('../../../providers/src/index.js').ProviderStreamEvent) => { const next = (streamBuffers.get(event.channel) ?? '') + event.content; streamBuffers.set(event.channel, next); if (event.channel === 'reasoning' && ctx && links && invocationNode) { if (!reasoningNode) reasoningNode = this.trace.reasoningNode(ctx, links.activityId, invocationNode, invocationId); this.trace.reasoningChunk(ctx, reasoningNode, reasoningOrdinal, event.content); reasoningChunks.push({ ordinal: reasoningOrdinal, content: event.content }); reasoningOrdinal += 1; } if (event.channel === 'tool') { flushStream('reasoning', true); flushStream(event.channel); } else { flushStream(event.channel); if ((streamBuffers.get(event.channel) ?? '').length > 0) scheduleTimedFlush(event.channel as 'output' | 'reasoning'); } }, tools: allowedToolNames.map((name) => ({ type: 'function' as const, function: { name, strict: true, parameters: flattenedToolSchema(name, registry) } })) };
      this.store.setInvocationPayload(invocationId, JSON.stringify({ opportunityId, continuation, promptTemplateVersion: PROMPT_TEMPLATE_VERSION, messages: invocationMessages, allowedToolNames }));
      assertActive(signal);
      // §audit PERF-02: header = the full input minus messages (JSON.stringify
      // drops the onEvent function exactly as the original
      // JSON.stringify(input) count did); messages append newest-first above.
      const { messages: _messagesCountedSeparately, ...countHeader } = input;
      const counted = await this.provider.countTokens({ text: boundedCountText(invocationMessages, JSON.stringify(countHeader)) });
      const estimatedTokens = counted.tokens + 8192;
      const level = contextLevel(estimatedTokens);
      this.store.saveContextTelemetry(`ctx_${invocationId}`, run.id, delegate.id, activeSession?.id ?? null, invocationId, estimatedTokens, level, 1, counted.method, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString());
      // §prep-revision: the context ceiling applies to preparation sessions
      // too — the engine settles a hard-stopped preparation delegate to the
      // review hold instead of failing the run.
      if (level === 'hard_stop') throw Object.assign(new Error(`The ${sessionPhase === 'conference' ? 'conference session' : 'preparation session'} reached the recall limit.`), { code: 'context_hard_stop', delegateId: delegate.id });
      invocationNode = ctx && links ? this.trace.invocationNode(ctx, links.activityId, `Provider invocation ${continuation + 1}`, { invocationId, model: resolvedModel, reason }) : null;
      if (invocationNode && links) this.invocationNodes.set(links.activityId, invocationNode);
      contextNode = ctx && links && invocationNode ? this.trace.childNode(ctx, links.activityId, invocationNode, 'context_delivery', 'Context delivered', { estimatedTokens, level }) : null;
      assertActive(signal);
      result = await this.provider.complete(input);
      for (const channel of ['reasoning', 'output', 'tool'] as const) flushStream(channel, true);
      if (preparationTask) this.store.preparation.addGeneratedUsage(run.id, delegate.id, preparationTask, result.usage.outputTokens);
      assertActive(signal);
      // §39 reasoning stream: close the reasoning node with the reassembled
      // chunk text (skipped when the model streamed no thinking).
      if (reasoningNode && ctx && reasoningChunks.length > 0) this.trace.completeReasoningNode(ctx, reasoningNode, reasoningChunks);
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
      this.store.saveProviderMessage(`pmsg_${invocationId}`, run.id, activeSession?.id ?? null, invocationId, 0, 'assistant', result.content, JSON.stringify(assistantMessage(result)), leanTraceCapture(result.rawRequest), JSON.stringify(result.rawResponse), links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString());
      for (const call of result.toolCalls) { if (executed.has(call.id)) continue; // §6.7: a replayed call reuses its committed row; never a second one
        this.store.insertToolCall(`tool_${invocationId}_${call.id}`, run.id, invocationId, call.id, call.name, JSON.stringify(call.arguments), JSON.stringify(validation), status, call.id, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString()); }
      this.store.setInvocationStatus(invocationId, status);
      for (const call of result.toolCalls) {
        const toolNode = this.trace.toolCallNodes.get(`${links?.activityId ?? 'act_unknown'}:${call.id}:${continuation}`);
        if (toolNode && ctx) this.trace.completeNode(ctx, toolNode, validation.ok ? 'completed' : 'failed', { validation: validation.ok ? undefined : validation.error });
        if (toolNode && ctx) this.trace.node(ctx, links!.activityId, toolNode, this.trace.takeOrdinal(ctx, links!.activityId, toolNode), 'tool_result', validation.ok ? 'completed' : 'failed', 'validation', { providerCallId: call.id, code: validation.ok ? null : validation.error.code, message: validation.ok ? null : validation.error.message });
      }
      // §transcript invariant: a validation-failed batch must still emit a tool
      // result message for every rejected call (echoing the error) before the
      // throw — otherwise the committed assistant message carries unpaired
      // tool_calls and the next resume sends a malformed 400, and the repair
      // ledger flags the imbalance. Mirrors executeBatch's validation echo.
      if (!validation.ok) {
        const echo = JSON.stringify(validation);
        for (const call of result.toolCalls) { if (executed.has(call.id)) continue;
          this.store.saveProviderMessage(`pmsg_tool_${invocationId}_${call.id}`, run.id, activeSession?.id ?? null, invocationId, 1, 'tool', echo, JSON.stringify(toolMessage(call.id, echo)), null, null, links?.attemptId ?? null, links?.activityId ?? null, 'staged', new Date().toISOString()); }
        throw Object.assign(new Error(validation.error.message), { code: validation.error.code, response: result, toolResult: validation });
      }
      if (ctx && links) this.trace.completeNode(ctx, invocationNode!, 'completed', { usage: result.usage, finishReason: result.finishReason ?? null }); return result;
    } catch (error) {
      for (const t of streamTimers.values()) clearTimeout(t); streamTimers.clear();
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

  /**
   * §prep-assembly: the preparation monitor context for one invocation.
   * Explicit pipeline, in order: select task → gather operator inputs →
   * calculate budget notices → optionally run the LLM judge → assemble
   * guidance. The judge is advisory and replaces ONLY the guidance text;
   * task selection/accounting, operator interventions, and budget reminders
   * run in EVERY monitor mode, so a successful judge read can never
   * suppress operator intent, budget warnings, or token accounting.
   *
   * §LLM-monitor: judge reads are recorded as lifecycle segments so the
   * trigger measures from the LAST read; judge tokens never count against
   * the delegate's generated-token budget. On an unusable/empty/truncated
   * judge response or a judge failure, the deterministic focus is used
   * instead — a delegate always receives a monitor line.
   *
   * §scheduler-lines: multiple monitor/reminder/focus lines may fire in ONE
   * invocation; segments are unique per (invocation_id, channel, ordinal),
   * so ordinal = count of existing scheduler segments.
   */
  private async assemblePreparationInvocation(input: {
    run: RunView;
    delegate: DelegateView;
    reason: InvocationReason;
    continuation: number;
    opportunityId: string;
    invocationId: string;
    ctx: AttemptContext | undefined;
  }): Promise<{ messages: ProviderMessage[]; preparationTask: import('../../../contracts/src/index.js').PreparationTask | null }> {
    const { run, delegate, reason, continuation, opportunityId, invocationId, ctx } = input;
    const messages: ProviderMessage[] = [];
    this.store.preparation.ensureRun(run.id, run.config.limits.preparationGeneratedTokens ?? 48_000);
    const summary = this.store.preparation.overview(run.id).delegates.find((item) => item.delegateId === delegate.id);
    const schedulerLine = (content: string, status: 'complete' | 'recorded') => {
      const count = this.store.preparation.countSegments(run.id, delegate.id, invocationId, 'scheduler');
      this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'scheduler', ordinal: count, content, status, relativeStartMs: 0, relativeEndMs: 0 });
    };
    // 1) Select the preparation task — accounting (per-task tokens, focus
    // counts, opportunity counts) and delegate status in EVERY mode.
    const selection = choosePreparationTask(summary?.tasks ?? [], summary?.currentTask ?? null);
    const preparationTask: import('../../../contracts/src/index.js').PreparationTask | null = selection.task;
    this.store.preparation.setDelegateStatus(run.id, delegate.id, 'working', selection.task);
    this.store.preparation.updateTask({ runId: run.id, delegateId: delegate.id, task: selection.task, status: 'working', selectionReason: selection.reason });
    // 2) Operator inputs — consumed and delivered in EVERY mode.
    const intervention = this.store.preparation.consumeNextIntervention(run.id, delegate.id);
    // §prep-revision: surface EVERY operator intervention the model can
    // work on — nudge guidance AND return_for_revision feedback (the
    // review-hold return is delivered durably through the session by the
    // engine; this covers returns commanded mid-preparation).
    const operatorLines = [
      ...(intervention?.kind === 'nudge' && intervention.text ? [`Operator nudge: ${String(intervention.text)}`] : []),
      ...(intervention?.kind === 'return_for_revision' && intervention.text ? [`Operator revision feedback: ${String(intervention.text)}`] : []),
    ];
    if (operatorLines.length > 0) messages.push({ role: 'user', content: operatorLines.join('\n') });
    // 3) Budget notices — evaluated and delivered in EVERY mode. §budget-
    // reminders: tell the delegate when 30% / 10% / 5% of its generated-
    // token budget remains (announced once per threshold, in order, derived
    // from prior announcement segments — durable across restarts). The
    // delegate otherwise learns of the cap only when it trips.
    const usedTokens = summary?.generatedTokensUsed ?? 0;
    const tokenBudget = summary?.generatedTokenBudget ?? run.config.limits.preparationGeneratedTokens ?? 48_000;
    const announced = this.store.preparation.budgetAnnouncementCount(run.id, delegate.id);
    const remainingPcts = budgetReminderPercentRemaining(usedTokens, tokenBudget, announced);
    if (remainingPcts.length > 0) {
      messages.push({ role: 'user', content: remainingPcts.map((pct) => `Preparation budget: ${pct}% remaining of ${tokenBudget.toLocaleString()} generated tokens. Finish the preparation artifacts you still need — the budget is enforced.`).join('\n') });
      for (const pct of remainingPcts) schedulerLine(`Preparation budget: ${pct}% remaining.`, 'recorded');
    }
    // 4) Optionally run the LLM judge (llm monitor mode, trigger rule
    // fired). §LLM-monitor: system-level config decides who guides the
    // delegate — deterministic (default) = the built-in task alternator
    // below; llm = an LLM judge nudges the delegate when a trigger rule
    // fires (every N tokens, every N% of the budget).
    // §audit PERF-02: the judge is dispatched AFTER task/operator/budget
    // setup — those store writes can throw, and dispatching before them left
    // an orphaned judge promise (unhandled rejection) on setup failure.
    // Model resolution is inside the dispatch try so a sync throw records
    // mm.read.failed instead of failing the delegate. Dispatched here,
    // awaited below, so judge flight still overlaps the read assembly.
    const monitorConfig = resolveMonitorConfig({
      mode: this.store.setting('monitor.mode')?.value,
      everyTokens: this.store.setting('monitor.trigger.every-tokens')?.value,
      everyPercent: this.store.setting('monitor.trigger.every-percent')?.value,
      format: this.store.setting('monitor.llm.format')?.value,
      prompt: this.store.setting('monitor.llm.prompt')?.value,
    });
    const markJudgeFailed = (error: unknown): void => {
      this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'lifecycle', ordinal: 0, content: `mm.read.failed=${error instanceof Error ? error.message.slice(0, 160) : String(error)}`, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 });
    };
    let judgePending: Promise<import('../../../providers/src/index.js').ProviderCallResult> | null = null;
    if (monitorConfig.mode === 'llm' && (monitorConfig.everyTokens > 0 || monitorConfig.everyPercent > 0)) {
      const lastRead = this.store.preparation.lastMonitorRead(run.id, delegate.id);
      if (shouldJudgeRead(lastRead, usedTokens, tokenBudget, monitorConfig.everyTokens, monitorConfig.everyPercent)) {
        const judgeFormat = monitorConfig.format;
        try {
          const judgeModel = this.providerConfig?.resolveModelFor(run, delegate.id, 'monitor') ?? run.config.provider.model;
          judgePending = this.provider.complete({
            runSeed: run.seed, delegateId: delegate.id, country: delegate.country, reason, continuation, opportunityId,
            // §LLM-monitor: NEVER pass tools (even an empty array) — the
            // opencode gateway treats `tools: []` + `tool_choice: auto` as
            // tool-required mode and streams reasoning with NO content.
            messages: [
              { role: 'system', content: judgeSystemPrompt({ prompt: monitorConfig.prompt, format: monitorConfig.format }) },
              {
                role: 'user',
                content: judgeProgressSurvey({
                  country: delegate.country, status: summary?.status ?? 'unknown', currentTask: summary?.currentTask ?? null,
                  tasks: summary?.tasks.map((task) => ({ task: task.task, focusCount: task.consecutiveFocusCount })) ?? [],
                  usedTokens, budget: tokenBudget, sourceReads: summary?.sourceReads ?? 0, toolCalls: summary?.toolCalls ?? 0,
                  failures: summary?.failureCount ?? 0, positionPaperRevision: summary?.positionPaperRevision ?? null,
                  researchRevision: summary?.researchRevision ?? 0, notebookRevision: summary?.notebookRevision ?? 0,
                  finalizing: reason === 'preparation_finalize',
                }),
              },
            ],
            model: judgeModel,
            reasoningEffort: 'low', maxOutputTokens: judgeFormat === 'freeform' ? 600 : 400, correlationId: `${invocationId}-judge`,
            signal: ctx?.signal ?? new AbortController().signal,
            deadlineAt: ctx?.deadlineAt ?? Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000,
            perRequestTimeoutMs: Math.min(run.config.provider.timeoutSeconds * 1000, 30_000), maxAttempts: 1,
          });
        } catch (error) {
          // Dispatch-time failure (e.g. judge model resolution) is a failed
          // read, not a delegate failure — same handling as a judge rejection.
          markJudgeFailed(error);
        }
      }
    }
    let guidance: string | null = null;
    if (judgePending !== null) {
        const readPoint = monitorReadPoint(usedTokens, tokenBudget);
        try {
          const judge = await judgePending;
          const nudge = judge.content.trim();
          // §LLM-monitor: guard against truncated (finish length) or
          // reasoning-only responses — a fragment pollutes the context
          // worse than no nudge; the read marker still advances so the
          // trigger does not re-fire every invocation.
          if (nudge.length >= 8) {
            guidance = nudge;
            messages.push({ role: 'user', content: `Preparation monitor: ${nudge}` });
            schedulerLine('Monitor: ' + nudge, 'complete');
          }
          this.store.preparation.appendSegment({ runId: run.id, delegateId: delegate.id, invocationId, channel: 'lifecycle', ordinal: 0, content: `mm.read.tokens=${readPoint.tokens};percent=${readPoint.percent}`, status: 'recorded', relativeStartMs: 0, relativeEndMs: 0 });
        } catch (error) {
          // Judge failure is not a delegate failure — deterministic guidance
          // is used instead and the operator sees the read that was
          // attempted.
          markJudgeFailed(error);
        }
    }
    // 5) Guidance: LLM mode suppresses deterministic focus — only the
    // initial preparation instruction is deterministic in both modes (first
    // opportunity before any monitor state, when currentTask is still null);
    // all later guidance in llm mode comes solely from the judge (or
    // nothing when the judge is not yet due, empty, or mm.read.failed).
    // Deterministic mode still uses Focus on task change.
    const isInitialPreparation = !summary || summary.currentTask == null;
    if (guidance === null && (monitorConfig.mode === 'deterministic' || isInitialPreparation) && (selection.task !== summary?.currentTask || selection.reason !== 'continue_progress')) {
      const prompt = `Preparation monitor: focus this opportunity on ${selection.task.replaceAll('_', ' ')}. Maintain useful work already completed in other preparation artifacts.`;
      messages.push({ role: 'user', content: prompt });
      schedulerLine(`Focus: ${prompt}`, 'complete');
    }
    return { messages, preparationTask };
  }

  async executeReadOnlyTool(run: RunView, delegate: DelegateView, call: ToolCallInput, links?: ActivityLinks, stagedWrites?: Array<{ kind: 'research' | 'notebook'; content: string; codePoints: number }>): Promise<ToolResult> {
    const tools = new DelegateToolExecutor(this.store, run.id, delegate.id, links, stagedWrites, this.sourceSearch);
    switch (call.name) {
      case 'search_sources': return tools.searchSources({ query: String(call.arguments.query), maxResults: Number(call.arguments.max_results) });
      case 'read_source': return tools.readSource({ sourceId: String(call.arguments.source_id), chunkIndex: Number(call.arguments.chunk_index) });
      case 'read_research_bank': return tools.readResearchBank();
      case 'read_conference_notes': return tools.readConferenceNotes();
      case 'read_direct_notes': return tools.readDirectNotes({ scope: String(call.arguments.scope) as 'inbox'|'conversation'|'all', ...(typeof call.arguments.other_delegate_id==='string'?{otherDelegateId:call.arguments.other_delegate_id}:{}), maxMessages: Number(call.arguments.max_messages) });
      case 'read_diplomatic_channels': return tools.readDiplomaticChannels({ scope: String(call.arguments.scope) as 'open'|'all', maxMessagesPerChannel: Number(call.arguments.max_messages_per_channel) });
      case 'read_room_messages': return tools.readRoomMessages({ roomId: String(call.arguments.room_id), ...(typeof call.arguments.after_seq==='number'?{afterSeq:call.arguments.after_seq}:{}), limit: Number(call.arguments.limit) });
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
    return `inv_${runHash(run.id)}_${links?.attemptId ?? 'sat_unknown'}_${links?.activityId ?? 'act_unknown'}_c${continuation}_p${providerAttempt}`;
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
