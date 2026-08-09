import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  ArrowRightCircle,
  Brain,
  Database,
  FileText,
  Loader2,
  OctagonAlert,
  RefreshCw,
  Workflow,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import type { Delegate, Invocation } from '../types.js';
import { formatClock, formatTime } from '../lib.js';
import { activityCopy, durationLabel, reasoningCopy, statusTone, title } from '../present.js';
import type { ActivityTraceVm, TraceNodeVm, TracePreviewVm } from '../committeeWorkspace.model.js';
import type { MomentReasoningRow } from '../committeeMoments.model.js';
import { parseReasoningTrace } from '../view-models/reasoningTrace.js';
import { CodeViewer, StatusIndicator } from './primitives.js';
import { OpenTraceGraphButton } from './trace-graph/TraceGraphExplorer.js';
import { FlagAvatar } from './workspace/ProceedingsStream.js';
import '../styles/workspace.css';

export type ActivityTraceInspectorProps = {
  activity: Invocation;
  trace: ActivityTraceVm | undefined;
  delegates: Delegate[];
  /** The activity belongs to a prior step (spec §36). */
  historical: boolean;
  /** The run itself is completed or failed (spec §7). */
  terminal: boolean;
  loading: boolean;
  traceError: boolean;
  expandedIds: Set<string>;
  collapsedIds: Set<string>;
  focusToolCallId: string | undefined;
  reasoningRows: MomentReasoningRow[];
  focusReasoningId: string | undefined;
  onToggle: (node: TraceNodeVm) => void;
  onClose: () => void;
  onSelectDelegate: (delegateId: string) => void;
  onRetry: () => void;
  overlay?: boolean;
  /** The parent activity inspector owns identity, tabs, and close actions. */
  embedded?: boolean;
};

/** Default expansion (spec §41): root, running, error, focused ancestry. */
export function defaultExpanded(node: TraceNodeVm, focusToolCallId?: string | undefined): boolean {
  if (node.kind === 'root' || node.kind === 'output') return true;
  if (node.status === 'running' || node.status === 'error') return true;
  if (focusToolCallId !== undefined && (node.id === `tool-${focusToolCallId}` || node.id === `artifact-${focusToolCallId}`)) return true;
  return false;
}

