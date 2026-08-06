import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileText, SearchX, X } from 'lucide-react';
import type { ActivityDetail, ActivityTraceResponse, ChairCapabilities, CommitteeDocumentView, ContextReading, ControlAction, Delegate, DelegateDebug, Invocation, InvocationTrace, ProceduralState, ResolutionStep, Run, RunControlView, StreamMoment, ToolCallRecord, TraceEvent, ViewCursor } from '../types.js';
import type { TraceNodeVm, ActivityTraceVm } from '../committeeWorkspace.model.js';
import { countMoments, defaultOpenStep } from '../committeeMoments.model.js';
import type { StreamDisplayMode } from '../committeeMoments.model.js';
import { buildV2Moments, momentStep } from '../committeeMoments.v2.js';
import { selectActivityIsHistorical, selectShouldCollapseLeftRail } from '../committeeWorkspace.selectors.js';
import { defaultExpanded } from './ActivityTraceInspector.js';
import { PlayByPlayControlPanel } from './PlayByPlayControlPanel.js';
import { ChairControlPanel } from './ChairControlPanel.js';
import { SessionStatusHeader } from './SessionStatusHeader.js';
import { DocumentInspector } from './DocumentInspector.js';
import { DelegateRoster } from './DelegateRoster.js';
import { CommitteeStream } from './CommitteeStream.js';
import { ActivityTraceInspector } from './ActivityTraceInspector.js';
import { DelegateInspector } from './DelegateInspector.js';
import { PublicEventInspector } from './PublicEventInspector.js';
import { StepInspector } from './StepInspector.js';
import { SideSheet } from './primitives.js';
import { queryClient } from '../query.js';
import { invocationStep, traceStatus } from '../committeeWorkspace.model.js';
import { activityTraceSummary, buildV2TraceTree } from '../traceTree.v2.js';
import { request } from '../lib.js';
import '../styles/workspace.css';

export type InspectorSelection =
  | { kind: 'activity'; activityId: string }
  | { kind: 'delegate'; delegateId: string }
  | { kind: 'public_event'; eventId: string }
  | { kind: 'step'; stepId: string }
  | { kind: 'document'; documentId: string }
  | { kind: 'none' };

