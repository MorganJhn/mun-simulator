import { useEffect, useMemo, useRef, useState } from 'react';
import { SearchX, X } from 'lucide-react';
import type { ContextReading, Delegate, DelegateDebug, Invocation, InvocationTrace, ProceduralState, ResolutionStep, Run, ToolCallRecord, TraceEvent } from '../types.js';
import { buildStreamRows } from '../committeeWorkspace.model.js';
import type { TraceNodeVm } from '../committeeWorkspace.model.js';
import { defaultExpanded } from './ActivityTraceInspector.js';
import { PlayByPlayControlPanel } from './PlayByPlayControlPanel.js';
import { DelegateRoster } from './DelegateRoster.js';
import { CommitteeStream } from './CommitteeStream.js';
import { ActivityTraceInspector } from './ActivityTraceInspector.js';
import { DelegateInspector } from './DelegateInspector.js';
import { SideSheet } from './primitives.js';
import { queryClient } from '../query.js';
import '../styles/workspace.css';

export type InspectorSelection =
  | { kind: 'activity'; activityId: string }
  | { kind: 'delegate'; delegateId: string }
  | { kind: 'none' };

export type CommitteeWorkspacePageProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  steps: ResolutionStep[];
  invocations: Invocation[];
  toolCalls: ToolCallRecord[];
  traces: InvocationTrace[];
  context: ContextReading[];
  delegateDebug?: DelegateDebug | undefined;
  omniscient: boolean;
  pending?: string | undefined;
  selection: InspectorSelection;
  onSelectionChange: (selection: InspectorSelection) => void;
  onCommand: (type: 'advance_one_step' | 'run_to_pause' | 'pause') => void;
  onOpenRunDetails?: (() => void) | undefined;
};

const DESKTOP_QUERY = '(min-width: 1180px)';
const NARROW_QUERY = '(max-width: 899px)';

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Empty inspector state (§17). */
function EmptyInspectorState() {
  return (
    <div className="inspector inspector--empty">
      <div className="inspector__empty-inner">
        <SearchX size={22} />
        <p>Select an activity to inspect its execution trace.</p>
        <p className="inspector__muted">Select a delegate name or flag to view that delegate.</p>
      </div>
    </div>
  );
}

/** Public View activity placeholder: no private data is requested (§22.1). */
function PrivateTraceUnavailable({ onClose, overlay }: { onClose: () => void; overlay: boolean }) {
  return (
    <section className="inspector" aria-label="Activity trace inspector">
      {!overlay ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">SELECTED ACTIVITY TRACE</span>
          <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><X size={16} /></button>
        </header>
      ) : null}
      <div className="inspector__body">
        <p className="inspector__private-note">Private execution traces are unavailable in Public View.</p>
      </div>
    </section>
  );
}

/**
 * The three-column Committee workspace (§2, §6): play-by-play + roster | unified
 * stream | activity trace inspector. Responsive per §24: overlay inspector
 * below 1180 px; left column becomes a sheet below 900 px.
 */