/** Right-column inspector: sticky title + summary + recursive tree (spec §35-41). */
export function ActivityTraceInspector({ activity, trace, delegates, historical, terminal, loading, traceError, expandedIds, collapsedIds, focusToolCallId, reasoningRows, focusReasoningId, onToggle, onClose, onRetry, overlay = false, embedded = false }: ActivityTraceInspectorProps) {
  const delegate = delegates.find((item) => item.id === activity.delegate_id);
  const country = delegate?.country ?? activity.delegate_id;
  const [viewer, setViewer] = useState<{ title: string; value: string; kind?: string } | undefined>(undefined);
  // Spec §41: the focused node's ANCESTRY is expanded so the tool/artifact
  // row is actually rendered (completed invocation parents collapse by
  // default); the focused row itself carries the is-focused highlight.
  const focusAncestorIds = useMemo(() => {
    if (focusToolCallId === undefined || !trace) return new Set<string>();
    const target = `tool-${focusToolCallId}`;
    const artifactTarget = `artifact-${focusToolCallId}`;
    const ancestors: string[] = [];
    const walk = (node: TraceNodeVm, chain: string[]): boolean => {
      if (node.id === target || node.id === artifactTarget) { ancestors.push(...chain); return true; }
      for (const child of node.children) if (walk(child, [...chain, node.id])) return true;
      return false;
    };
    walk(trace.root, []);
    return new Set(ancestors);
  }, [focusToolCallId, trace]);

  const statusLabel = (() => {
    const base = trace ? title(trace.status) : title(activity.status);
    if (trace) return `${base} · Step ${trace.step}`;
    return base;
  })();
  const historicLabel = historical ? 'Historical activity' : terminal ? 'Completed activity' : undefined;

  const timingLine = useMemo(() => {
    if (!trace) return undefined;
    if (trace.status === 'running') {
      return `Started ${formatTime(trace.startedAt)}`;
    }
    const duration = durationLabel(trace.startedAt, trace.finishedAt);
    if (trace.committedAt && trace.committedAt >= trace.startedAt) {
      return `Executed ${formatClock(trace.startedAt)} · Committed ${formatClock(trace.committedAt)} · Duration ${duration}`;
    }
    return `Executed ${formatClock(trace.startedAt)} · Duration ${duration}`;
  }, [trace]);

  return (
    <section className={`inspector${embedded ? ' inspector--embedded-trace' : ''}`} aria-label="Activity trace inspector">
      {!overlay && !embedded ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">SELECTED ACTIVITY TRACE</span>
          <span className="inspector__header-actions">
            <OpenTraceGraphButton trace={trace} />
            <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><X size={16} /></button>
          </span>
        </header>
      ) : null}

      {!embedded ? (
        <>
          <div className="inspector__summary">
            <FlagAvatar country={country} size={28} />
            <div className="inspector__summary-main">
              <span className="inspector__country">{country}</span>
              <span className="inspector__title">{activityCopy(trace?.title ?? activity.reason, activity.id)}</span>
            </div>
            <div className="inspector__summary-status">
              {historicLabel ? <span className="inspector__historic">{historicLabel}</span> : null}
              <StatusIndicator tone={statusTone(activity.status)} label={statusLabel} />
            </div>
          </div>
          {timingLine ? <p className="inspector__meta mono">{timingLine}</p> : null}
        </>
      ) : null}

      {reasoningRows.length > 0 ? <RawReasoningRecords rows={reasoningRows} focusReasoningId={focusReasoningId} /> : null}

      {trace ? (
        <TraceTree
          node={trace.root}
          depth={0}
          ancestorContinuation={[]}
          expandedIds={expandedIds}
          collapsedIds={collapsedIds}
          focusToolCallId={focusToolCallId}
          focusAncestorIds={focusAncestorIds}
          onToggle={onToggle}
          onOpenViewer={(titleValue, value, kind) => setViewer({ title: titleValue, value, ...(kind !== undefined ? { kind } : {}) })}
        />
      ) : loading ? (
        <div className="inspector__skeleton" aria-label="Loading trace">
          {[0, 1, 2, 2, 3].map((indent, index) => (
            <span key={index} className="inspector__skeleton-line" style={{ marginLeft: indent * 20 }} />
          ))}
        </div>
      ) : traceError ? (
        <div className="inspector__unavailable">
          <p>Trace could not be loaded.</p>
          {onRetry ? <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry}><RefreshCw size={13} />Retry</button> : null}
        </div>
      ) : (
        <div className="inspector__unavailable">
          <p>No execution trace was recorded for this activity.</p>
          {onRetry ? <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry}><RefreshCw size={13} />Retry</button> : null}
        </div>
      )}

      <CodeViewer
        open={viewer !== undefined}
        onClose={() => setViewer(undefined)}
        title={viewer?.title ?? 'Payload'}
        kind={viewer?.kind ?? 'json'}
        value={viewer?.value ?? ''}
      />
    </section>
  );
}


