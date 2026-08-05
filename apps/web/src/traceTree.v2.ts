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
import type { ActivityTraceResponse, TraceNodeRecord } from './types.js';
import { toolSummaryFor, traceStatus, type TraceNodeKind, type TraceNodeVm } from './committeeWorkspace.model.js';
import { ambientLabel } from './present.js';

function kindFor(node: TraceNodeRecord): TraceNodeKind {
  switch (node.nodeType) {
    case 'activity_root': return 'root';
    case 'trigger': return 'trigger';
    case 'provider_invocation': return 'context';
    case 'context_delivery': return 'artifact';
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
    case 'trigger': return `Trigger: ${node.label}`;
    case 'provider_invocation': return 'Context read / state inspection';
    case 'context_delivery': {
      const toolName = (ref?.toolCall as { name?: string } | undefined)?.name;
      return `Artifact: ${toolName ?? node.label ?? 'tool result'}`;
    }
    case 'tool_call': return `Tool: ${node.label}`;
    case 'outcome': return `Outcome: ${node.label}`;
    case 'failure': return 'Failure';
    default: return node.label;
  }
}

function summaryFor(node: TraceNodeRecord, ref: Record<string, unknown> | undefined): string | undefined {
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
    if (invocation?.reason) return `Invocation ${invocation.reason} · ${invocation.status ?? ''}`.trim();
    return node.summary ?? undefined;
  }
  return node.summary ?? undefined;
}

/** Provider call id embedded in persisted node metadata (tool focus key). */
function providerCallIdOf(node: TraceNodeRecord): string | undefined {
  const value = node.metadata.providerCallId;
  return typeof value === 'string' ? value : undefined;
}

/** Build the recursive trace tree from the persisted flat node list. */
export function buildV2TraceTree(input: ActivityTraceResponse): { root: TraceNodeVm } | undefined {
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
    // The inspector always shows a reasoning cycle row per invocation;
    // persistable reasoning nodes win, an empty synthetic row preserves the
    // "no structured reasoning" copy for runs that recorded none.
    if (node.nodeType === 'provider_invocation' && !children.some((child) => child.kind === 'reasoning')) {
      children.push({
        id: `${node.id}-reasoning`,
        kind: 'reasoning',
        label: 'Reasoning cycle',
        status: 'success',
        children: [],
      });
    }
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
    return vm;
  };
  if (!rootNode) return undefined;
  const root = build(rootNode);
  // The inspector renders rows at depth ≤ 2 with only root pre-expanded
  // (spec §41): the legacy tree keeps every row a direct child of the root.
  // Persisted traces nest tool/context nodes under their invocation node, so
  // flatten them to siblings of the context row, preserving creation order.
  const flattened: TraceNodeVm[] = [];
  for (const child of root.children) {
    flattened.push(child);
    if (child.kind === 'context' && child.children.length > 0) {
      flattened.push(...child.children.map((grand) => ({ ...grand, children: [] })));
      child.children = [];
    }
  }
  root.children = flattened;
  return { root };
}

/** Activity summary for the inspector header, from the v2 detail. */
export function activityTraceSummary(activity: Record<string, unknown>, attempt: Record<string, unknown> | undefined): { delegateId: string; title: string; status: string; startedAt: string; finishedAt?: string; step: number; committedAt?: string } {
  const delegateId = typeof activity.actor_id === 'string' ? activity.actor_id : '';
  const title = typeof activity.activity_type === 'string' ? activity.activity_type : 'activity';
  const status = typeof activity.status === 'string' ? activity.status : 'scheduled';
  const startedAt = typeof activity.started_at === 'string' ? activity.started_at : new Date(0).toISOString();
  const finishedAt = typeof activity.completed_at === 'string' ? activity.completed_at : undefined;
  const step = typeof attempt?.intended_step_seq === 'number' ? attempt.intended_step_seq : 0;
  const committedAt = typeof activity.committed_step_id === 'string' ? activity.completed_at : undefined;
  const summary: { delegateId: string; title: string; status: string; startedAt: string; finishedAt?: string; step: number; committedAt?: string } = { delegateId, title, status, startedAt, step };
  if (finishedAt !== undefined) summary.finishedAt = finishedAt;
  if (typeof committedAt === 'string') summary.committedAt = committedAt;
  return summary;
}