export type CommitteeWorkspacePageProps = {
  run?: Run | undefined;
  control?: RunControlView | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  moments: StreamMoment[];
  events: TraceEvent[];
  steps: ResolutionStep[];
  invocations: Invocation[];
  toolCalls: ToolCallRecord[];
  context: ContextReading[];
  delegateDebug?: DelegateDebug | undefined;
  chairCapabilities?: ChairCapabilities | undefined;
  documents: CommitteeDocumentView[];
  onRefetchChairCapabilities?: (() => Promise<void> | void) | undefined;
  pending?: string | undefined;
  selection: InspectorSelection;
  /** §19.4: the ONE shared view cursor, owned by App so every historical
   * consumer (state query, delegate memory, controls) derives from it. */
  cursor: ViewCursor;
  onCursorChange: (cursor: ViewCursor) => void;
  onSelectionChange: (selection: InspectorSelection) => void;
  onCommand: (type: ControlAction | 'export') => void;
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

/** Empty inspector state. */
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
  const { run, control, state, delegates, moments, events, steps, invocations, toolCalls, context, delegateDebug, chairCapabilities, documents, onRefetchChairCapabilities, pending, selection, cursor, onCursorChange, onSelectionChange, onCommand, onOpenRunDetails } = props;

  const desktop = useMediaQuery(DESKTOP_QUERY);
  const compact = useMediaQuery(COMPACT_QUERY);
  const narrow = useMediaQuery(NARROW_QUERY);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [focusToolCallId, setFocusToolCallId] = useState<string | undefined>(undefined);
  const [followLatest, setFollowLatest] = useState(true);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [density, setDensity] = useState<StreamDisplayMode>('story-plus-activity');
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set());
  const [collapsedSteps, setCollapsedSteps] = useState<Set<number>>(new Set());
  const [jumpRequest, setJumpRequest] = useState<{ step: number; nonce: number } | undefined>(undefined);
  const previousActivityRef = useRef<string | undefined>(undefined);
  const pendingFocusRef = useRef<string | undefined>(undefined);

  const visibleEvents = events;
  const stepsVm = useMemo(
    () => buildV2Moments({ moments, events: visibleEvents, invocations, toolCalls, steps, delegates }),
    [moments, visibleEvents, invocations, toolCalls, steps, delegates],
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
    if (selection.kind !== 'activity') return undefined;
    const moment = moments.find((item) => item.activityId === selection.activityId);
    if (moment) return momentStep(moment, invocations);
    const invocation = invocations.find((item) => item.activity_id === selection.activityId);
    return invocation ? invocationStep(invocation) : undefined;
  }, [selection, moments, invocations]);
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

  /** Resolve legacy invocation ids (roster, legacy model rows) to server activity ids (§21.1). */
  const resolveActivityId = (activityId: string): string =>
    invocations.find((item) => item.id === activityId)?.activity_id ?? activityId;

  /** Historical step for an activity: its owning moment, else its attempt step. */
  const activityStepOf = (activityId: string): number => {
    const moment = moments.find((item) => item.activityId === activityId);
    if (moment) return momentStep(moment, invocations);
    const invocation = invocations.find((item) => item.activity_id === activityId);
    return invocation ? invocationStep(invocation) : 0;
  };

  const selectActivity = (activityId: string, focusToolCallId?: string) => {
    const resolved = resolveActivityId(activityId);
    const step = activityStepOf(resolved);
    const currentStep = run?.stepSeq ?? 0;
    if (terminal || step < currentStep) {
      onCursorChange({ mode: 'historical', stepSeq: step, activityId: resolved });
    } else {
      onCursorChange({ mode: 'live' });
    }
    pendingFocusRef.current = focusToolCallId;
    onSelectionChange({ kind: 'activity', activityId: resolved });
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

  const returnToLive = () => onCursorChange({ mode: 'live' });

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

  const selectedDelegate = selection.kind === 'delegate' ? delegates.find((item) => item.id === selection.delegateId) : undefined;
  const selectedPublicEvent = selection.kind === 'public_event' ? publicEvents.find((item) => item.id === selection.eventId) : undefined;

  // Persisted v2 activity detail + trace (§20.4, §21.1): the inspector no
  // longer rebuilds traces from raw provider/tool tables.
  const selectedActivityId = selection.kind === 'activity' ? selection.activityId : undefined;
  const activityDetail = useQuery({
    queryKey: ['activity', runId, selectedActivityId],
    queryFn: () => request<ActivityDetail>(`/api/v2/runs/${runId}/activities/${selectedActivityId}`),
    enabled: Boolean(runId && selectedActivityId),
  });
  const activityTrace = useQuery({
    queryKey: ['activity-trace', runId, selectedActivityId],
    queryFn: () => request<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${selectedActivityId}/trace`),
    enabled: Boolean(runId && selectedActivityId),
  });
  const activityVm = useMemo(() => {
    const detail = activityDetail.data;
    const trace = activityTrace.data;
    if (!detail || !trace) return undefined;
    const tree = buildV2TraceTree(trace);
    if (!tree) return undefined;
    const summary = activityTraceSummary(detail.activity, detail.attempt);
    const activity: Invocation = {
      id: detail.activity.id,
      delegate_id: summary.delegateId,
      reason: summary.title,
      status: summary.status,
      stage: 'committed',
      created_at: summary.startedAt,
      ...(summary.step > 0 ? { step_seq: summary.step } : {}),
    };
    const vm: ActivityTraceVm = {
      activityId: detail.activity.id as string,
      delegateId: summary.delegateId,
      title: summary.title,
      status: traceStatus(summary.status),
      startedAt: summary.startedAt,
      step: summary.step,
      root: tree.root,
      ...(summary.finishedAt !== undefined ? { finishedAt: summary.finishedAt } : {}),
      ...(summary.committedAt !== undefined ? { committedAt: summary.committedAt } : {}),
    };
    return { activity, vm };
  }, [activityDetail.data, activityTrace.data]);

  const retryTrace = () => {
    if (!run || !selectedActivityId) return;
    void queryClient.invalidateQueries({ queryKey: ['activity', run.id] });
    void queryClient.invalidateQueries({ queryKey: ['activity-trace', run.id] });
  };

  const overlay = !desktop && selection.kind !== 'none';
  const inspectorOpen = selection.kind !== 'none';
  const leftCollapsed = selectShouldCollapseLeftRail(compact, inspectorOpen);

  const historicalBanner = (() => {
    if (cursor.mode !== 'historical') return undefined;
    const currentStep = run?.stepSeq ?? cursor.stepSeq;
    if (terminal) {
      return { text: `Viewing step ${cursor.stepSeq} of ${currentStep} · Historical activity`, actionLabel: 'Return to final state', onReturn: returnToLive };
    }
    return { text: `Viewing step ${cursor.stepSeq} · Live run is currently at step ${currentStep}`, actionLabel: 'Return live', onReturn: returnToLive };
  })();

  const inspectorBody = (() => {
    if (selection.kind === 'activity' && activityVm) {
      return (
        <ActivityTraceInspector
          activity={activityVm.activity}
          trace={activityVm.vm}
          delegates={delegates}
          historical={selectActivityIsHistorical(activityVm.vm.step, run, cursor)}
          terminal={terminal}
          loading={activityDetail.isLoading || activityTrace.isLoading}
          traceError={activityDetail.isError || activityTrace.isError}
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
    if (selection.kind === 'step') {
      return (
        <StepInspector
          runId={run?.id ?? ''}
          stepId={selection.stepId}
          delegates={delegates}
          onClose={closeInspector}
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
          onSelectActivity={(activityId) => selectActivity(activityId)}
          onClose={closeInspector}
          overlay={overlay}
        />
      );
    }
    if (selection.kind === 'public_event' && selectedPublicEvent) {
      return <PublicEventInspector event={selectedPublicEvent} delegates={delegates} onClose={closeInspector} overlay={overlay} />;
    }
    if (selection.kind === 'document') {
      const selectedDocument = documents.find((item) => item.id === selection.documentId);
      if (selectedDocument) {
        return <DocumentInspector runId={run?.id ?? ''} document={selectedDocument} delegates={delegates} onClose={closeInspector} />;
      }
    }
    return <EmptyInspectorState />;
  })();

  const controls = (
    <div className="workspace-controls-stack">
      <PlayByPlayControlPanel run={run} control={control} state={state} delegates={delegates} steps={steps} invocations={invocations} pending={pending} historical={cursor.mode === 'historical'} onCommand={onCommand} onOpenRunDetails={onOpenRunDetails} onRewind={(step) => { setJumpRequest({ step, nonce: Date.now() }); }} />
      <ChairControlPanel runId={run?.id ?? ''} capabilities={chairCapabilities} delegates={delegates} onRefetch={() => onRefetchChairCapabilities?.()} />
      <section className="documents-entry">
        <div className="documents-entry__header"><FileText size={14} /><span>Documents</span></div>
        {documents.length === 0 ? <p className="chair-panel__muted">No documents yet.</p> : null}
        {documents.map((document) => (
          <button
            key={document.id}
            type="button"
            className={`documents-entry__item ${selection.kind === 'document' && selection.documentId === document.id ? 'documents-entry__item--selected' : ''}`}
            onClick={() => onSelectionChange({ kind: 'document', documentId: document.id })}
          >
            <span className="documents-entry__label">{document.documentType.replaceAll('_', ' ')}</span>
            <span className={`documents-entry__status documents-entry__status--${document.status}`}>{document.status}</span>
          </button>
        ))}
      </section>
      <DelegateRoster delegates={delegates} run={run} state={state} invocations={invocations} selectedId={selection.kind === 'delegate' ? selection.delegateId : undefined} onSelect={selectDelegate} />
    </div>
  );

  const gridClass = [
    'workspace-grid',
    leftCollapsed ? 'workspace-grid--left-collapsed' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={gridClass}>
      <div className="workspace-col workspace-col--left">
        {controls}
      </div>
      <div className="workspace-col workspace-col--center">
        <SessionStatusHeader session={state?.activeSession} sessionCount={state?.sessionCount ?? 0} />
        <CommitteeStream
          run={run}
          stepsVm={stepsVm}
          events={visibleEvents}
          invocations={invocations}
          delegates={delegates}
          live={run?.status === 'running' || run?.status === 'paused'}
          followLatest={followLatest}
          density={density}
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
          onSelectStep={(stepId, step) => {
            const currentStep = run?.stepSeq ?? 0;
            if (terminal || step < currentStep) {
              onCursorChange({ mode: 'historical', stepSeq: step });
            } else {
              onCursorChange({ mode: 'live' });
            }
            onSelectionChange({ kind: 'step', stepId });
            setControlsOpen(false);
          }}
          onOpenControls={() => { setControlsOpen(true); closeInspector(); }}
          jumpRequest={jumpRequest}
        />
      </div>
      {desktop ? (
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
                : selection.kind === 'step'
                  ? 'Step'
                  : 'Activity trace'
          }
          subtitle={
            selection.kind === 'delegate'
              ? selectedDelegate?.country
              : selection.kind === 'activity'
                ? delegates.find((item) => item.id === (activityVm?.activity.delegate_id ?? ''))?.country
                : selection.kind === 'step'
                  ? `Step ${selection.stepId.slice(-6)}`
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