function RawReasoningRecords({ rows, focusReasoningId }: { rows: MomentReasoningRow[]; focusReasoningId: string | undefined }) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set(focusReasoningId ? [focusReasoningId] : []));
  const [viewModes, setViewModes] = useState<Record<string, 'formatted' | 'raw'>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!focusReasoningId) return;
    setExpandedIds((current) => new Set(current).add(focusReasoningId));
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-reasoning-record="${CSS.escape(focusReasoningId)}"]`)?.scrollIntoView({ block: 'center' });
    });
  }, [focusReasoningId]);

  const handleCopy = (id: string, text: string, e: React.MouseEvent) => {
    e.stopPropagation();
    copyText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const toggleViewMode = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setViewModes((prev) => ({
      ...prev,
      [id]: prev[id] === 'raw' ? 'formatted' : 'raw',
    }));
  };

  return (
    <section className="inspector-reasoning" aria-label="Provider reasoning traces">
      <header className="inspector-reasoning__header">
        <span><Brain size={13} />Reasoning</span>
        <span className="inspector-reasoning__count-badge">{rows.length} {rows.length === 1 ? 'record' : 'records'}</span>
      </header>
      {rows.map((row) => {
        const expanded = expandedIds.has(row.id);
        const readable = parseReasoningTrace(row.content);
        const tokenTotal = (row.usage?.inputTokens ?? 0) + (row.usage?.outputTokens ?? 0);
        const viewMode = viewModes[row.id] ?? 'formatted';
        const isCopied = copiedId === row.id;

        return (
          <article key={row.id} data-reasoning-record={row.id} className={`inspector-reasoning__record${focusReasoningId === row.id ? ' is-focused' : ''}`}>
            <div
              className="inspector-reasoning__trigger"
              role="button"
              tabIndex={0}
              aria-expanded={expanded}
              onClick={() => setExpandedIds((current) => {
                const next = new Set(current);
                if (next.has(row.id)) next.delete(row.id);
                else next.add(row.id);
                return next;
              })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setExpandedIds((current) => {
                    const next = new Set(current);
                    if (next.has(row.id)) next.delete(row.id);
                    else next.add(row.id);
                    return next;
                  });
                }
              }}
            >
              <Brain size={13} className="inspector-reasoning__brain-icon" />
              <div className="inspector-reasoning__title-group">
                <strong>{reasoningCopy(row.id)}</strong>
                <small className="inspector-reasoning__summary-text">{readable.summary}</small>
              </div>
              <div className="inspector-reasoning__meta-group">
                <span className="inspector-reasoning__badge mono">{row.model ?? readable.format}</span>
                {tokenTotal > 0 ? (
                  <span className="inspector-reasoning__tokens mono">{tokenTotal.toLocaleString()} tok</span>
                ) : null}
              </div>
              <span className={`trace-node__chevron${expanded ? ' is-open' : ''}`} aria-hidden="true" />
            </div>

            {expanded ? (
              <div className="inspector-reasoning__body-expanded">
                <div className="inspector-reasoning__toolbar">
                  <div className="inspector-reasoning__mode-pills">
                    <button
                      type="button"
                      className={`inspector-reasoning__mode-btn${viewMode === 'formatted' ? ' is-active' : ''}`}
                      onClick={(e) => toggleViewMode(row.id, e)}
                    >
                      <Eye size={11} /> Formatted
                    </button>
                    <button
                      type="button"
                      className={`inspector-reasoning__mode-btn${viewMode === 'raw' ? ' is-active' : ''}`}
                      onClick={(e) => toggleViewMode(row.id, e)}
                    >
                      <Code size={11} /> Raw
                    </button>
                  </div>
                  <button
                    type="button"
                    className="inspector-reasoning__copy-btn"
                    onClick={(e) => handleCopy(row.id, row.content, e)}
                    title="Copy reasoning text"
                  >
                    {isCopied ? <Check size={12} className="stream-reasoning__copied-icon" /> : <Copy size={12} />}
                    <span>{isCopied ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>

                {viewMode === 'formatted' ? (
                  <div className="inspector-reasoning__formatted markdown">
                    {renderMarkdown(readable.markdown)}
                  </div>
                ) : (
                  <pre className="inspector-reasoning__raw">{row.content}</pre>
                )}
              </div>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}

function TraceReasoningNodeContent({
  raw,
  label,
  expanded,
  onOpenViewer,
}: {
  raw: string | undefined;
  label: string;
  expanded: boolean;
  onOpenViewer: (title: string, value: string, kind?: string) => void;
}) {
  const [viewMode, setViewMode] = useState<'formatted' | 'raw'>('formatted');
  const [copied, setCopied] = useState(false);

  if (!raw) {
    return <p className="trace-node__unavailable">No structured reasoning trace was recorded.</p>;
  }

  const readable = parseReasoningTrace(raw);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    copyText(raw);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const toggleMode = (e: React.MouseEvent) => {
    e.stopPropagation();
    setViewMode((prev) => (prev === 'formatted' ? 'raw' : 'formatted'));
  };

  if (!expanded) {
    return null;
  }

  return (
    <div className="trace-node__reasoning-expanded">
      <div className="inspector-reasoning__toolbar">
        <div className="inspector-reasoning__mode-pills">
          <button
            type="button"
            className={`inspector-reasoning__mode-btn${viewMode === 'formatted' ? ' is-active' : ''}`}
            onClick={toggleMode}
          >
            <Eye size={11} /> Formatted
          </button>
          <button
            type="button"
            className={`inspector-reasoning__mode-btn${viewMode === 'raw' ? ' is-active' : ''}`}
            onClick={toggleMode}
          >
            <Code size={11} /> Raw
          </button>
        </div>
        <div className="trace-node__reasoning-actions">
          <button
            type="button"
            className="inspector-reasoning__copy-btn"
            onClick={handleCopy}
            title="Copy reasoning text"
            aria-label="Copy reasoning"
          >
            {copied ? <Check size={11} className="stream-reasoning__copied-icon" /> : <Copy size={11} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm trace-node__raw-btn"
            onClick={(event) => {
              event.stopPropagation();
              onOpenViewer(`${label} — reasoning`, raw, 'markdown');
            }}
          >
            Expand modal
          </button>
        </div>
      </div>

      {viewMode === 'formatted' ? (
        <div className="inspector-reasoning__formatted markdown">
          {renderMarkdown(readable.markdown)}
        </div>
      ) : (
        <pre className="inspector-reasoning__raw">{raw}</pre>
      )}
    </div>
  );
}

/** One recursive trace node with connector gutter (spec §37). */
function TraceTreeNodeInner({ node, depth, ancestorContinuation, expandedIds, collapsedIds, focusToolCallId, focusAncestorIds, activeNodeId, onActivate, onToggle, onOpenViewer }: {
  node: TraceNodeVm;
  depth: number;
  ancestorContinuation: boolean[];
  expandedIds: Set<string>;
  collapsedIds: Set<string>;
  focusToolCallId: string | undefined;
  focusAncestorIds: Set<string>;
  activeNodeId: string | undefined;
  onActivate: (id: string) => void;
  onToggle: (node: TraceNodeVm) => void;
  onOpenViewer: (title: string, value: string, kind?: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const hasRaw = node.raw !== undefined;
  const expanded = expandedIds.has(node.id) ? true : collapsedIds.has(node.id) ? false : defaultExpanded(node, focusToolCallId) || focusAncestorIds.has(node.id);
  const focused = focusToolCallId !== undefined && (node.id === `tool-${focusToolCallId}` || node.id === `artifact-${focusToolCallId}`);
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
        aria-expanded={hasChildren || hasRaw ? expanded : undefined}
        aria-selected={focused || undefined}
        id={node.id}
        data-trace-row={node.id}
        tabIndex={activeNodeId === node.id ? 0 : -1}
        className={`trace-node__row${focused ? ' is-focused' : ''}${activeNodeId === node.id ? ' is-active' : ''}`}
        style={{ paddingLeft: depth * 20 }}
        onClick={() => onActivate(node.id)}
        onFocus={() => onActivate(node.id)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight' && (hasChildren || hasRaw) && !expanded) {
            event.preventDefault();
            onToggle(node);
          }
          if (event.key === 'ArrowLeft' && (hasChildren || hasRaw) && expanded) {
            event.preventDefault();
            onToggle(node);
          }
        }}
      >
        {lines}
        {depth > 0 ? <span className="trace-line trace-line--h" style={{ left: (depth - 1) * 20 + 8 }} /> : null}
        {hasChildren || hasRaw ? (
          <button
            type="button"
            className="trace-node__toggle"
            aria-label={expanded ? 'Collapse trace node' : 'Expand trace node'}
            onClick={(event) => {
              event.stopPropagation();
              onToggle(node);
            }}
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
            {node.finishedAt && node.finishedAt !== node.startedAt ? <span className="trace-node__duration mono">{durationLabel(node.startedAt, node.finishedAt, node.durationMs)}</span> : null}
            <TraceStatus status={node.status} />
          </div>
          {node.summary ? <div className="trace-node__summary">{node.summary}</div> : null}
          {node.kind === 'reasoning' || node.kind === 'reasoning_step' ? (
            <TraceReasoningNodeContent
              raw={node.raw}
              label={node.label}
              expanded={expanded}
              onOpenViewer={onOpenViewer}
            />
          ) : (
            <>
              {expanded && node.raw ? <pre className="trace-node__raw">{node.raw}</pre> : null}
              {expanded && node.inputPreview ? <TracePreview title="Input" preview={node.inputPreview} onOpenViewer={onOpenViewer} /> : null}
              {expanded && node.outputPreview ? <TracePreview title="Output" preview={node.outputPreview} onOpenViewer={onOpenViewer} /> : null}
            </>
          )}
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
              focusAncestorIds={focusAncestorIds}
              activeNodeId={activeNodeId}
              onActivate={onActivate}
              onToggle={onToggle}
              onOpenViewer={onOpenViewer}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function TraceTree({ node, depth, ancestorContinuation, expandedIds, collapsedIds, focusToolCallId, focusAncestorIds, onToggle, onOpenViewer }: {
  node: TraceNodeVm;
  depth: number;
  ancestorContinuation: boolean[];
  expandedIds: Set<string>;
  collapsedIds: Set<string>;
  focusToolCallId: string | undefined;
  focusAncestorIds: Set<string>;
  onToggle: (node: TraceNodeVm) => void;
  onOpenViewer: (title: string, value: string, kind?: string) => void;
}) {
  const [activeNodeId, setActiveNodeId] = useState<string | undefined>(undefined);

  const visible = useMemo(
    () => visibleNodeIds(node, expandedIds, collapsedIds, focusToolCallId, focusAncestorIds),
    [node, expandedIds, collapsedIds, focusToolCallId, focusAncestorIds],
  );

  const moveActive = (delta: number) => {
    const current = activeNodeId !== undefined ? visible.indexOf(activeNodeId) : 0;
    const next = Math.min(visible.length - 1, Math.max(0, current + delta));
    const id = visible[next];
    if (id === undefined) return;
    setActiveNodeId(id);
    document.querySelector<HTMLElement>(`[data-trace-row="${CSS.escape(id)}"]`)?.focus();
  };

  return (
    <div
      className="trace-tree"
      role="tree"
      aria-label="Activity execution trace"
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveActive(1);
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveActive(-1);
        }
      }}
    >
      <TraceTreeNodeInner
        node={node}
        depth={depth}
        ancestorContinuation={ancestorContinuation}
        expandedIds={expandedIds}
        collapsedIds={collapsedIds}
        focusToolCallId={focusToolCallId}
        focusAncestorIds={focusAncestorIds}
        activeNodeId={activeNodeId}
        onActivate={setActiveNodeId}
        onToggle={onToggle}
        onOpenViewer={onOpenViewer}
      />
    </div>
  );
}

/** Depth-first ids of visible tree nodes under the current expansion state. */
function visibleNodeIds(node: TraceNodeVm, expandedIds: Set<string>, collapsedIds: Set<string>, focusToolCallId: string | undefined, focusAncestorIds: Set<string>): string[] {
  const expanded = expandedIds.has(node.id) ? true : collapsedIds.has(node.id) ? false : defaultExpanded(node, focusToolCallId) || focusAncestorIds.has(node.id);
  const ids = [node.id];
  if (expanded) {
    for (const child of node.children) ids.push(...visibleNodeIds(child, expandedIds, collapsedIds, focusToolCallId, focusAncestorIds));
  }
  return ids;
}

/** Node-kind icon with semantic colors (spec §38). */
export function TraceNodeIcon({ kind }: { kind: TraceNodeVm['kind']; status: TraceNodeVm['status'] }) {
  switch (kind) {
    case 'root':
      return <Workflow size={14} className="trace-icon trace-icon--root" aria-hidden="true" />;
    case 'trigger':
      return <Zap size={13} className="trace-icon trace-icon--trigger" aria-hidden="true" />;
    case 'context':
      return <Database size={13} className="trace-icon trace-icon--context" aria-hidden="true" />;
    case 'reasoning':
    case 'reasoning_step':
      return <Brain size={13} className="trace-icon trace-icon--reasoning" aria-hidden="true" />;
    case 'tool':
      return <Wrench size={13} className="trace-icon trace-icon--tool" aria-hidden="true" />;
    case 'artifact':
      return <FileText size={13} className="trace-icon trace-icon--artifact" aria-hidden="true" />;
    case 'output':
      return <ArrowRightCircle size={13} className="trace-icon trace-icon--output" aria-hidden="true" />;
    case 'error':
      return <OctagonAlert size={13} className="trace-icon trace-icon--error" aria-hidden="true" />;
  }
}

/** Status visual (§18.4). */
export function TraceStatus({ status }: { status: TraceNodeVm['status'] }) {
  if (status === 'running') return <span className="trace-status trace-status--running"><Loader2 size={12} className="spin" />running</span>;
  return <span className={`trace-status trace-status--${status}`}>{status}</span>;
}

/** Compact input/output preview (spec §40: payloads on demand only). */
function TracePreview({ title, preview, onOpenViewer }: { title: string; preview: TracePreviewVm; onOpenViewer: (title: string, value: string, kind?: string) => void }) {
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
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => onOpenViewer(preview.openActionLabel ?? title, text, preview.format === 'json' ? 'json' : 'text')}>
          {preview.openActionLabel}
        </button>
      ) : null}
    </div>
  );
}
