import { useEffect, useMemo, useRef, useState } from 'react';
import { SearchX, X } from 'lucide-react';
import type { ContextReading, Delegate, DelegateDebug, Invocation, InvocationTrace, ProceduralState, ResolutionStep, Run, ToolCallRecord, TraceEvent, ViewCursor } from '../types.js';
import type { TraceNodeVm } from '../committeeWorkspace.model.js';
import { buildCommitteeMoments, countMoments, defaultOpenStep } from '../committeeMoments.model.js';
import type { StreamDisplayMode } from '../committeeMoments.model.js';
import { selectActivityIsHistorical, selectSelectedActivityTrace, selectShouldCollapseLeftRail, selectVisibleStreamEvents } from '../committeeWorkspace.selectors.js';
import { defaultExpanded } from './ActivityTraceInspector.js';
import { PlayByPlayControlPanel } from './PlayByPlayControlPanel.js';
import { DelegateRoster } from './DelegateRoster.js';
import { CommitteeStream } from './CommitteeStream.js';
import { ActivityTraceInspector } from './ActivityTraceInspector.js';
import { DelegateInspector } from './DelegateInspector.js';
import { PublicEventInspector } from './PublicEventInspector.js';
import { SideSheet } from './primitives.js';
import { queryClient } from '../query.js';
import { invocationStep } from '../committeeWorkspace.model.js';
import '../styles/workspace.css';

export type InspectorSelection =
  | { kind: 'activity'; activityId: string }
  | { kind: 'delegate'; delegateId: string }
  | { kind: 'public_event'; eventId: string }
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
  traceError: boolean;
  selection: InspectorSelection;
  onSelectionChange: (selection: InspectorSelection) => void;
  onCommand: (type: 'advance_one_step' | 'run_to_pause' | 'pause' | 'export') => void;
  onOpenRunDetails?: (() => void) | undefined;
};

const DESKTOP_QUERY = '(min-width: 1322px)';
const COMPACT_QUERY = '(max-width: 1179px)';
const NARROW_QUERY = '(max-width: 959px)';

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

/** Empty inspector state (omniscient only; Public View never keeps a blank column). */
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

/**
 * The three-column Committee workspace (corrective spec §12-16): play-by-play
 * + roster | step-grouped stream | contextual trace. Owns the view cursor
 * (live vs historical, spec §5-8) and the responsive rail/sheet rules.
 */
