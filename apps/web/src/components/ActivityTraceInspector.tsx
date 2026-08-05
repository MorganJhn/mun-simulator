import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowRightCircle,
  Brain,
  Database,
  FileText,
  Landmark,
  Loader2,
  OctagonAlert,
  RefreshCw,
  Workflow,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import type { ContextReading, Delegate, Invocation, InvocationTrace, TraceEvent } from '../types.js';
import { formatTime } from '../lib.js';
import { durationLabel, statusTone } from '../present.js';
import type { ActivityTraceVm, TraceNodeVm, TracePreviewVm } from '../committeeWorkspace.model.js';
import { buildActivityTrace } from '../committeeWorkspace.model.js';
import { CodeViewer, StatusIndicator } from './primitives.js';
import { FlagAvatar } from './CommitteeStream.js';
import '../styles/workspace.css';

export type ActivityTraceInspectorProps = {
  activity: Invocation;
  delegates: Delegate[];
  publicEvents: TraceEvent[];
  context: ContextReading[];
  traces: InvocationTrace[];
  omniscient: boolean;
  expandedIds: Set<string>;
  collapsedIds: Set<string>;
  focusToolCallId: string | undefined;
  onToggle: (node: TraceNodeVm) => void;
  onClose: () => void;
  onSelectDelegate: (delegateId: string) => void;
  onRetry: () => void;
  overlay?: boolean;
};

/** Default expansion (§19.1): root, reasoning cycle, draft, output, running path. */
export function defaultExpanded(node: TraceNodeVm, focusToolCallId?: string | undefined): boolean {
  if (node.kind === 'root' || node.kind === 'reasoning_cycle' || node.kind === 'draft' || node.kind === 'output') return true;
  if (node.status === 'running') return true;
  if (focusToolCallId !== undefined && (node.id === `tool-${focusToolCallId}` || node.id === `draft-${focusToolCallId}`)) return true;
  return false;
}

/** Right-column inspector: SELECTED ACTIVITY TRACE + summary + recursive tree (§17-19). */
export function ActivityTraceInspector({ activity, delegates, publicEvents, context, traces, omniscient, expandedIds, collapsedIds, focusToolCallId, onToggle, onClose, onSelectDelegate, onRetry, overlay = false }: ActivityTraceInspectorProps) {
  const delegate = delegates.find((item) => item.id === activity.delegate_id);
  const country = delegate?.country ?? activity.delegate_id;
  const reading = context.find((item) => item.invocationId === activity.id);
  const trace = traces.find((item) => item.invocationId === activity.id);
  const built = useMemo<ActivityTraceVm | undefined>(() => buildActivityTrace(activity, trace, reading, publicEvents), [activity, trace, reading, publicEvents]);

  const [viewer, setViewer] = useState<{ title: string; value: string } | undefined>(undefined);

  const loading = traces.length === 0 && activity.status === 'running';

  return (
    <section className="inspector" aria-label="Activity trace inspector">
      {!overlay ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">SELECTED ACTIVITY TRACE</span>
          <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><X size={16} /></button>
        </header>
      ) : null}

      <div className="inspector__summary">
        <FlagAvatar country={country} size={28} />
        <div className="inspector__summary-main">
          <span className="inspector__country">{country}</span>
          <span className="inspector__title">{built?.title ?? activity.reason}</span>
        </div>
        <StatusIndicator tone={statusTone(activity.status)} label={built?.status ?? activity.status} />
      </div>
      <p className="inspector__meta mono">
        Started {formatTime(activity.created_at)} · {durationLabel(activity.created_at, built?.finishedAt)} elapsed
      </p>

      {built ? (
        <TraceTree
          node={built.root}
          depth={0}
          ancestorContinuation={[]}
          expandedIds={expandedIds}
          collapsedIds={collapsedIds}
          focusToolCallId={focusToolCallId}
          onToggle={onToggle}
          onOpenViewer={(title, value) => setViewer({ title, value })}
        />
      ) : loading ? (
        <div className="inspector__skeleton" aria-label="Loading trace">
          {[0, 1, 2, 2, 3].map((indent, index) => (
            <span key={index} className="inspector__skeleton-line" style={{ marginLeft: indent * 20 }} />
          ))}
        </div>
      ) : (
        <div className="inspector__unavailable">
          <p>No execution trace was recorded for this activity.</p>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry}><RefreshCw size={13} />Retry</button>
        </div>
      )}

      {!omniscient ? (
        <p className="inspector__private-note">Private execution traces are unavailable in Public View.</p>
      ) : null}

      <CodeViewer
        open={viewer !== undefined}
        onClose={() => setViewer(undefined)}
        title={viewer?.title ?? 'Payload'}
        kind="json"
        value={viewer?.value ?? ''}
      />
    </section>
  );
}