export function CommitteeWorkspacePage(props: CommitteeWorkspacePageProps) {
  const { run, state, delegates, events, steps, invocations, toolCalls, traces, context, delegateDebug, omniscient, pending, selection, onSelectionChange, onCommand, onOpenRunDetails } = props;

  const desktop = useMediaQuery(DESKTOP_QUERY);
  const narrow = useMediaQuery(NARROW_QUERY);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [focusToolCallId, setFocusToolCallId] = useState<string | undefined>(undefined);
  const [streamPaused, setStreamPaused] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [controlsOpen, setControlsOpen] = useState(false);
  const previousActivityRef = useRef<string | undefined>(undefined);
  const pendingFocusRef = useRef<string | undefined>(undefined);

  const rows = useMemo(
    () => buildStreamRows(events, invocations, toolCalls, steps, delegates, omniscient),
    [events, invocations, toolCalls, steps, delegates, omniscient],
  );

  const publicEvents = useMemo(() => events.filter((item) => item.visibility === 'public'), [events]);

  // Reset trace expansion state when the selected activity changes; preserve
  // it across live refetches of the same activity (§19, §A15).
  useEffect(() => {
    if (selection.kind !== 'activity') return;
    if (previousActivityRef.current === selection.activityId) return;
    previousActivityRef.current = selection.activityId;
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setFocusToolCallId(pendingFocusRef.current);
    pendingFocusRef.current = undefined;
  }, [selection]);

  const selectActivity = (activityId: string, focusToolCallId?: string) => {
    pendingFocusRef.current = focusToolCallId;
    onSelectionChange({ kind: 'activity', activityId });
    setFocusToolCallId(focusToolCallId);
  };

  const selectDelegate = (delegateId: string) => {
    onSelectionChange({ kind: 'delegate', delegateId });
  };

  const closeInspector = () => {
    onSelectionChange({ kind: 'none' });
    setFocusToolCallId(undefined);
  };

  const toggleNode = (node: TraceNodeVm) => {
    const nodeId = node.id;
    if (expandedIds.has(nodeId)) {
      // User-collapsed: remember it so defaults do not re-expand it.
      setExpandedIds((current) => {
        const next = new Set(current);
        next.delete(nodeId);
        return next;
      });
      setCollapsedIds((current) => new Set(current).add(nodeId));
      return;
    }
    if (collapsedIds.has(nodeId)) {
      setCollapsedIds((current) => {
        const next = new Set(current);
        next.delete(nodeId);
        return next;
      });
      return;
    }
    // Untouched node: flip its default.
    if (defaultExpanded(node)) {
      setCollapsedIds((current) => new Set(current).add(nodeId));
    } else {
      setExpandedIds((current) => new Set(current).add(nodeId));
    }
  };

  const activeInvocation = selection.kind === 'activity' ? invocations.find((item) => item.id === selection.activityId) : undefined;
  const selectedDelegate = selection.kind === 'delegate' ? delegates.find((item) => item.id === selection.delegateId) : undefined;

  const retryTrace = () => {
    if (run) void queryClient.invalidateQueries({ queryKey: ['traces', run.id] });
  };

  const overlay = !desktop && selection.kind !== 'none';

  const inspectorBody = (() => {
    if (selection.kind === 'activity' && !omniscient) {
      return <PrivateTraceUnavailable onClose={closeInspector} overlay={overlay} />;
    }
    if (selection.kind === 'activity' && activeInvocation) {
      return (
        <ActivityTraceInspector
          activity={activeInvocation}
          delegates={delegates}
          publicEvents={publicEvents}
          context={context}
          traces={traces}
          omniscient={omniscient}
          expandedIds={expandedIds}
          collapsedIds={collapsedIds}
          focusToolCallId={focusToolCallId}
          onToggle={toggleNode}
          onClose={closeInspector}
          onSelectDelegate={selectDelegate}
          onRetry={retryTrace}
          overlay={overlay}
        />
      );
    }
    if (selection.kind === 'delegate' && selectedDelegate) {
      return (
        <DelegateInspector
          delegate={selectedDelegate}
          run={run}
          state={state}
          invocations={invocations}
          toolCalls={toolCalls}
          context={context}
          delegateDebug={delegateDebug}
          events={publicEvents}
          omniscient={omniscient}
          onSelectActivity={(activityId) => selectActivity(activityId)}
          onClose={closeInspector}
          overlay={overlay}
        />
      );
    }
    return <EmptyInspectorState />;
  })();

  const controls = (
    <div className="workspace-controls-stack">
      <PlayByPlayControlPanel run={run} state={state} delegates={delegates} steps={steps} invocations={invocations} pending={pending} onCommand={onCommand} onOpenRunDetails={onOpenRunDetails} />
      <DelegateRoster delegates={delegates} run={run} state={state} invocations={invocations} omniscient={omniscient} selectedId={selection.kind === 'delegate' ? selection.delegateId : undefined} onSelect={selectDelegate} />
    </div>
  );

  return (
    <div className="workspace-grid">
      <div className="workspace-col workspace-col--left">
        {controls}
      </div>
      <div className="workspace-col workspace-col--center">
        <CommitteeStream
          rows={rows}
          events={events}
          invocations={invocations}
          delegates={delegates}
          live={run?.status === 'running' || run?.status === 'paused'}
          omniscient={omniscient}
          autoFollow={autoFollow}
          streamPaused={streamPaused}
          selectedActivityId={selection.kind === 'activity' ? selection.activityId : undefined}
          onAutoFollow={setAutoFollow}
          onStreamPaused={setStreamPaused}
          onSelectActivity={selectActivity}
          onSelectDelegate={selectDelegate}
          onOpenControls={() => setControlsOpen(true)}
        />
      </div>
      {desktop ? (
        <div className="workspace-col workspace-col--right">
          {inspectorBody}
        </div>
      ) : null}

      {!desktop ? (
        <SideSheet
          open={selection.kind !== 'none'}
          onClose={closeInspector}
          title={selection.kind === 'delegate' ? 'Delegate' : 'Activity trace'}
          subtitle={
            selection.kind === 'delegate'
              ? selectedDelegate?.country
              : activeInvocation
                ? delegates.find((item) => item.id === activeInvocation.delegate_id)?.country
                : undefined
          }
          width={420}
          maxWidth={520}
          footer={undefined}
        >
          {inspectorBody}
        </SideSheet>
      ) : null}

      {narrow ? (
        <SideSheet
          open={controlsOpen}
          onClose={() => setControlsOpen(false)}
          title="Committee controls"
          width={360}
          maxWidth={360}
          footer={undefined}
        >
          <div className="workspace-controls-sheet">{controls}</div>
        </SideSheet>
      ) : null}
    </div>
  );
}
