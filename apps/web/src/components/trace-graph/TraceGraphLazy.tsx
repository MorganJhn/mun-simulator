/**
 * Trace graph explorer — lazy module (ui-revamp §11.3).
 *
 * This module is the ONLY importer of `@xyflow/react` and its stylesheet.
 * Vite code-splits it (and this stylesheet) into an async chunk, so the
 * initial bundle never contains React Flow — verified in Stage 10 bundle
 * evidence. The graph is an observability surface: top-to-bottom layout,
 * auto-fit on open, branch collapse, running-edge animation (disabled under
 * prefers-reduced-motion), and node selection opening a detail panel.
 */
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { ReactFlow, Background, Controls, useNodesState, useEdgesState, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import { X } from 'lucide-react';
import '@xyflow/react/dist/style.css';
import '../../styles/trace-graph.css';
import type { TraceNodeKind, TraceNodeStatus, TraceNodeVm } from '../../committeeWorkspace.model.js';

const KIND_LABEL: Record<TraceNodeKind, string> = {
  root: 'Activity',
  trigger: 'Trigger',
  context: 'Context',
  reasoning: 'Reasoning',
  reasoning_step: 'Reasoning',
  tool: 'Tool',
  artifact: 'Artifact',
  output: 'Output',
  error: 'Error',
};

const HORIZONTAL = 220;
const VERTICAL = 88;

export type TraceGraphNodeData = {
  kind: TraceNodeKind;
  label: string;
  status: TraceNodeStatus;
  summary?: string;
  raw?: string;
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
  collapsedCount: number;
};

export type TraceGraphNode = Node<TraceGraphNodeData, 'traceNode'>;

/** Deterministic leaf-slot layout: leaves take consecutive slots; every
 * internal node sits centered over the span of its leaves. */
function layoutTree(root: TraceNodeVm): { nodes: TraceGraphNode[]; edges: Edge[] } {
  const leaves: string[] = [];
  const firstLeaf = new Map<string, number>();
  const lastLeaf = new Map<string, number>();
  const depthOf = new Map<string, number>();

  const walk = (node: TraceNodeVm, depth: number): void => {
    depthOf.set(node.id, depth);
    if (node.children.length === 0) {
      leaves.push(node.id);
      firstLeaf.set(node.id, leaves.length - 1);
      lastLeaf.set(node.id, leaves.length - 1);
    }
    for (const child of node.children) walk(child, depth + 1);
    if (node.children.length > 0) {
      const firsts = node.children.map((child) => firstLeaf.get(child.id) ?? 0);
      const lasts = node.children.map((child) => lastLeaf.get(child.id) ?? 0);
      firstLeaf.set(node.id, Math.min(...firsts));
      lastLeaf.set(node.id, Math.max(...lasts));
    }
  };
  walk(root, 0);

  const nodes: TraceGraphNode[] = [];
  const edges: Edge[] = [];
  for (const node of walkNodes(root)) {
    const first = firstLeaf.get(node.id) ?? 0;
    const last = lastLeaf.get(node.id) ?? 0;
    nodes.push({
      id: node.id,
      type: 'traceNode',
      position: { x: ((first + last) / 2) * HORIZONTAL, y: (depthOf.get(node.id) ?? 0) * VERTICAL },
      data: {
        kind: node.kind,
        label: node.label,
        status: node.status,
        ...(node.summary !== undefined ? { summary: node.summary } : {}),
        ...(node.raw !== undefined ? { raw: node.raw } : {}),
        ...(node.durationMs !== undefined ? { durationMs: node.durationMs } : {}),
        ...(node.startedAt !== undefined ? { startedAt: node.startedAt } : {}),
        ...(node.finishedAt !== undefined ? { finishedAt: node.finishedAt } : {}),
        collapsedCount: 0,
      },
    });
    for (const child of node.children) {
      edges.push({
        id: `${node.id}->${child.id}`,
        source: node.id,
        target: child.id,
        className: `trace-edge${child.status === 'running' ? ' trace-edge--running' : ''}`,
      });
    }
  }
  return { nodes, edges };
}

function* walkNodes(node: TraceNodeVm): Generator<TraceNodeVm> {
  yield node;
  for (const child of node.children) yield* walkNodes(child);
}

function TraceGraphNodeCard({ data, selected }: NodeProps<TraceGraphNode>) {
  const tone = data.status === 'error' ? 'is-error' : data.status === 'running' ? 'is-running' : '';
  return (
    <div className={`trace-graph-node trace-graph-node--${data.kind} ${tone}${selected ? ' is-selected' : ''}`}>
      <div className="trace-graph-node__head">
        <span className="trace-graph-node__kind">{KIND_LABEL[data.kind]}</span>
        <span className="trace-graph-node__status-dot" data-status={data.status} />
      </div>
      <div className="trace-graph-node__label">{data.label}</div>
      {data.summary ? <div className="trace-graph-node__summary">{data.summary}</div> : null}
      {data.collapsedCount > 0 ? <span className="trace-graph-node__collapse-badge">+{data.collapsedCount} hidden</span> : null}
    </div>
  );
}

const nodeTypes: NodeTypes = { traceNode: TraceGraphNodeCard };

/** §11.3 branch collapse: hiding a node hides its whole subtree; the parent
 * card carries a "+N hidden" badge. Collapse is a graph-surface control —
 * the inspector tree's own expansion state is untouched. */
function useCollapsedVisibility(root: TraceNodeVm, laidNodes: TraceGraphNode[], laidEdges: Edge[], collapsed: Set<string>): { nodes: TraceGraphNode[]; edges: Edge[] } {
  return useMemo(() => {
    const visible = new Set<string>();
    const walk = (node: TraceNodeVm): void => {
      visible.add(node.id);
      if (collapsed.has(node.id)) return;
      for (const child of node.children) walk(child);
    };
    walk(root);
    const hiddenTotal = (node: TraceNodeVm): number => {
      if (collapsed.has(node.id)) return 1 + node.children.reduce((sum, child) => sum + hiddenTotal(child), 0);
      return node.children.reduce((sum, child) => sum + hiddenTotal(child), 0);
    };
    const badge = new Map<string, number>();
    for (const node of walkNodes(root)) if (collapsed.has(node.id)) badge.set(node.id, hiddenTotal(node));
    const nodes = laidNodes.map((node) => ({ ...node, hidden: !visible.has(node.id), data: { ...node.data, collapsedCount: badge.get(node.id) ?? 0 } }));
    const edges = laidEdges.filter((edge) => visible.has(edge.source) && visible.has(edge.target));
    return { nodes, edges };
  }, [laidNodes, laidEdges, collapsed, root]);
}

export function TraceGraphLazy({ root }: { root: TraceNodeVm }) {
  const { nodes: laidNodes, edges: laidEdges } = useMemo(() => layoutTree(root), [root]);  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const { nodes, edges } = useCollapsedVisibility(root, laidNodes, laidEdges, collapsed);
  const [selected, setSelected] = useState<TraceGraphNodeData | undefined>(undefined);

  // Controlled flow state: sync collapse/hidden changes without disturbing
  // user selection (nodes are not draggable; positions never change).
  const [flowNodes, setFlowNodes, onNodesChange] = useNodesState<TraceGraphNode>(nodes);
  const [flowEdges, setFlowEdges, onEdgesChange] = useEdgesState<Edge>(edges);
  useEffect(() => {
    setFlowNodes((current) => current.map((node) => {
      const updated = nodes.find((item) => item.id === node.id);
      if (!updated) return node;
      return { ...node, hidden: updated.hidden ?? false, data: { ...node.data, collapsedCount: updated.data.collapsedCount } };
    }));
    setFlowEdges((current) => current.filter((edge) => {
      const source = nodes.find((item) => item.id === edge.source);
      const target = nodes.find((item) => item.id === edge.target);
      return source !== undefined && target !== undefined && !source.hidden && !target.hidden;
    }));
  }, [nodes, edges, setFlowNodes, setFlowEdges]);

  const onNodeClick = (_event: ReactMouseEvent, node: TraceGraphNode): void => {
    if (node.data.kind === 'tool' || node.data.kind === 'artifact' || node.data.kind === 'reasoning' || node.data.kind === 'context' || node.data.kind === 'output' || node.data.kind === 'error') {
      setSelected(node.data);
      return;
    }
    // §11.3: non-leaf structural nodes toggle their branch instead.
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      return next;
    });
  };

  return (
    <div className="trace-graph-overlay__canvas">
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.12 }}
        minZoom={0.2}
        maxZoom={1.6}
        onNodeClick={onNodeClick}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
        proOptions={{ hideAttribution: false }}
      >
        <Background gap={22} color="#dfe2e5" />
        <Controls showInteractive={false} />
      </ReactFlow>
      {selected ? (
        <div className="trace-graph-detail" role="region" aria-label="Trace node detail">
          <div className="trace-graph-detail__head">
            <span className="trace-graph-detail__title">{KIND_LABEL[selected.kind]} — {selected.label}</span>
            <button type="button" className="btn btn--icon btn--sm" aria-label="Close node detail" onClick={() => setSelected(undefined)}><X size={14} /></button>
          </div>
          <div className="trace-graph-detail__body">
            <div className="trace-graph-detail__row"><span className="trace-graph-detail__row-label">Status</span><span className="trace-graph-detail__row-value">{selected.status}</span></div>
            {selected.durationMs !== undefined ? <div className="trace-graph-detail__row"><span className="trace-graph-detail__row-label">Duration</span><span className="trace-graph-detail__row-value">{selected.durationMs} ms</span></div> : null}
            {selected.summary ? <div className="trace-graph-detail__row"><span className="trace-graph-detail__row-label">Summary</span><span className="trace-graph-detail__row-value">{selected.summary}</span></div> : null}
            {selected.raw !== undefined ? <pre className="trace-graph-detail__raw">{selected.raw}</pre> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default TraceGraphLazy;
