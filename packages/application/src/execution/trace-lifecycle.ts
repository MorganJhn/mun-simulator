/**
 * §12.3: trace-node lifecycle — node creation, per-activity ordinals, node
 * completion, the tool-call node map, and tool lifecycle events.
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged. The attempt-state guard is injected as a call-time callback to
 * break the attempt↔activity construction cycle.
 */
import { HarnessDatabase, DeterministicIdGenerator } from '../../../persistence/src/index.js';
import type { TraceNodeStatus, TraceNodeType } from '../../../domain/src/activity.js';
import { sha256Canonical } from '../../../domain/src/canonical-json.js';
import type { RunView } from '../../../contracts/src/index.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { ActivityLinks } from './provider-invocation.js';

/** §12.3: trace-node lifecycle (nodes, ordinals, tool-call map). */
export class TraceLifecycleService {
  private readonly ids = new DeterministicIdGenerator();

  /** Per (activity, parent) ordinal counters for trace nodes. */
  private readonly nextOrdinal = new Map<string, number>();

  /** §9: tool_call node id per (activity, provider call id, continuation). */
  readonly toolCallNodes = new Map<string, string>();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    /** Attempt-state guard; invoked only at call time, after every service
     * in the facade is constructed. */
    private readonly guard: (ctx: AttemptContext) => void,
  ) {}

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

  /** §13: seed the per-activity ordinal counter after the root/trigger pair. */
  primeOrdinals(activityId: string): void {
    this.nextOrdinal.set(activityId, 2);
  }

  rootNodeId(activityId: string): string | null {
    return this.store.rootNodeId(activityId);
  }

  takeOrdinal(ctx: AttemptContext, activityId: string, _parentNodeId: string | null): number {
    // Ordinals are unique per ACTIVITY, not per parent: trace node ids are
    // `trn_<activityId>_<ordinal>` and would collide across parents (the
    // trigger under the root and the first tool under an invocation both
    // take ordinal 1), silently dropping child nodes via INSERT OR IGNORE.
    const key = activityId;
    const next = this.nextOrdinal.get(key) ?? 1;
    this.nextOrdinal.set(key, next + 1);
    return next;
  }

  node(ctx: AttemptContext, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: TraceNodeType, status: TraceNodeStatus, label: string, metadata: Record<string, unknown>): string {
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

  /** §9.5: a reasoning node per invocation — streamed thinking chunks are
   * appended via reasoningChunk() during the call and finalized in
   * completeReasoningNode() when the invocation completes. */
  reasoningNode(ctx: AttemptContext, activityId: string, parentNodeId: string, invocationId: string): string {
    this.guard(ctx);
    return this.node(ctx, activityId, parentNodeId, this.takeOrdinal(ctx, activityId, parentNodeId), 'reasoning', 'running', 'reasoning', { invocationId });
  }

  reasoningChunk(ctx: AttemptContext, nodeId: string, ordinal: number, content: string): void {
    this.store.appendReasoningChunk(nodeId, ordinal, content);
  }

  completeReasoningNode(ctx: AttemptContext, nodeId: string, chunks: Array<{ ordinal: number; content: string }>): void {
    // `reasoning` is the reassembled text the UI reads directly; `chunks`
    // keeps the per-delta segmentation for drilldown.
    this.completeNode(ctx, nodeId, 'completed', { reasoning: chunks.map((chunk) => chunk.content).join(''), chunks });
  }

  /** §9.5: tool lifecycle events with the harness id + provider call id metadata. */
  toolEvent(run: RunView, links: ActivityLinks | undefined, invocationId: string, providerCallId: string, toolName: string, argumentsJson: unknown, eventType: 'tool.call_started' | 'tool.call_completed' | 'tool.call_failed' | 'tool.call_replayed', status: string): void {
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
}
