import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Gavel as GavelIcon, History, SearchX, ShieldCheck } from 'lucide-react';
import type {
  IntegrityReport,
  Run,
  ViewCursor,
} from '../types.js';
import {
  antiEntropyPollInterval,
  useActivityDetail,
  useActivityTrace,
  useDelegateDebug,
  usePagedWorkspaceStream,
  usePrivateContext,
  usePrivateInvocations,
  usePrivateToolCalls,
  useWorkspaceControl,
  useWorkspaceDelegates,
  useWorkspaceEvents,
  useWorkspaceState,
} from '../api/workspace-queries.js';
import { useRunHealth } from '../api/runs-queries.js';
import { workspaceFamily, workspaceKeys } from '../api/query-keys.js';
import { useChairCapabilities } from '../api/chair-queries.js';
import { useDocuments } from '../api/document-queries.js';
import { useGrantOptions, useParticipation } from '../api/participation-queries.js';
import { useSubstream, useSubstreams } from '../api/substream-queries.js';
import { traceStatus, type TraceNodeVm, type ActivityTraceVm } from '../committeeWorkspace.model.js';
import { activityTraceSummary, buildV2TraceTree } from '../traceTree.v2.js';
import { ActivityTraceInspector, defaultExpanded } from './ActivityTraceInspector.js';
import { queryClient } from '../query.js';
import {
  workspaceSurfaceReducer,
  type InspectorSelection,
  type WorkspaceSurface,
} from '../workspace-model.js';
import { buildProceedings, proceedingsDefaultOpenStep, proceedingsMomentStep } from '../view-models/proceedings.js';
import { buildSessionHistory } from '../view-models/sessionHistory.js';
import { isParticipationOutstanding } from '../view-models/participation.js';
import { inspectorSheetMeta, workspaceStatusLabel } from '../view-models/workspace.js';
import { SessionHistoryPanel } from './workspace/SessionHistoryPanel.js';
import { selectActivityIsHistorical, selectShouldCollapseLeftRail } from '../committeeWorkspace.selectors.js';
import type { StreamDisplayMode } from './workspace/ProceedingsStream.js';
import { PlayByPlayControlPanel } from './PlayByPlayControlPanel.js';
import { DelegateRoster } from './DelegateRoster.js';

import { DelegateInspector } from './DelegateInspector.js';
import { PublicEventInspector } from './PublicEventInspector.js';
import { StepInspector } from './StepInspector.js';
import { MotionInspector } from './MotionInspector.js';
import { DocumentInspector } from './DocumentInspector.js';
import { ParticipationInspector } from './ParticipationInspector.js';
import { SideSheet } from './primitives.js';
import { Button } from './ui/button.js';
import { WorkspaceResourceNav } from './workspace/WorkspaceResourceNav.js';
import { ParticipationSummary } from './workspace/ParticipationSummary.js';
import { ChairCommandSheet } from './workspace/ChairCommandSheet.js';
import { ProceedingsSurface } from './workspace/ProceedingsSurface.js';
import { SubstreamLobbySurface } from './workspace/SubstreamLobbySurface.js';
import { SubstreamRoomSurface } from './workspace/SubstreamRoomSurface.js';
import { DocumentsSurface } from './workspace/DocumentsSurface.js';
import { DocumentWorkspaceSurface } from './workspace/DocumentWorkspaceSurface.js';
import { WorkspaceHeader } from './workspace/WorkspaceHeader.js';
import '../styles/workspace.css';
import '../styles/app-workspace.css';

