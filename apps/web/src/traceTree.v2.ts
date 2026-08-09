/**
 * v2 trace tree adapter (backend revision §20.4, §21.1).
 *
 * The inspector renders the persisted activity trace returned by the v2
 * endpoint — a flat node list with parent links — as the existing recursive
 * TraceNodeVm tree. No raw provider message or tool table is combined here.
 *
 * Node labels and identity keep the legacy conventions the inspector and
 * e2e suite rely on: root rows read "Root: …", context rows "Context …",
 * artifacts are keyed `artifact-<providerCallId>` and tool rows
 * `tool-<providerCallId>` (tool Inspect focus, §40), and a reasoning cycle
 * row always exists so the "no structured reasoning" copy can render when
 * the run recorded none.
 */
import type { ActivityRecord, ActivityTraceResponse, AttemptRecord, TraceNodeRecord } from './types.js';
import { toolSummaryFor, traceStatus, type TraceNodeKind, type TraceNodeVm } from './committeeWorkspace.model.js';
import { activityCopy, ambientLabel, humanReason, reasoningCopy, toolCopy } from './present.js';
import { parseReasoningTrace } from './view-models/reasoningTrace.js';

function kindFor(node: TraceNodeRecord): TraceNodeKind {
  switch (node.nodeType) {
    case 'activity_root': return 'root';
    case 'trigger': return 'trigger';
    case 'provider_invocation': return 'context';
    case 'context_delivery': return 'artifact';
    case 'reasoning': return 'reasoning';
    case 'message': return 'reasoning_step';
    case 'tool_call': return 'tool';
    case 'outcome': return 'output';
    case 'failure': return 'error';
    default: return 'tool';
  }
}

function labelFor(node: TraceNodeRecord, ref: Record<string, unknown> | undefined): string {
  switch (node.nodeType) {
    case 'activity_root': {
      const type = node.label || 'activity';
      return `Root: ${ambientLabel(type)}`;
    }
    case 'trigger': return `Triggered by ${humanReason(node.label)}`;
    case 'provider_invocation': return 'Context read / state inspection';
    case 'reasoning': return reasoningCopy(node.id);
    case 'message': return 'Model response';
    case 'context_delivery': {
      const toolName = (ref?.toolCall as { name?: string } | undefined)?.name;
      return toolName ? `Result from ${toolCopy(toolName, node.id)}` : 'Context delivered';
    }
    case 'tool_call': return toolCopy(node.label, node.id);
    case 'outcome': {
      const outcomes: Record<string, string> = {
        terminal_action: 'Action completed',
        observation: 'Observation recorded',
        no_action: 'No action taken',
        failure: 'Action failed',
        suggestion: 'Suggestion recorded',
      };
      return outcomes[node.label] ?? `Outcome: ${humanReason(node.label)}`;
    }
    case 'failure': return 'Failure';
    default: return humanReason(node.label);
  }
}

