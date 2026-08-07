import type { ActivityTraceResponse, TraceNodeRecord } from '../types.js';

/** Trace graph mapping (ui-revamp §11.3): persisted nodes only — the graph
 * NEVER fabricates nodes absent from the trace data. Pure — unit tested. */

export type GraphNodeKind =
  | 'trigger'
  | 'context'
  | 'reasoning'
  | 'tool'
  | 'artifact'
  | 'output'
  | 'error';

export type TraceGraphNode = {
  id: string;
  activityId: string;
  kind: GraphNodeKind;
  label: string;
  summary: string | null;
  status: string;
  parentId: string | null;
  ordinal: number;
};

export type TraceGraph = {
  nodes: TraceGraphNode[];
  edges: Array<{ source: string; target: string }>;
  rootId: string | null;
};

/** Map a persisted trace to a graph node set. Only nodes whose nodeType is
 * recognized are mapped; unknown types are dropped rather than guessed. */
export function buildTraceGraph(response: ActivityTraceResponse): TraceGraph {
  const nodes: TraceGraphNode[] = [];
  const edges: Array<{ source: string; target: string }> = [];
  let rootId: string | null = null;

  for (const record of response.nodes) {
    const kind = graphKindFor(record.nodeType);
    if (kind === null) continue;
    if (record.parentNodeId === null && rootId === null) rootId = record.id;
    nodes.push({
      id: record.id,
      activityId: record.activityId,
      kind,
      label: record.label,
      summary: record.summary,
      status: record.status,
      parentId: record.parentNodeId,
      ordinal: record.ordinal,
    });
    if (record.parentNodeId !== null) {
      edges.push({ source: record.parentNodeId, target: record.id });
    }
  }
  return { nodes, edges, rootId };
}

/** Persisted nodeType → graph kind. Null when the type is unknown (dropped —
 * never invented). */
export function graphKindFor(nodeType: string): GraphNodeKind | null {
  switch (nodeType) {
    case 'trigger':
    case 'opportunity':
      return 'trigger';
    case 'context':
    case 'context_payload':
      return 'context';
    case 'reasoning':
    case 'reasoning_step':
      return 'reasoning';
    case 'tool':
    case 'tool_call':
      return 'tool';
    case 'artifact':
    case 'draft':
      return 'artifact';
    case 'output':
    case 'terminal':
      return 'output';
    case 'error':
      return 'error';
    default:
      return null;
  }
}

export const GRAPH_NODE_KIND_LABEL: Record<GraphNodeKind, string> = {
  trigger: 'Trigger',
  context: 'Context',
  reasoning: 'Reasoning',
  tool: 'Tool',
  artifact: 'Artifact',
  output: 'Output',
  error: 'Error',
};

/** Node status tone for graph rendering. */
export function graphNodeTone(status: string): 'success' | 'error' | 'running' | 'pending' {
  switch (status) {
    case 'success':
    case 'completed':
      return 'success';
    case 'error':
    case 'failed':
      return 'error';
    case 'running':
    case 'started':
      return 'running';
    default:
      return 'pending';
  }
}