export type CommitteeWorkspacePageProps = {
  run?: Run | undefined;
  pending?: string | undefined;
  selection: InspectorSelection;
  cursor: ViewCursor;
  onCursorChange: (cursor: ViewCursor) => void;
  onSelectionChange: (selection: InspectorSelection) => void;
  onCommand: (type: 'play_next' | 'start_auto' | 'pause_after_step' | 'stop_now' | 'resume' | 'run_to_pause' | 'export') => void;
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

type IntegrityState = 'passed' | 'warning' | 'unavailable';

function integrityState(report: IntegrityReport | undefined, isError: boolean): IntegrityState {
  if (isError || !report) return 'unavailable';
  return report.ok ? 'passed' : 'warning';
}

function integrityLabel(report: IntegrityReport | undefined, isError: boolean, isLoading: boolean): string {
  if (isError || !report) return isLoading ? 'Integrity checking…' : 'Integrity unavailable';
  return report.ok ? 'Integrity checks passed' : 'Integrity warning';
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
 * The Committee workspace shell (ui-revamp §7-§9): rail | active surface |
 * context inspector. Owns the workspace surface state, the surface-driven
 * queries (selected room/document/trace fetched only when selected), and the
 * responsive rail/sheet rules. The console is always omniscient (C14).
 */
export function CommitteeWorkspacePage(props: CommitteeWorkspacePageProps) {
  const { run, pending, selection, cursor, onCursorChange, onSelectionChange, onCommand, onOpenRunDetails } = props;

  const desktop = useMediaQuery(DESKTOP_QUERY);
  const compact = useMediaQuery(COMPACT_QUERY);
  const narrow = useMediaQuery(NARROW_QUERY);

  const runId = run?.id;

  // -- Workspace surface state (ui-revamp §7.2) -----------------------------
  const [surface, setSurface] = useState<WorkspaceSurface>({ kind: 'proceedings' });
  const navigateSurface = (next: WorkspaceSurface) => {
    setSurface((current) => workspaceSurfaceReducer(current, surfaceActionFor(next)));
  };

  const [chairSheetOpen, setChairSheetOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [focusToolCallId, setFocusToolCallId] = useState<string | undefined>(undefined);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [density, setDensity] = useState<StreamDisplayMode>('story-plus-activity');
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set());
  const [collapsedSteps, setCollapsedSteps] = useState<Set<number>>(new Set());
  const [jumpRequest, setJumpRequest] = useState<{ step: number; nonce: number } | undefined>(undefined);
  const previousActivityRef = useRef<string | undefined>(undefined);
  const pendingFocusRef = useRef<string | undefined>(undefined);

  // -- Workspace data (all through the api/ adapter boundary) ----------------
  // §audit PERF-13 + §remediation S2: the default screen loads ONLY the
  // paged stream (latest page first), state/control, health, and the small
  // roster. The v1 committed record layer (events/invocations/tool calls/
  // steps) is fetched on demand for the surfaces that actually need it:
  // the delegate inspector, the public-event inspector, and the session
  // history panel. Provider traces are Diagnostics-only; context records
  // load only while the delegate inspector is open; everything shares one
  // cache per family, so reopening a tab/inspector is instant.
  const sessionsOpen = selection.kind === 'sessions';
  const delegateOpen = selection.kind === 'delegate';
  const publicEventOpen = selection.kind === 'public_event';
  const eventsQ = useWorkspaceEvents(sessionsOpen || delegateOpen || publicEventOpen ? runId : undefined);
  // §15.5: SSE signals invalidate live state/control on every change; the
  // poll is anti-entropy only — 10s running / 30s paused, disabled for
  // terminal runs and immutable historical snapshots.
  const stateQ = useWorkspaceState(runId, cursor.mode === 'historical' ? cursor.stepSeq : undefined, {
    refetchInterval: cursor.mode === 'historical' ? false : antiEntropyPollInterval(run?.status),
  });
  const delegatesQ = useWorkspaceDelegates(runId);
  const controlQ = useWorkspaceControl(runId, { refetchInterval: antiEntropyPollInterval(run?.status) });
  const integrityQ = useRunHealth(runId);
  const pagedStream = usePagedWorkspaceStream(runId);
  // §remediation S2: invocations/tool calls are fetched only while the
  // delegate inspector is open OR full-detail density is active (the tool
  // rows under each bundle are a full-detail opt-in, never the default).
  const invocationsQ = usePrivateInvocations(delegateOpen || density === 'full-detail' ? runId : undefined);
  const toolCallsQ = usePrivateToolCalls(delegateOpen || density === 'full-detail' ? runId : undefined);
  const contextQ = usePrivateContext(selection.kind === 'delegate' ? runId : undefined);
  const chairCapabilitiesQ = useChairCapabilities(runId);
  const documentsQ = useDocuments(runId);
  const substreamsQ = useSubstreams(runId);

  const events = useMemo(() => eventsQ.data ?? [], [eventsQ.data]);
  const delegates = useMemo(() => delegatesQ.data ?? [], [delegatesQ.data]);
  const invocations = useMemo(() => invocationsQ.data ?? [], [invocationsQ.data]);
  const toolCalls = useMemo(() => toolCallsQ.data ?? [], [toolCallsQ.data]);
  const rooms = substreamsQ.data?.rooms ?? [];
  const documents = documentsQ.data ?? [];

  // -- Surface-driven private data -------------------------------------------
  const grantOptions = useGrantOptions(runId, delegates);
  const [representedDelegateId, setRepresentedDelegateId] = useState<string | undefined>(undefined);
  useEffect(() => { setRepresentedDelegateId(undefined); }, [runId]);
  useEffect(() => {
    setRepresentedDelegateId((current) => current ?? grantOptions[0]?.delegateId);
  }, [grantOptions]);
  const selectedRoomId = surface.kind === 'substream' ? surface.roomId : undefined;
  const substreamQ = useSubstream(runId, selectedRoomId, representedDelegateId);

  const participation = useParticipation(runId, delegates);

  // -- Proceedings view model -------------------------------------------------
  const moments = pagedStream.moments;
  const stepsVm = useMemo(
    () => buildProceedings({ moments, delegates, ...(density === 'full-detail' ? { invocations, toolCalls } : {}) }),
    [moments, delegates, density, invocations, toolCalls],
  );
  const publicEvents = useMemo(() => events.filter((item) => item.visibility === 'public'), [events]);

  // Session history (§12.2): fetched only while the session-history panel is
  // open; the derivation is pure over those events.
  const sessionHistory = useMemo(() => (sessionsOpen ? buildSessionHistory(events) : []), [events, sessionsOpen]);

  // §remediation S2: live activity facts come from stream moments (activity
  // status is the moment's live/terminal state) — the control panel and the
  // roster need no invocation records.
  const liveActivities = useMemo(
    () =>
      moments
        .filter((moment) => moment.kind === 'activity' && (moment.status === 'scheduled' || moment.status === 'running' || moment.status === 'waiting'))
        .map((moment) => ({ id: moment.activityId ?? moment.id, reason: moment.title, startedAt: moment.startedAt, delegateId: moment.actorId ?? null })),
    [moments],
  );
  // §remediation S2: the Rewind picker offers the full committed step range
  // for terminal runs (committed steps are contiguous 1..stepSeq by
  // integrity) — no run-wide steps fetch; the loaded-page numbers cover the
  // live edge.
  const stepNumbers = useMemo(() => {
    const numbers = new Set(stepsVm.map((stepVm) => stepVm.step));
    if (run?.status === 'completed' || run?.status === 'failed') {
      for (let step = 1; step <= (run.stepSeq ?? 0); step += 1) numbers.add(step);
    }
    return [...numbers].sort((a, b) => a - b);
  }, [stepsVm, run?.status, run?.stepSeq]);
  const liveActivityFor = useCallback(
    (delegateId: string) => liveActivities.find((item) => item.delegateId === delegateId) ?? undefined,
    [liveActivities],
  );

  // §remediation S2: a rewind to a step outside the loaded pages keeps
  // loading earlier pages until the target section exists (or the stream is
  // fully loaded). The surface flashes the section once it renders.
  useEffect(() => {
    if (!jumpRequest) return;
    if (stepsVm.some((stepVm) => stepVm.step === jumpRequest.step)) return;
    // Nothing further to load (stream still resolving or fully loaded): the
    // effect re-runs when the page set grows, so this is not a dead end.
    if (!pagedStream.hasEarlier) return;
    let attempts = 0;
    const interval = window.setInterval(() => {
      attempts += 1;
      if (stepsVm.some((stepVm) => stepVm.step === jumpRequest.step) || attempts > 20) {
        window.clearInterval(interval);
        return;
      }
      pagedStream.loadEarlier();
    }, 350);
    return () => window.clearInterval(interval);
    // The effect re-arms on every page growth (stepsVm) and on the live-edge
    // total (hasEarlier), so the closure always sees current data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest, stepsVm, pagedStream.hasEarlier]);

  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const live = run?.status === 'running' || run?.status === 'paused';

  const defaultStep = useMemo(
    () => proceedingsDefaultOpenStep(stepsVm, run?.stepSeq ?? 0, terminal),
    [stepsVm, run?.stepSeq, terminal],
  );
  const selectedStep = useMemo(() => {
    if (selection.kind !== 'activity') return undefined;
    const moment = moments.find((item) => item.activityId === selection.activityId);
    if (moment) return proceedingsMomentStep(moment);
    return undefined;
  }, [selection, moments]);
  const effectiveExpandedSteps = useMemo(() => {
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

  useEffect(() => {
    setExpandedSteps(new Set());
    setCollapsedSteps(new Set());
    setDensity('story-plus-activity');
    setSurface({ kind: 'proceedings' });
  }, [runId]);

  useEffect(() => {
    if (selection.kind !== 'activity') return;
    if (previousActivityRef.current === selection.activityId) return;
    previousActivityRef.current = selection.activityId;
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setFocusToolCallId(pendingFocusRef.current);
    pendingFocusRef.current = undefined;
  }, [selection]);

  // -- Selection routing (ui-revamp §7.3) -------------------------------------
  const selectActivity = (activityId: string, focusToolCallIdArg?: string) => {
    // §remediation S2: stream moments carry the server activity id directly;
    // no invocation-record resolution is needed on the selection path.
    const moment = moments.find((item) => item.activityId === activityId);
    const step = moment ? proceedingsMomentStep(moment) : 0;
    const currentStep = run?.stepSeq ?? 0;
    if (terminal || step < currentStep) {
      onCursorChange({ mode: 'historical', stepSeq: step, activityId });
    } else {
      onCursorChange({ mode: 'live' });
    }
    pendingFocusRef.current = focusToolCallIdArg;
    onSelectionChange({ kind: 'activity', activityId });
    setFocusToolCallId(focusToolCallIdArg);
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

  const selectedActivityId = selection.kind === 'activity' ? selection.activityId : undefined;
  const activityDetail = useActivityDetail(runId, selectedActivityId);
  const activityTrace = useActivityTrace(runId, selectedActivityId);
  const delegateDebug = useDelegateDebug(
    runId,
    selection.kind === 'delegate' ? selection.delegateId : undefined,
    cursor.mode === 'historical' ? cursor.stepSeq : undefined,
    selection.kind === 'delegate',
  );

  const activityVm = useMemo(() => {
    const detail = activityDetail.data;
    const trace = activityTrace.data;
    if (!detail || !trace) return undefined;
    const tree = buildV2TraceTree(trace);
    if (!tree) return undefined;
    const summary = activityTraceSummary(detail.activity, detail.attempt);
    const activity: InvocationShim = {
      id: detail.activity.id,
      delegate_id: summary.delegateId,
      reason: summary.title,
      status: summary.status,
      stage: 'committed',
      created_at: summary.startedAt,
      ...(summary.step > 0 ? { step_seq: summary.step } : {}),
    };
    const vm: ActivityTraceVm = {
      activityId: detail.activity.id,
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
    void queryClient.invalidateQueries({ queryKey: workspaceFamily(run.id, 'activity') });
    void queryClient.invalidateQueries({ queryKey: workspaceFamily(run.id, 'activity-trace') });
  };

  const overlay = !desktop && selection.kind !== 'none';
  const inspectorOpen = selection.kind !== 'none';
  const leftCollapsed = selectShouldCollapseLeftRail(compact, inspectorOpen);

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
          runId={runId ?? ''}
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
          state={stateQ.data}
          invocations={invocations}
          toolCalls={toolCalls}
          context={contextQ.data ?? []}
          delegateDebug={delegateDebug.data}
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
    if (selection.kind === 'motion') {
      return <MotionInspector runId={runId ?? ''} motionId={selection.motionId} delegates={delegates} onClose={closeInspector} overlay={overlay} />;
    }
    if (selection.kind === 'document') {
      const selectedDocument = documents.find((item) => item.id === selection.documentId);
      if (selectedDocument) {
        return <DocumentInspector runId={runId ?? ''} document={selectedDocument} delegates={delegates} onClose={closeInspector} />;
      }
    }
    if (selection.kind === 'participation') {
      const item = participation.items.find((candidate) => candidate.windowId === selection.windowId && candidate.delegateId === selection.delegateId);
      return <ParticipationInspector item={item} loading={participation.loading} runId={runId ?? ''} stepSeq={run?.stepSeq ?? 0} phase={run?.phase ?? ''} activeSessionId={stateQ.data?.activeSession?.id ?? null} onClose={closeInspector} />;
    }
    if (selection.kind === 'sessions') {
      return <SessionHistoryPanel sessions={sessionHistory} onClose={closeInspector} />;
    }
    return <EmptyInspectorState />;
  })();

  // -- Left rail (ui-revamp §8) ----------------------------------------------
  const chairUnavailable = chairCapabilitiesQ.isError;
  const controls = (
    <div className="workspace-controls-stack">
      <PlayByPlayControlPanel
        run={run}
        control={controlQ.data}
        state={stateQ.data}
        delegates={delegates}
        stepNumbers={stepNumbers}
        liveActivities={liveActivities}
        pending={pending}
        historical={cursor.mode === 'historical'}
        blockingItemsCount={participation.items.filter((item) => isParticipationOutstanding(item)).length}
        onCommand={onCommand}
        onOpenRunDetails={() => {
          setControlsOpen(false);
          onOpenRunDetails?.();
        }}
        onRewind={(step) => { setJumpRequest({ step, nonce: Date.now() }); }}
      />
      <section className="chair-trigger">
        <div className="ws-section__label">Chair procedure</div>
        <Button
          variant="outline"
          size="md"
          className="chair-trigger__button"
          onClick={() => {
            // §6.4: opening the Chair sheet from the narrow controls sheet
            // closes the controls sheet first — never stack modal sheets.
            setControlsOpen(false);
            setChairSheetOpen(true);
          }}
        >
          <GavelIcon />
          Chair actions
          {chairCapabilitiesQ.data?.actions.some((entry) => entry.enabled) ? <span className="chair-trigger__ready">Ready</span> : null}
        </Button>
      </section>
      <section className="delegates-section">
        <div className="ws-section__label">Delegates</div>
        <DelegateRoster
          delegates={delegates}
          run={run}
          state={stateQ.data}
          liveActivity={liveActivityFor}
          selectedId={selection.kind === 'delegate' ? selection.delegateId : undefined}
          onSelect={selectDelegate}
        />
      </section>
      <WorkspaceResourceNav
        surface={surface}
        onNavigate={(next) => {
          // §6.4: resource navigation from the narrow controls sheet closes
          // the sheet when a destination is chosen.
          navigateSurface(next);
          setControlsOpen(false);
        }}
        substreams={rooms}
        documents={documents}
      />
      <ParticipationSummary
        items={participation.items}
        loading={participation.loading}
        onOpenItem={(windowId, delegateId) => {
          onSelectionChange({ kind: 'participation', windowId, delegateId });
          setControlsOpen(false);
        }}
      />
    </div>
  );

  // -- Center surface (ui-revamp §9) ------------------------------------------
  // §7: status semantics live in the pure view model; run status is the only
  // source of truth and never contradicts the global header.
  const surfaceStatus = workspaceStatusLabel(run, stateQ.data);

  const center = (() => {
    switch (surface.kind) {
      case 'proceedings':
        return (
          <ProceedingsSurface
            run={run}
            stepsVm={stepsVm}
            moments={moments}
            delegates={delegates}
            live={live}
            density={density}
            onDensityChange={setDensity}
            expandedSteps={effectiveExpandedSteps}
            onToggleStep={toggleStep}
            selectedActivityId={selection.kind === 'activity' ? selection.activityId : undefined}
            selectedEventId={selection.kind === 'public_event' ? selection.eventId : undefined}
            cursor={cursor}
            session={stateQ.data?.activeSession}
            sessionCount={stateQ.data?.sessionCount ?? 0}
            onReturnLive={returnToLive}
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
            jumpRequest={jumpRequest}
            hasEarlier={pagedStream.hasEarlier}
            loadingEarlier={pagedStream.loadingEarlier}
            onLoadEarlier={pagedStream.loadEarlier}
          />
        );
      case 'substream_lobby':
        return <SubstreamLobbySurface rooms={rooms} onSelectRoom={(roomId) => navigateSurface({ kind: 'substream', roomId })} />;
      case 'substream': {
        const room = rooms.find((item) => item.id === surface.roomId);
        return (
          <SubstreamRoomSurface
            runId={runId ?? ''}
            room={room}
            detail={substreamQ.data}
            detailLoading={substreamQ.isLoading}
            delegates={delegates}
            grantOptions={grantOptions}
            representedDelegateId={representedDelegateId}
            onRepresentedDelegateChange={setRepresentedDelegateId}
            onBack={() => navigateSurface({ kind: 'substream_lobby' })}
            onChanged={() => {
              void queryClient.invalidateQueries({ queryKey: workspaceKeys.substreams(runId ?? '') });
              void queryClient.invalidateQueries({ queryKey: workspaceFamily(runId ?? '', 'substream') });
            }}
          />
        );
      }
      case 'documents':
        return <DocumentsSurface documents={documents} delegates={delegates} onSelectDocument={(documentId) => navigateSurface({ kind: 'document', documentId })} />;
      case 'document':
        return (
          <DocumentWorkspaceSurface
            runId={runId}
            documentId={surface.documentId}
            documents={documents}
            delegates={delegates}
            onBack={() => navigateSurface({ kind: 'documents' })}
          />
        );
    }
  })();

  const gridClass = [
    'workspace-grid',
    leftCollapsed ? 'workspace-grid--left-collapsed' : '',
  ].filter(Boolean).join(' ');

  const sheetMeta = inspectorSheetMeta(selection, {
    delegates,
    activityDelegateId: activityVm?.activity.delegate_id,
    publicEventActorId: selectedPublicEvent?.actorId ?? undefined,
  });

  return (
    <div className={gridClass}>
      <div className="workspace-col workspace-col--left">
        {controls}
        <a className="workspace-integrity" href="#diagnostics" data-state={integrityState(integrityQ.data, integrityQ.isError)}>
          <ShieldCheck size={12} aria-hidden="true" />
          <span>{integrityLabel(integrityQ.data, integrityQ.isError, integrityQ.isLoading)}</span>
          <span className="workspace-integrity__link">Diagnostics</span>
        </a>
      </div>
      <div className="workspace-col workspace-col--center">
        <WorkspaceHeader
          surface={surface}
          status={surfaceStatus}
          onOpenWorkspaceControls={() => {
            setControlsOpen(true);
            closeInspector();
          }}
          primaryActions={
            <Button
              variant="outline"
              size="sm"
              icon={<History size={13} />}
              className={selection.kind === 'sessions' ? 'session-entry-button is-active' : 'session-entry-button'}
              aria-pressed={selection.kind === 'sessions'}
              title="Inspect previous sessions"
              onClick={() => {
                onSelectionChange({ kind: 'sessions' });
                setControlsOpen(false);
              }}
            >
              Sessions
            </Button>
          }
        />
        {center}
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
          title={sheetMeta.title}
          subtitle={sheetMeta.subtitle}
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
          title="Workspace controls"
          width={360}
          maxWidth={360}
          footer={undefined}
        >
          <div className="workspace-controls-sheet">{controls}</div>
        </SideSheet>
      ) : null}

      <ChairCommandSheet
        open={chairSheetOpen}
        onOpenChange={setChairSheetOpen}
        runId={runId}
        capabilities={chairCapabilitiesQ.data}
        delegates={delegates}
        onRefetch={() => void chairCapabilitiesQ.refetch()}
        unavailable={chairUnavailable}
      />
    </div>
  );
}

/** Minimal shape the trace inspector consumes (kept from the legacy model). */
type InvocationShim = {
  id: string;
  delegate_id: string;
  reason: string;
  status: string;
  stage: 'committed';
  created_at: string;
  step_seq?: number;
};

function surfaceActionFor(next: WorkspaceSurface): Parameters<typeof workspaceSurfaceReducer>[1] {
  switch (next.kind) {
    case 'proceedings':
      return { type: 'open_proceedings' };
    case 'substream_lobby':
      return { type: 'open_substream_lobby' };
    case 'substream':
      return { type: 'open_substream', roomId: next.roomId };
    case 'documents':
      return { type: 'open_documents' };
    case 'document':
      return { type: 'open_document', documentId: next.documentId };
  }
}

export type { InspectorSelection };