function rawText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['reasoning', 'analysis', 'thinking', 'text', 'content', 'summary']) {
      const nested = rawText(record[key]);
      if (nested) return nested;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function summaryFor(node: TraceNodeRecord, ref: Record<string, unknown> | undefined): string | undefined {
  if (node.nodeType === 'reasoning' || node.nodeType === 'message') {
    const raw = rawText(node.outputRef) ?? rawText(node.inputRef) ?? node.summary ?? undefined;
    return raw ? parseReasoningTrace(raw).summary : undefined;
  }
  if (node.nodeType === 'tool_call') {
    if (ref && typeof ref.toolCall === 'object' && ref.toolCall !== null) {
      const toolCall = ref.toolCall as { name?: string; resultJson?: string };
      if (typeof toolCall.resultJson === 'string') {
        const summary = toolSummaryFor(toolCall.resultJson, toolCall.name ?? node.label);
        if (summary !== undefined) return summary;
      }
    }
    return node.summary ?? undefined;
  }
  if (node.nodeType === 'context_delivery') {
    const estimatedTokens = node.metadata.estimatedTokens;
    const level = node.metadata.level;
    if (typeof estimatedTokens === 'number' && typeof level === 'string') return `${estimatedTokens.toLocaleString()} estimated tokens · ${level}`;
    return node.summary ?? undefined;
  }
  if (node.nodeType === 'provider_invocation') {
    const invocation = ref?.invocation as { reason?: string; status?: string } | undefined;
    if (invocation?.reason) {
      const state = invocation.status ? humanReason(invocation.status).toLowerCase() : '';
      return `${activityCopy(invocation.reason, node.id)}${state ? ` · ${state}` : ''}`;
    }
    return node.summary ?? undefined;
  }
  if (node.summary?.trim().toLowerCase() === node.label.trim().toLowerCase()) return undefined;
  return node.summary ?? undefined;
}

/** Provider call id embedded in persisted node metadata (tool focus key). */
function providerCallIdOf(node: TraceNodeRecord): string | undefined {
  const value = node.metadata.providerCallId;
  return typeof value === 'string' ? value : undefined;
}

function nodeOrderRank(node: TraceNodeVm): number {
  switch (node.kind) {
    case 'root': return 0;
    case 'trigger': return 10;
    case 'artifact': return 20; // context delivery
    case 'reasoning': return 30; // strategic reasoning (always before tool calls)
    case 'reasoning_step': return 35;
    case 'tool': return 40; // tool calls
    case 'output': return 50; // tool results / outcomes
    case 'error': return 60;
    default: return 100;
  }
}

/** Build the recursive trace tree from the persisted flat node list. */
export function buildV2TraceTree(
  input: ActivityTraceResponse,
  options?: { reasoningRows?: import('./committeeMoments.model.js').MomentReasoningRow[]; reasoningAvailable?: boolean }
): { root: TraceNodeVm } | undefined {
  const { nodes, refs } = input;
  if (nodes.length === 0) return undefined;
  const childrenOf = new Map<string, TraceNodeRecord[]>();
  let rootNode: TraceNodeRecord | undefined;
  for (const node of nodes) {
    if (node.parentNodeId === null) {
      rootNode = node;
      continue;
    }
    const list = childrenOf.get(node.parentNodeId) ?? [];
    list.push(node);
    childrenOf.set(node.parentNodeId, list);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a.ordinal - b.ordinal);
  const build = (node: TraceNodeRecord): TraceNodeVm => {
    const ref = refs[node.id];
    const children = (childrenOf.get(node.id) ?? []).map(build);
    // When the model supplied reasoning, unify it into the execution trace tree.
    // When no structured reasoning was recorded, represent the absence honestly.
    if (node.nodeType === 'provider_invocation') {
      const existingReasoning = children.filter((child) => child.kind === 'reasoning');
      if (options?.reasoningRows && options.reasoningRows.length > 0) {
        if (existingReasoning.length === 0) {
          for (const row of options.reasoningRows) {
            const parsed = parseReasoningTrace(row.content);
            children.unshift({
              id: row.id,
              kind: 'reasoning',
              label: reasoningCopy(row.id),
              summary: parsed.summary,
              status: 'completed',
              raw: row.content,
              children: [],
            });
          }
        } else {
          // Hydrate existing reasoning node with full raw content
          for (const rNode of existingReasoning) {
            if (!rNode.raw && options.reasoningRows[0]) {
              rNode.raw = options.reasoningRows[0].content;
              const parsed = parseReasoningTrace(rNode.raw);
              rNode.summary = parsed.summary;
              rNode.status = 'completed';
            }
          }
        }
      } else if (options?.reasoningAvailable !== true && existingReasoning.length === 0) {
        children.push({
          id: `${node.id}-reasoning`,
          kind: 'reasoning',
          label: 'No structured reasoning was provided by the model.',
          status: 'pending',
          children: [],
        });
      }
    }

    // Sort child nodes by natural execution lifecycle (Context -> Reasoning -> Tool Calls -> Output/Results)
    children.sort((a, b) => {
      const rankA = nodeOrderRank(a);
      const rankB = nodeOrderRank(b);
      if (rankA !== rankB) return rankA - rankB;
      if (a.startedAt && b.startedAt) {
        const timeDiff = a.startedAt.localeCompare(b.startedAt);
        if (timeDiff !== 0) return timeDiff;
      }
      return a.id.localeCompare(b.id);
    });

    const vm: TraceNodeVm = {
      id: node.nodeType === 'tool_call' || node.nodeType === 'context_delivery'
        ? `${node.nodeType === 'tool_call' ? 'tool' : 'artifact'}-${providerCallIdOf(node) ?? node.id}`
        : node.id,
      kind: kindFor(node),
      label: labelFor(node, ref),
      status: traceStatus(node.status),
      children,
    };
    if (node.startedAt) vm.startedAt = node.startedAt;
    if (node.completedAt) vm.finishedAt = node.completedAt;
    const summary = summaryFor(node, ref);
    if (summary !== undefined) vm.summary = summary;
    if (node.nodeType === 'tool_call' && ref && typeof ref.toolCall === 'object' && ref.toolCall !== null) {
      const toolCall = ref.toolCall as { argumentsJson?: string; resultJson?: string };
      if (typeof toolCall.argumentsJson === 'string' && toolCall.argumentsJson.trim() !== '') vm.inputPreview = { format: 'json', text: toolCall.argumentsJson, openActionLabel: 'Open request' };
      if (typeof toolCall.resultJson === 'string' && toolCall.resultJson.trim() !== '') vm.outputPreview = { format: 'json', text: toolCall.resultJson, openActionLabel: 'Open result' };
    }
    if (node.nodeType === 'reasoning' || node.nodeType === 'message') {
      const raw = rawText(node.outputRef) ?? rawText(node.inputRef) ?? (options?.reasoningRows?.[0]?.content);
      if (raw) {
        vm.raw = raw;
        vm.summary = parseReasoningTrace(raw).summary;
        vm.status = 'completed';
      }
    }
    return vm;
  };
  if (!rootNode) return undefined;
  const root = build(rootNode);
  return { root };
}



/** Activity summary for the inspector header, from the typed v2 detail (§19.2). */
export function activityTraceSummary(activity: ActivityRecord, attempt: AttemptRecord | undefined): { delegateId: string; title: string; status: string; startedAt: string; finishedAt?: string; step: number; committedAt?: string } {
  const delegateId = activity.actorId ?? '';
  const title = activityCopy(activity.activityType, activity.id);
  const status = activity.status;
  const startedAt = activity.startedAt;
  const finishedAt = activity.completedAt ?? undefined;
  const step = attempt?.intendedStepSeq ?? 0;
  const committedAt = activity.committedStepId !== null ? activity.completedAt ?? undefined : undefined;
  const summary: { delegateId: string; title: string; status: string; startedAt: string; finishedAt?: string; step: number; committedAt?: string } = { delegateId, title, status, startedAt, step };
  if (finishedAt !== undefined) summary.finishedAt = finishedAt;
  if (committedAt !== undefined) summary.committedAt = committedAt;
  return summary;
}