export function CommitteeWorkspacePage(props: CommitteeWorkspacePageProps) {
  const { run, state, delegates, events, steps, invocations, toolCalls, traces, context, delegateDebug, omniscient, pending, traceError, selection, onSelectionChange, onCommand, onOpenRunDetails } = props;

  const desktop = useMediaQuery(DESKTOP_QUERY);
  const compact = useMediaQuery(COMPACT_QUERY);
  const narrow = useMediaQuery(NARROW_QUERY);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [focusToolCallId, setFocusToolCallId] = useState<string | undefined>(undefined);
  const [followLatest, setFollowLatest] = useState(true);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [cursor, setCursor] = useState<ViewCursor>({ mode: 'live' });
  const [density, setDensity] = useState<StreamDisplayMode>('story-plus-activity');
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set());
  const [collapsedSteps, setCollapsedSteps] = useState<Set<number>>(new Set());
  const [jumpRequest, setJumpRequest] = useState<{ step: number; nonce: number } | undefined>(undefined);
  const previousActivityRef = useRef<string | undefined>(undefined);
  const pendingFocusRef = useRef<string | undefined>(undefined);

  const visibleEvents = useMemo(() => selectVisibleStreamEvents(events, omniscient), [events, omniscient]);
  const stepsVm = useMemo(
    () => buildCommitteeMoments(visibleEvents, invocations, toolCalls, steps, delegates, traces, omniscient),
    [visibleEvents, invocations, toolCalls, steps, delegates, traces, omniscient],
  );
  const publicEvents = useMemo(() => visibleEvents.filter((item) => item.visibility === 'public'), [visibleEvents]);
  const momentCount = useMemo(() => countMoments(stepsVm), [stepsVm]);

  const terminal = run?.status === 'completed' || run?.status === 'failed';

  // Step collapse defaults (§12.3): completed runs open at the latest
  // substantive moment; live runs open at the current step.
  const defaultStep = useMemo(
    () => defaultOpenStep(stepsVm, run?.stepSeq ?? 0, terminal),
    [stepsVm, run?.stepSeq, terminal],
  );
  const selectedStep = useMemo(() => {
    if (selection.kind === 'activity') {
      const invocation = invocations.find((item) => item.id === selection.activityId);
      if (invocation) return invocationStep(invocation);
    }
    return undefined;
  }, [selection, invocations]);
  const effectiveExpandedSteps = useMemo(() => {
    // §12.3 collapse-by-default applies to completed runs only; live/paused
    // runs keep every step visible (explicit user collapses still win).
    if (!terminal) {
      const expanded = new Set(stepsVm.map((stepVm) => stepVm.step));
      for (const step of collapsedSteps) expanded.delete(step);
      for (const step of expandedSteps) expanded.add(step);
      return expanded;
    }
    const expanded = new Set(expandedSteps);
    if (expanded.size === 0 && !collapsedSteps.has(defaultStep)) expanded.add(defaultStep);
    if (selectedStep !== undefined && !collapsedSteps.has(selectedStep)) expanded.add(selectedStep);
    return expanded;
  }, [stepsVm, terminal, expandedSteps, collapsedSteps, defaultStep, selectedStep]);

  const toggleStep = (step: number) => {
    const currentlyExpanded = effectiveExpandedSteps.has(step);
    if (currentlyExpanded) {
      setCollapsedSteps((current) => new Set(current).add(step));
      setExpandedSteps((current) => {
        const next = new Set(current);
        next.delete(step);
        return next;
      });
    } else {
      setExpandedSteps((current) => new Set(current).add(step));
      setCollapsedSteps((current) => {
        const next = new Set(current);
        next.delete(step);
        return next;
      });
    }
  };

  // Step expansion state belongs to one run view; reset when the run changes.
  const runId = run?.id;
  useEffect(() => {
    setExpandedSteps(new Set());
    setCollapsedSteps(new Set());
    setDensity('story-plus-activity');
  }, [runId]);

  // Reset trace expansion state when the selected activity changes; preserve
  // it across live refetches of the same activity (§A15).
  useEffect(() => {
    if (selection.kind !== 'activity') return;
    if (previousActivityRef.current === selection.activityId) return;
    previousActivityRef.current = selection.activityId;
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setFocusToolCallId(pendingFocusRef.current);
    pendingFocusRef.current = undefined;
  }, [selection]);

  // Public View: close private activity selection immediately (spec §16, §48).
  useEffect(() => {
    if (omniscient) return;
    if (selection.kind === 'activity') onSelectionChange({ kind: 'none' });
  }, [omniscient, selection, onSelectionChange]);

  const selectActivity = (activityId: string, focusToolCallId?: string) => {
    const invocation = invocations.find((item) => item.id === activityId);
    const step = invocation ? invocationStep(invocation) : 0;
    const currentStep = run?.stepSeq ?? 0;
    if (terminal || step < currentStep) {
      setCursor({ mode: 'historical', step, activityId });
    } else {
      setCursor({ mode: 'live' });
    }
    pendingFocusRef.current = focusToolCallId;
    onSelectionChange({ kind: 'activity', activityId });
    setFocusToolCallId(focusToolCallId);
    setControlsOpen(false);
  };

  const selectPublicEvent = (eventId: string) => {
    onSelectionChange({ kind: 'public_event', eventId });
    setControlsOpen(false);
  };

  const selectDelegate = (delegateId: string) => {
    onSelectionChange({ kind: 'delegate', delegateId });
    setControlsOpen(false);
  };

  const closeInspector = () => {
    onSelectionChange({ kind: 'none' });
    setFocusToolCallId(undefined);
  };

  const returnToLive = () => setCursor({ mode: 'live' });

  // Escape closes the inspector on desktop (spec §60).
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (selection.kind !== 'none') closeInspector();
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });

  const toggleNode = (node: TraceNodeVm) => {
    const nodeId = node.id;
    if (expandedIds.has(nodeId)) {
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
    if (defaultExpanded(node)) {
      setCollapsedIds((current) => new Set(current).add(nodeId));
    } else {
      setExpandedIds((current) => new Set(current).add(nodeId));
    }
  };

  const activeInvocation = selection.kind === 'activity' ? invocations.find((item) => item.id === selection.activityId) : undefined;
  const selectedDelegate = selection.kind === 'delegate' ? delegates.find((item) => item.id === selection.delegateId) : undefined;
  const selectedPublicEvent = selection.kind === 'public_event' ? publicEvents.find((item) => item.id === selection.eventId) : undefined;
  const selectedTrace = useMemo(
    () => (activeInvocation ? selectSelectedActivityTrace(activeInvocation, traces, context, publicEvents, steps) : undefined),
    [activeInvocation, traces, context, publicEvents, steps],
  );

  const retryTrace = () => {
    if (run) void queryClient.invalidateQueries({ queryKey: ['traces', run.id] });
  };

  const overlay = !desktop && selection.kind !== 'none';
  const inspectorOpen = selection.kind !== 'none';
  const leftCollapsed = selectShouldCollapseLeftRail(compact, inspectorOpen);
  const publicRightHidden = !omniscient && selection.kind !== 'public_event' && selection.kind !== 'delegate';

  const historicalBanner = (() => {
    if (cursor.mode !== 'historical') return undefined;
    const currentStep = run?.stepSeq ?? cursor.step;
    if (terminal) {
      return { text: `Viewing step ${cursor.step} of ${currentStep} · Historical activity`, actionLabel: 'Return to final state', onReturn: returnToLive };
    }
    return { text: `Viewing step ${cursor.step} · Live run is currently at step ${currentStep}`, actionLabel: 'Return live', onReturn: returnToLive };
  })();

  const inspectorBody = (() => {
    if (selection.kind === 'activity' && activeInvocation) {
      return (
        <ActivityTraceInspector
          activity={activeInvocation}
          trace={selectedTrace}
          delegates={delegates}
          omniscient={omniscient}
          historical={selectActivityIsHistorical(invocationStep(activeInvocation), run, cursor)}
          terminal={terminal}
          loading={traces.length === 0 && activeInvocation.status === 'running'}
          traceError={traceError}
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
    if (selection.kind === 'public_event' && selectedPublicEvent) {
      return <PublicEventInspector event={selectedPublicEvent} delegates={delegates} onClose={closeInspector} overlay={overlay} />;
    }
    return omniscient ? <EmptyInspectorState /> : null;
  })();

  const controls = (
    <div className="workspace-controls-stack">
      <PlayByPlayControlPanel run={run} state={state} delegates={delegates} steps={steps} invocations={invocations} pending={pending} onCommand={onCommand} onOpenRunDetails={onOpenRunDetails} onRewind={(step) => { setJumpRequest({ step, nonce: Date.now() }); }} />
      <DelegateRoster delegates={delegates} run={run} state={state} invocations={invocations} omniscient={omniscient} selectedId={selection.kind === 'delegate' ? selection.delegateId : undefined} onSelect={selectDelegate} />
    </div>
  );

  const gridClass = [
    'workspace-grid',
    publicRightHidden ? 'workspace-grid--public' : '',
    leftCollapsed ? 'workspace-grid--left-collapsed' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={gridClass}>
      <div className="workspace-col workspace-col--left">
        {controls}
      </div>
      <div className="workspace-col workspace-col--center">
        <CommitteeStream
          run={run}
          stepsVm={stepsVm}
          events={visibleEvents}
          invocations={invocations}
          delegates={delegates}
          live={run?.status === 'running' || run?.status === 'paused'}
          omniscient={omniscient}
          followLatest={followLatest}
          density={omniscient ? density : 'story'}
          onDensityChange={setDensity}
          expandedSteps={effectiveExpandedSteps}
          onToggleStep={toggleStep}
          selectedActivityId={selection.kind === 'activity' ? selection.activityId : undefined}
          selectedEventId={selection.kind === 'public_event' ? selection.eventId : undefined}
          historicalBanner={historicalBanner}
          onFollowLatest={setFollowLatest}
          onSelectActivity={selectActivity}
          onSelectPublicEvent={selectPublicEvent}
          onSelectDelegate={selectDelegate}
          onOpenControls={() => { setControlsOpen(true); closeInspector(); }}
          jumpRequest={jumpRequest}
        />
      </div>
      {desktop && !publicRightHidden ? (
        <div className="workspace-col workspace-col--right">
          {inspectorBody}
        </div>
      ) : null}

      {!desktop ? (
        <SideSheet
          open={inspectorOpen}
          onClose={closeInspector}
          title={
            selection.kind === 'delegate'
              ? 'Delegate'
              : selection.kind === 'public_event'
                ? 'Public event'
                : 'Activity trace'
          }
          subtitle={
            selection.kind === 'delegate'
              ? selectedDelegate?.country
              : selection.kind === 'activity'
                ? delegates.find((item) => item.id === activeInvocation?.delegate_id)?.country
                : selectedPublicEvent
                  ? delegates.find((item) => item.id === selectedPublicEvent.actorId)?.country
                  : undefined
          }
          width={440}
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
          title="Play-by-play controls"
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