/** One recursive trace node with connector gutter (§18). */
function TraceTreeNodeInner({ node, depth, ancestorContinuation, expandedIds, collapsedIds, focusToolCallId, onToggle, onOpenViewer }: {
  node: TraceNodeVm;
  depth: number;
  ancestorContinuation: boolean[];
  expandedIds: Set<string>;
  collapsedIds: Set<string>;
  focusToolCallId: string | undefined;
  onToggle: (node: TraceNodeVm) => void;
  onOpenViewer: (title: string, value: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const expanded = expandedIds.has(node.id) ? true : collapsedIds.has(node.id) ? false : defaultExpanded(node, focusToolCallId);
  const focused = focusToolCallId !== undefined && (node.id === `tool-${focusToolCallId}` || node.id === `draft-${focusToolCallId}`);
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ block: 'center' });
  }, [focused]);

  const lines: ReactNode[] = [];
  for (let i = 0; i < depth; i += 1) {
    const draw = i === depth - 1 || ancestorContinuation[i] === true;
    if (draw) {
      lines.push(<span key={`v${i}`} className="trace-line trace-line--v" style={{ left: i * 20 + 8 }} />);
    }
  }

  return (
    <div className="trace-node">
      <div
        ref={rowRef}
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={hasChildren ? expanded : undefined}
        aria-selected={focused || undefined}
        id={node.id}
        className={`trace-node__row${focused ? ' is-focused' : ''}`}
        style={{ paddingLeft: depth * 20 }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight' && hasChildren && !expanded) {
            event.preventDefault();
            onToggle(node);
          }
          if (event.key === 'ArrowLeft' && hasChildren && expanded) {
            event.preventDefault();
            onToggle(node);
          }
        }}
      >
        {lines}
        {depth > 0 ? <span className="trace-line trace-line--h" style={{ left: (depth - 1) * 20 + 8 }} /> : null}
        {hasChildren ? (
          <button
            type="button"
            className="trace-node__toggle"
            aria-label={expanded ? 'Collapse trace node' : 'Expand trace node'}
            onClick={() => onToggle(node)}
          >
            <span className={`trace-node__chevron${expanded ? ' is-open' : ''}`} aria-hidden="true" />
          </button>
        ) : (
          <span className="trace-node__toggle-spacer" aria-hidden="true" />
        )}
        <TraceNodeIcon kind={node.kind} status={node.status} />
        <div className="trace-node__content">
          <div className="trace-node__primary">
            <span className={`trace-node__label trace-node__label--${node.kind}`}>{node.label}</span>
            {node.finishedAt ? <span className="trace-node__duration mono">{durationLabel(node.startedAt, node.finishedAt, node.durationMs)}</span> : null}
            <TraceStatus status={node.status} />
          </div>
          {node.summary ? <div className="trace-node__summary">{node.summary}</div> : null}
          {expanded && node.inputPreview ? <TracePreview title="Input" preview={node.inputPreview} onOpenViewer={onOpenViewer} /> : null}
          {expanded && node.outputPreview ? <TracePreview title="Output" preview={node.outputPreview} onOpenViewer={onOpenViewer} /> : null}
          {expanded && node.kind === 'reasoning_cycle' && node.children.length === 0 ? (
            <p className="trace-node__unavailable">No reasoning trace was emitted for this activity.</p>
          ) : null}
        </div>
      </div>
      {hasChildren && expanded ? (
        <div role="group">
          {node.children.map((child, index) => (
            <TraceTreeNodeInner
              key={child.id}
              node={child}
              depth={depth + 1}
              ancestorContinuation={[...ancestorContinuation, index < node.children.length - 1]}
              expandedIds={expandedIds}
              collapsedIds={collapsedIds}
              focusToolCallId={focusToolCallId}
              onToggle={onToggle}
              onOpenViewer={onOpenViewer}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function TraceTree({ node, depth, ancestorContinuation, expandedIds, collapsedIds, focusToolCallId, onToggle, onOpenViewer }: {
  node: TraceNodeVm;
  depth: number;
  ancestorContinuation: boolean[];
  expandedIds: Set<string>;
  collapsedIds: Set<string>;
  focusToolCallId: string | undefined;
  onToggle: (node: TraceNodeVm) => void;
  onOpenViewer: (title: string, value: string) => void;
}) {
  return (
    <div className="trace-tree" role="tree" aria-label="Activity execution trace">
      <TraceTreeNodeInner
        node={node}
        depth={depth}
        ancestorContinuation={ancestorContinuation}
        expandedIds={expandedIds}
        collapsedIds={collapsedIds}
        focusToolCallId={focusToolCallId}
        onToggle={onToggle}
        onOpenViewer={onOpenViewer}
      />
    </div>
  );
}

/** Node-kind icon with the spec's semantic colors (§18.5). */
export function TraceNodeIcon({ kind, status }: { kind: TraceNodeVm['kind']; status: TraceNodeVm['status'] }) {
  switch (kind) {
    case 'root':
      return <Workflow size={14} className="trace-icon trace-icon--purple" aria-hidden="true" />;
    case 'trigger':
      return <Zap size={13} className="trace-icon trace-icon--blue" aria-hidden="true" />;
    case 'context':
      return <Database size={13} className="trace-icon trace-icon--blue" aria-hidden="true" />;
    case 'reasoning_cycle':
      return <Brain size={13} className="trace-icon trace-icon--purple" aria-hidden="true" />;
    case 'reasoning_step':
      return <span className="trace-icon trace-icon--dot trace-icon--purple" aria-hidden="true" />;
    case 'tool_call':
      return <Wrench size={13} className="trace-icon trace-icon--green" aria-hidden="true" />;
    case 'draft':
      return <FileText size={13} className="trace-icon trace-icon--purple" aria-hidden="true" />;
    case 'output':
      return <ArrowRightCircle size={13} className="trace-icon trace-icon--blue" aria-hidden="true" />;
    case 'error':
      return <OctagonAlert size={13} className="trace-icon trace-icon--red" aria-hidden="true" />;
    case 'system':
      return <Landmark size={13} className="trace-icon trace-icon--gray" aria-hidden="true" />;
  }
}

/** Status visual (§18.4). */
export function TraceStatus({ status }: { status: TraceNodeVm['status'] }) {
  if (status === 'running') return <span className="trace-status trace-status--running"><Loader2 size={12} className="spin" />running</span>;
  return <span className={`trace-status trace-status--${status}`}>{status}</span>;
}

/** Compact input/output preview (§19.2). */
function TracePreview({ title, preview, onOpenViewer }: { title: string; preview: TracePreviewVm; onOpenViewer: (title: string, value: string) => void }) {
  const text = preview.text ?? '';
  const snippet = text.length > 220 ? `${text.slice(0, 220)}…` : text;
  const hasViewer = preview.openActionLabel !== undefined && text.length > 0;
  return (
    <div className={`trace-preview trace-preview--${preview.format}`}>
      <span className="trace-preview__title">{title}</span>
      {preview.keyValues ? (
        <dl className="trace-preview__kv">
          {preview.keyValues.map((row, index) => (
            <div key={index}><dt>{row.label}</dt><dd>{row.value}</dd></div>
          ))}
        </dl>
      ) : snippet ? (
        <pre className="trace-preview__text">{snippet}</pre>
      ) : (
        <span className="trace-preview__empty">No payload recorded.</span>
      )}
      {hasViewer ? (
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => onOpenViewer(preview.resourceId ?? 'Payload', text)}>
          {preview.openActionLabel}
        </button>
      ) : null}
    </div>
  );
}

export type { TraceNodeVm };
