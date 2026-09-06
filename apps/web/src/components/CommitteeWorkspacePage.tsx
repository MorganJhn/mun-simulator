import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Gavel as GavelIcon, History, Landmark, SearchX, ShieldCheck } from 'lucide-react';
import type {
  IntegrityReport,
  Run,
  SubstreamSummary,
  ViewCursor,
} from '../types.js';
import {
  antiEntropyPollInterval,
  useActivityDetail,
  useActivityTrace,
  useDelegateDebug,
  usePagedWorkspaceStream,
  prefetchActivityInspector,
  usePrivateContext,
  usePrivateInvocations,
  usePrivateToolCalls,
  usePrivateTraces,
  useWorkspaceControl,
  useWorkspaceDelegates,
  useWorkspaceEvents,
  useWorkspaceState,
} from '../api/workspace-queries.js';
import { useRunHealth } from '../api/runs-queries.js';
import { workspaceFamily, workspaceKeys } from '../api/query-keys.js';
import type { RunCommandType } from '../api/useRunControl.js';
import { useChairCapabilities } from '../api/chair-queries.js';
import { useDocuments } from '../api/document-queries.js';
import { useDirectNotes, useGrantOptions, useParticipation } from '../api/participation-queries.js';
import { useSubstream, useSubstreams } from '../api/substream-queries.js';
import { useRollCall } from '../api/roll-call-queries.js';
import { useGsl } from '../api/gsl-queries.js';
import { RollCallStrip } from './RollCallStrip.js';
import { GSLQueuePanel } from './GSLQueuePanel.js';
import { traceStatus, type TraceNodeVm, type ActivityTraceVm } from '../committeeWorkspace.model.js';
import { activityTraceSummary, buildV2TraceTree } from '../traceTree.v2.js';
import { defaultExpanded } from './ActivityTraceInspector.js';
import { ActivityInspector } from './ActivityInspector.js';
import { queryClient } from '../query.js';
import {
  workspaceSurfaceReducer,
  type InspectorSelection,
  type WorkspaceSurface,
} from '../workspace-model.js';
import { buildProceedings, proceedingsDefaultOpenStep, proceedingsMomentStep, toolCallRecordsFromTrace, toolReasoningRowsFromTrace } from '../view-models/proceedings.js';
import { isPreparationStep } from '../lib/conference-steps.js';
import { useConferenceOffset } from '../lib/useConferenceOffset.js';
import { buildSessionHistory } from '../view-models/sessionHistory.js';
import { isParticipationOutstanding } from '../view-models/participation.js';
import { useIsMobile } from '../lib/useIsMobile.js';
import { ConferenceControlBar } from './ConferenceControlBar.js';
import { inspectorSheetMeta, workspaceStatusLabel } from '../view-models/workspace.js';
import { SessionHistoryPanel } from './workspace/SessionHistoryPanel.js';
import { selectActivityIsHistorical, selectShouldCollapseLeftRail } from '../committeeWorkspace.selectors.js';
import { flattenProceedings, type ProceedingsFlatRow, type StreamDisplayMode } from './workspace/ProceedingsStream.js';
import { PlayByPlayControlPanel } from './PlayByPlayControlPanel.js';
import { DelegateRoster } from './DelegateRoster.js';

import { DelegateInspector } from './DelegateInspector.js';
import { PublicEventInspector } from './PublicEventInspector.js';
import { StepInspector } from './StepInspector.js';
import { MotionInspector } from './MotionInspector.js';
import { DocumentInspector } from './DocumentInspector.js';
import { ParticipationInspector } from './ParticipationInspector.js';
import { EmptyState, InlineNotice, SideSheet, SkeletonRows } from './primitives.js';
import { Button } from './ui/button.js';
import { WorkspaceResourceNav } from './workspace/WorkspaceResourceNav.js';
import { ParticipationSummary } from './workspace/ParticipationSummary.js';
import { ChairControlPanel } from './ChairControlPanel.js';
import { ProceedingsSurface } from './workspace/ProceedingsSurface.js';
import { SubstreamLobbySurface } from './workspace/SubstreamLobbySurface.js';
import { SubstreamRoom } from './SubstreamRoom.js';
import { DocumentsSurface } from './workspace/DocumentsSurface.js';
import { DocumentWorkspaceSurface } from './workspace/DocumentWorkspaceSurface.js';
import { PreparationSurface } from './workspace/PreparationSurface.js';
import { WorkspaceHeader } from './workspace/WorkspaceHeader.js';
import { JourneySurface } from './workspace/JourneySurface.js';
import { CorrespondenceThread } from './workspace/CorrespondenceThread.js';
import '../styles/workspace.css';
import '../styles/app-workspace.css';

export type CommitteeWorkspacePageProps = {
  run?: Run | undefined;
  phaseView: 'preparation' | 'conference';
  pending?: string | undefined;
  selection: InspectorSelection;
  cursor: ViewCursor;
  onCursorChange: (cursor: ViewCursor) => void;
  onSelectionChange: (selection: InspectorSelection) => void;
  onCommand: (type: RunCommandType) => void;
  onOpenRunDetails?: (() => void) | undefined;
};

const DESKTOP_QUERY = '(min-width: 1322px)';
const COMPACT_QUERY = '(max-width: 1179px)';
const NARROW_QUERY = '(max-width: 959px)';

/** §perf: select slices keep consumers subscribed to one field — lobby
 * subscribers skip re-renders when nothing they read changed. */
function selectSubstreamRooms(lobby: { rooms: SubstreamSummary[] }): SubstreamSummary[] {
  return lobby.rooms;
}

const EMPTY_ROOMS: SubstreamSummary[] = [];

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    // Sync on attach: a viewport change during mount can land before the
    // listener is registered, and then no change event ever fires. Listen
    // to window resize as well: Chromium's emulated viewport commits can
    // drop the matchMedia change event while resize always fires.
    onChange();
    media.addEventListener('change', onChange);
    window.addEventListener('resize', onChange);
    return () => {
      media.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
    };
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

function ConferenceGate({ phase, preparedCount, delegateCount }: { phase: Run['phase'] | undefined; preparedCount: number; delegateCount: number }) {
  const ready = phase === 'conference_reset';
  const completion = delegateCount > 0 ? Math.round((preparedCount / delegateCount) * 100) : 0;
  return (
    <section className="conference-gate" aria-label="Conference availability">
      <div className="conference-gate__panel">
        <header>
          <span className="conference-gate__mark"><Landmark size={20} /></span>
          <div>
            <span className="conference-gate__eyebrow">Conference access</span>
            <h2>{ready ? 'Conference setup is ready' : 'Preparation is still active'}</h2>
          </div>
          <strong>{completion}%</strong>
        </header>
        <progress className="conference-gate__progress" value={completion} max={100} aria-label={`${completion} percent ready`} />
        <p>{ready ? 'Return to Preparation and open the conference.' : `${preparedCount} of ${delegateCount} delegates have completed preparation.`}</p>
        <ol className="conference-gate__checks">
          <li className={preparedCount > 0 ? 'is-current' : ''}><span>01</span><div><strong>Delegate research</strong><small>Monitor sources, tools, and reasoning.</small></div></li>
          <li className={preparedCount === delegateCount && delegateCount > 0 ? 'is-current' : ''}><span>02</span><div><strong>Preparation review</strong><small>Confirm all position papers and controls.</small></div></li>
          <li className={ready ? 'is-current' : ''}><span>03</span><div><strong>Operator release</strong><small>Open the floor from the Preparation workspace.</small></div></li>
        </ol>
      </div>
    </section>
  );
}

/**
 * The Committee workspace shell (ui-revamp §7-§9): rail | active surface |
 * context inspector. Owns the workspace surface state, the surface-driven
 * queries (selected room/document/trace fetched only when selected), and the
 * responsive rail/sheet rules. The console is always omniscient (C14).
 */
export function CommitteeWorkspacePage(props: CommitteeWorkspacePageProps) {
  const { run, phaseView, pending, selection, cursor, onCursorChange, onSelectionChange, onCommand, onOpenRunDetails } = props;
  const deferredSelection = useDeferredValue(selection);

  const desktop = useMediaQuery(DESKTOP_QUERY);
  const compact = useMediaQuery(COMPACT_QUERY);
  const narrow = useMediaQuery(NARROW_QUERY);
  const mobile = useIsMobile();

  const runId = run?.id;
  const previewActivity = useCallback((activityId: string) => {
    if (runId) prefetchActivityInspector(runId, activityId);
  }, [runId]);

  // -- Workspace surface state (ui-revamp §7.2) -----------------------------
  const [surface, setSurface] = useState<WorkspaceSurface>({ kind: 'proceedings' });
  useEffect(() => { if (run?.phase === 'session_hold') setSurface({ kind: 'journey' }); }, [run?.phase]);
  const navigateSurface = (next: WorkspaceSurface) => {
    setSurface((current) => workspaceSurfaceReducer(current, surfaceActionFor(next)));
    onSelectionChange({ kind: 'none' });
  };

  const [chairSheetOpen, setChairSheetOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [focusToolCallId, setFocusToolCallId] = useState<string | undefined>(undefined);
  const [focusReasoningId, setFocusReasoningId] = useState<string | undefined>(undefined);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [density, setDensity] = useState<StreamDisplayMode>('full-detail');
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set());
  const [collapsedSteps, setCollapsedSteps] = useState<Set<number>>(new Set());
  const [jumpRequest, setJumpRequest] = useState<{ step: number; nonce: number } | undefined>(undefined);
  const [correspondenceStep, setCorrespondenceStep] = useState<{ step: number; stepId: string } | undefined>(undefined);
  const previousActivityRef = useRef<string | undefined>(undefined);
  const pendingFocusRef = useRef<string | undefined>(undefined);
  const pendingReasoningFocusRef = useRef<string | undefined>(undefined);

  // -- Workspace data (all through the api/ adapter boundary) ----------------
  // §audit PERF-13 + §remediation S2: each stream response stays paged, then
  // proceedings loads the complete history into one vertical record. The v1
  // committed record layer supplies tool rows and detail inspectors only.
  // Provider traces remain Diagnostics-only. Context records load only while
  // the delegate inspector is open.
  const sessionsOpen = selection.kind === 'sessions';
  const delegateOpen = selection.kind === 'delegate';
  const publicEventOpen = selection.kind === 'public_event';
  const activityOpen = selection.kind === 'activity';
  const activeBranchId = run?.activeBranchId ?? null;
  const eventsQ = useWorkspaceEvents(sessionsOpen || delegateOpen || publicEventOpen || activityOpen ? runId : undefined, activeBranchId);
  // §15.5: SSE signals invalidate live state/control on every change; the
  // poll is anti-entropy only — 10s running / 30s paused, disabled for
  // terminal runs and immutable historical snapshots.
  const stateQ = useWorkspaceState(runId, activeBranchId, cursor.mode === 'historical' ? cursor.stepSeq : undefined, {
    refetchInterval: cursor.mode === 'historical' ? false : antiEntropyPollInterval(run?.status),
  });
  const delegatesQ = useWorkspaceDelegates(runId);
  const controlQ = useWorkspaceControl(runId, { refetchInterval: antiEntropyPollInterval(run?.status) });
  const integrityQ = useRunHealth(runId);
  const pagedStream = usePagedWorkspaceStream(runId, activeBranchId);
  // §35: NO automatic full-history walk. The proceedings initially render
  // ONLY the live page; older history loads via the explicit "Load earlier"
  // button or the explicit rewind-jump loader below. The stream never walks
  // the run silently.
  // Tool rows load while full detail is active. Full detail is the default
  // proceedings mode. §agent-loop: the run-wide v1 record layer feeds every
  // activity bundle's inline tool/reasoning rows (time-ordered, segmented by
  // the delegate headers); the focused per-activity trace still enriches the
  // current step with chunked live reasoning (§42 bound unchanged).
  // §agent-loop: the proceedings stream renders every activity's tool/reasoning
  // rows inline (run-wide v1 records feed bundleFor); the delegate inspector
  // and preparation desk reuse the same arrays. Live runs poll traces so
  // streamed reasoning lands without waiting for an SSE round-trip.
  const invocationsQ = usePrivateInvocations(runId);
  // Stream view (reasoning + summaries, no bodies) feeds the conference
  // proceedings — the per-step-refetch hot path. Full bodies load only for
  // the preparation desk (preparation phase) and the delegate inspector
  // (delegate selected), which are the surfaces that render them.
  const tracesQ = usePrivateTraces(runId, { refetchInterval: antiEntropyPollInterval(run?.status), view: phaseView === 'preparation' ? 'full' : 'stream' });
  const toolCallsQ = usePrivateToolCalls(runId, { enabled: phaseView === 'preparation' || selection.kind === 'delegate' });
  const contextQ = usePrivateContext(selection.kind === 'delegate' ? runId : undefined);
  const chairCapabilitiesQ = useChairCapabilities(runId);
  const documentsQ = useDocuments(runId);
  const substreamsQ = useSubstreams(runId, { select: selectSubstreamRooms });

  const events = useMemo(() => eventsQ.data ?? [], [eventsQ.data]);
  const delegates = useMemo(() => delegatesQ.data ?? [], [delegatesQ.data]);
  const invocations = useMemo(() => invocationsQ.data ?? [], [invocationsQ.data]);
  const toolCalls = useMemo(() => toolCallsQ.data ?? [], [toolCallsQ.data]);
  const traces = useMemo(() => tracesQ.data ?? [], [tracesQ.data]);
  const rooms = useMemo(() => substreamsQ.data ?? EMPTY_ROOMS, [substreamsQ.data]);
  const documents = documentsQ.data ?? [];

  // Task 6: roll call + GSL views — always fetch when in conference
  const conferenceOperationalEarly = run !== undefined && run.phase !== 'preparation' && run.phase !== 'preparation_review' && run.phase !== 'conference_reset';
  const shouldFetchProcedural = Boolean(runId && conferenceOperationalEarly);
  const rollCallQ = useRollCall(shouldFetchProcedural ? runId : undefined);
  const gslQ = useGsl(shouldFetchProcedural ? runId : undefined);

  const grantOptions = useGrantOptions(runId, delegates);
  const [representedDelegateId, setRepresentedDelegateId] = useState<string | undefined>(undefined);
  useEffect(() => {
    setRepresentedDelegateId((current) => current ?? grantOptions[0]?.delegateId);
  }, [grantOptions]);
  const selectedRoomId = surface.kind === 'substream' ? surface.roomId : undefined;
  const substreamQ = useSubstream(runId, selectedRoomId, representedDelegateId);

  const participation = useParticipation(runId, delegates);

  const moments = pagedStream.moments;
  // Bundles get inline tool/reasoning rows from the run-wide record layer;
  // the focused per-activity trace (useExpandedActivityToolRows) still
  // enriches the current step with chunked live reasoning.
  const rawStepsVm = useMemo(
    () => buildProceedings({ moments, delegates, invocations, toolCalls, traces }),
    [moments, delegates, invocations, toolCalls, traces],
  );
  // Conference phase starts at step 1; preparation steps are not shown in conference view.
  const conferenceOffset = useConferenceOffset(runId, rawStepsVm);
  const stepsVm = useMemo(() => {
    if (run?.phase === 'preparation' || run?.phase === 'preparation_review') return rawStepsVm;
    // In conference (including conference_reset, roll_call, gsl, etc.) hide preparation steps.
    // The preparing phaseView also governs the preparation surface, but phaseView is page-based;
    // we keep filtering based on rawStepsVm's preparation context so the stream never shows prep.
    const filtered = rawStepsVm.filter((vm) => !isPreparationStep(vm));
    return filtered.length > 0 ? filtered : rawStepsVm.filter((vm) => !isPreparationStep(vm));
  }, [rawStepsVm, run?.phase]);
  // For preparation page we show all; for conference we already filtered.
  // To respect the page's phaseView (preparation vs conference) when the run is still in prep,
  // the parent gates the center; this memo stays consistent.
  const publicEvents = useMemo(() => events.filter((item) => item.visibility === 'public'), [events]);
  const proceedingsRows = useMemo(() => flattenProceedings(stepsVm, density), [density, stepsVm]);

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
  // §revision 2.0 D: the rewind picker offers EVERY committed step. Direct
  // anchor retrieval makes every committed step retrievable (the persisted
  // step→moment lookup resolves any step ≤ stepSeq), so the picker never
  // advertises an unretrievable target — for live AND terminal runs.
  // For conference, display steps start at 1 (prep hidden), but the underlying global seq is preserved.
  const stepNumbers = useMemo(() => {
    const numbers = new Set(stepsVm.map((stepVm) => stepVm.step));
    const committed = run?.stepSeq ?? 0;
    for (let step = 1; step <= committed; step += 1) numbers.add(step);
    const sorted = [...numbers].sort((a, b) => a - b);
    // When in conference, hide preparation steps from the picker as well.
    if (conferenceOffset > 0 && run?.phase !== 'preparation' && run?.phase !== 'preparation_review') {
      return sorted.filter((n) => n > conferenceOffset);
    }
    return sorted;
  }, [stepsVm, run?.stepSeq, conferenceOffset, run?.phase]);
  const liveActivityFor = useCallback(
    (delegateId: string) => liveActivities.find((item) => item.delegateId === delegateId) ?? undefined,
    [liveActivities],
  );

  // §revision 2.0 D: a rewind/jump selection resolves DIRECTLY — the anchor
  // endpoint locates the committed step in the persisted stream record and
  // the bounded historical viewport renders it. The old 350ms
  // `loadEarlier()` retry loop is gone: it dead-ended at the retention cap
  // (the picker advertised steps the capped loader could never reach).
  // The stream flashes the section once the historical window renders it.
  useEffect(() => {
    if (!jumpRequest) return;
    pagedStream.jumpToStep(jumpRequest.step);
    // Re-arm only when a NEW jump is selected (the nonce changes); the
    // anchor fetch + window render happen inside the hook.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest?.nonce]);

  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const live = run?.status === 'running' || run?.status === 'paused';
  const preparing = phaseView === 'preparation';
  const conferenceOperational = run !== undefined && run.phase !== 'preparation' && run.phase !== 'preparation_review' && run.phase !== 'conference_reset';

  const defaultStep = useMemo(
    () => proceedingsDefaultOpenStep(stepsVm, run?.stepSeq ?? 0, terminal),
    [stepsVm, run?.stepSeq, terminal],
  );
  const effectiveExpandedSteps = useMemo(() => {
    if (!terminal) {
      const expanded = new Set(stepsVm.map((stepVm) => stepVm.step));
      for (const step of collapsedSteps) expanded.delete(step);
      for (const step of expandedSteps) expanded.add(step);
      return expanded;
    }
    const expanded = new Set(expandedSteps);
    if (expanded.size === 0 && !collapsedSteps.has(defaultStep)) expanded.add(defaultStep);
    return expanded;
  }, [stepsVm, terminal, expandedSteps, collapsedSteps, defaultStep]);

  const toggleStep = useCallback((step: number) => {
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
  }, [effectiveExpandedSteps]);

  useEffect(() => {
    setExpandedSteps(new Set());
    setCollapsedSteps(new Set());
    setDensity('full-detail');
    setSurface({ kind: 'proceedings' });
  }, [runId]);

  useEffect(() => {
    if (selection.kind !== 'activity') return;
    if (previousActivityRef.current === selection.activityId) return;
    previousActivityRef.current = selection.activityId;
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setFocusToolCallId(pendingFocusRef.current);
    setFocusReasoningId(pendingReasoningFocusRef.current);
    pendingFocusRef.current = undefined;
    pendingReasoningFocusRef.current = undefined;
  }, [selection]);

  // -- Selection routing (ui-revamp §7.3) -------------------------------------
  // §perf: stable identities — memoized rows (roster/stream leaves) compare
  // callback props by reference; these close only over stable setters/props.
  const selectActivity = useCallback((activityId: string, focusToolCallIdArg?: string, focusReasoningIdArg?: string) => {
    // §remediation S2: stream moments carry the server activity id directly;
    // no invocation-record resolution is needed on the selection path.
    // Inspector selection does not move the proceedings cursor. Cursor
    // changes rebuild the full historical stream and delay the inspector.
    pendingFocusRef.current = focusToolCallIdArg;
    pendingReasoningFocusRef.current = focusReasoningIdArg;
    onSelectionChange({ kind: 'activity', activityId });
    setFocusToolCallId(focusToolCallIdArg);
    setFocusReasoningId(focusReasoningIdArg);
    setControlsOpen(false);
  }, [onSelectionChange]);

  const selectPublicEvent = useCallback((eventId: string) => {
    onSelectionChange({ kind: 'public_event', eventId });
    setControlsOpen(false);
  }, [onSelectionChange]);

  const selectMotion = useCallback((motionId: string) => {
    onSelectionChange({ kind: 'motion', motionId });
    setControlsOpen(false);
  }, [onSelectionChange]);

  const selectDelegate = useCallback((delegateId: string) => {
    onSelectionChange({ kind: 'delegate', delegateId });
    setControlsOpen(false);
  }, [onSelectionChange]);

  const closeInspector = useCallback(() => {
    onSelectionChange({ kind: 'none' });
    setFocusToolCallId(undefined);
    setFocusReasoningId(undefined);
  }, [onSelectionChange]);

  const returnToLive = useCallback(() => onCursorChange({ mode: 'live' }), [onCursorChange]);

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
  const selectedPublicEvent = selection.kind === 'public_event'
    ? (proceedingsRows.find((row): row is Extract<ProceedingsFlatRow, { kind: 'public-card' }> => row.kind === 'public-card' && row.card.event.id === selection.eventId)?.card.event
      ?? publicEvents.find((item) => item.id === selection.eventId))
    : undefined;

  const selectedActivityId = selection.kind === 'activity' ? selection.activityId : undefined;
  const activityDetail = useActivityDetail(runId, selectedActivityId);
  const activityTrace = useActivityTrace(runId, selectedActivityId);
  // §38: the activity inspector reads its tool calls and reasoning from the
  // FOCUSED v2 trace of the selected activity (never run-wide arrays — those
  // load only for the delegate inspector / preparation desk).
  const selectedActivityToolCalls = useMemo(
    () => (activityTrace.data ? toolCallRecordsFromTrace(activityTrace.data) : []),
    [activityTrace.data],
  );
  const focusedToolName = useMemo(
    () => (focusToolCallId ? selectedActivityToolCalls.find((call) => call.providerCallId === focusToolCallId)?.name : undefined),
    [focusToolCallId, selectedActivityToolCalls],
  );
  const selectedActivityReasoning = useMemo(
    () => (selectedActivityId && activityTrace.data ? toolReasoningRowsFromTrace(activityTrace.data, selectedActivityId).reasoningRows : []),
    [selectedActivityId, activityTrace.data],
  );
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
    const tree = buildV2TraceTree(trace, { reasoningRows: selectedActivityReasoning, reasoningAvailable: selectedActivityReasoning.length > 0 });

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
  }, [activityDetail.data, activityTrace.data, selectedActivityReasoning]);

  const activityShell = useMemo<InvocationShim | undefined>(() => {
    if (activityVm) return activityVm.activity;
    if (!selectedActivityId) return undefined;
    const moment = moments.find((item) => item.activityId === selectedActivityId);
    const invocation = invocations.find((item) => item.activity_id === selectedActivityId);
    if (!moment && !invocation) return undefined;
    const startedAt = moment?.startedAt ?? invocation?.created_at ?? new Date(0).toISOString();
    const shell: InvocationShim = {
      id: selectedActivityId,
      delegate_id: moment?.actorId ?? invocation?.delegate_id ?? '',
      reason: moment?.title ?? invocation?.reason ?? 'activity',
      status: moment?.status ?? invocation?.status ?? 'running',
      stage: 'committed',
      created_at: startedAt,
    };
    const step = moment ? proceedingsMomentStep(moment) : invocation?.step_seq;
    if (step !== undefined && step !== null) shell.step_seq = step;
    return shell;
  }, [activityVm, invocations, moments, selectedActivityId]);

  const retryTrace = () => {
    if (!run || !selectedActivityId) return;
    void queryClient.invalidateQueries({ queryKey: workspaceFamily(run.id, 'activity') });
    void queryClient.invalidateQueries({ queryKey: workspaceFamily(run.id, 'activity-trace') });
  };

  const overlay = !desktop && selection.kind !== 'none';
  const inspectorOpen = selection.kind !== 'none';
  const leftCollapsed = selectShouldCollapseLeftRail(compact, inspectorOpen);

  const inspectorBody = (() => {
    if (selection.kind === 'activity' && activityShell) {
      const activityStep = activityVm?.vm.step ?? activityShell.step_seq ?? 0;
      return (
        <ActivityInspector
          runId={runId}
          detail={activityDetail.data}
          events={events}
          documents={documents}
          rooms={rooms}
          currentState={stateQ.data}
          activityToolCalls={selectedActivityToolCalls}
          focusedToolName={focusedToolName}
          activity={activityShell}
          trace={activityVm?.vm}
          delegates={delegates}
          historical={selectActivityIsHistorical(activityStep, run, cursor)}
          terminal={terminal}
          loading={!activityVm && (activityDetail.isLoading || activityTrace.isLoading || activityDetail.isFetching || activityTrace.isFetching)}
          traceError={activityDetail.isError || activityTrace.isError}
          expandedIds={expandedIds}
          collapsedIds={collapsedIds}
          focusToolCallId={focusToolCallId}
          reasoningRows={selectedActivityReasoning}
          focusReasoningId={focusReasoningId}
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
          delegates={delegates}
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
      return <SessionHistoryPanel sessions={sessionHistory} onClose={closeInspector} isLoading={eventsQ.isLoading} />;
    }
    return <EmptyInspectorState />;
  })();

  // -- Left rail (ui-revamp §8) ----------------------------------------------
  const chairUnavailable = chairCapabilitiesQ.isError;
  const controls = (
    <div className="workspace-controls-stack">
      {!preparing && conferenceOperational ? (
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
          conferenceOffset={conferenceOffset}
          onCommand={onCommand}
          onOpenRunDetails={() => {
            setControlsOpen(false);
            onOpenRunDetails?.();
          }}
          onRewind={(step) => { setJumpRequest({ step, nonce: Date.now() }); }}
        />
      ) : null}
      {!preparing && conferenceOperational ? (
        <>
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
        </>
      ) : null}
    </div>
  );

  // -- Center surface (ui-revamp §9) ------------------------------------------
  // §7: status semantics live in the pure view model; run status is the only
  // source of truth and never contradicts the global header.
  const surfaceStatus = workspaceStatusLabel(run, stateQ.data);

  const center = (() => {
    if (preparing) {
      return (
        <PreparationSurface
          run={run}
          state={stateQ.data}
          delegates={delegates}
          invocations={invocations}
          liveActivities={liveActivities}
          documents={documents}
          toolCalls={toolCalls}
          traces={traces}
          pending={pending}
          control={controlQ.data}
          onCommand={onCommand}
        />
      );
    }
    if (!conferenceOperational) {
      return <ConferenceGate phase={run?.phase} preparedCount={stateQ.data?.prepared?.length ?? 0} delegateCount={delegates.length} />;
    }
    // Task 6: procedural phase gating — roll_call and gsl get dedicated panels above proceedings
    const getProceduralPhase = (r: Run | undefined): string | undefined => {
      if (!r) return undefined;
      if ('proceduralPhase' in r) {
        const v = (r as unknown as Record<string, unknown>)['proceduralPhase'];
        if (typeof v === 'string') return v;
      }
      return r.phase;
    };
    const proceduralPhase = getProceduralPhase(run);
    const rollCallActive = proceduralPhase === 'roll_call';
    const gslActive = proceduralPhase === 'gsl';
    switch (surface.kind) {
      case 'proceedings': {
        const phasePanel = rollCallActive ? (
          <RollCallStrip runId={runId ?? ''} delegates={delegates} overview={rollCallQ.data} loading={rollCallQ.isLoading} />
        ) : gslActive ? (
          <GSLQueuePanel runId={runId ?? ''} queue={gslQ.data} loading={gslQ.isLoading} />
        ) : null;
        return (
          <>
            {phasePanel}
            <ProceedingsSurface
              run={run}
              stepsVm={stepsVm}
              moments={moments}
              delegates={delegates}
              live={live}
              density={density}
              expandedSteps={effectiveExpandedSteps}
              onToggleStep={toggleStep}
              selectedActivityId={deferredSelection.kind === 'activity' ? deferredSelection.activityId : undefined}
              selectedEventId={deferredSelection.kind === 'public_event' ? deferredSelection.eventId : undefined}
              cursor={cursor}
              session={stateQ.data?.activeSession}
              sessionCount={stateQ.data?.sessionCount ?? 0}
              onReturnLive={returnToLive}
              onSelectActivity={selectActivity}
              onSelectPublicEvent={selectPublicEvent}
              onSelectMotion={selectMotion}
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
              onSelectCorrespondence={(step, stepId) => setCorrespondenceStep({ step, stepId })}
              jumpRequest={jumpRequest}
              hasEarlier={pagedStream.hasEarlier}
              historyCapReached={pagedStream.historyCapReached}
              loadingEarlier={pagedStream.loadingEarlier}
              onLoadEarlier={pagedStream.loadEarlier}
              mode={pagedStream.mode}
              historicalAnchorStep={pagedStream.historicalAnchorStep}
              historicalLoading={pagedStream.historicalLoading}
              historicalError={pagedStream.historicalError}
              hasHistoricalEarlier={pagedStream.hasHistoricalEarlier}
              hasHistoricalLater={pagedStream.hasHistoricalLater}
              loadingHistoricalPage={pagedStream.loadingHistoricalPage}
              onLoadHistoricalEarlier={pagedStream.loadHistoricalEarlier}
              onLoadHistoricalNewer={pagedStream.loadHistoricalNewer}
              onHistoricalRetry={pagedStream.historicalRetry}
              onReturnLiveFromHistorical={pagedStream.returnLive}
              onPreviewActivity={previewActivity}
              sessionsActive={selection.kind === 'sessions'}
              onOpenSessions={() => {
                onSelectionChange({ kind: 'sessions' });
                setControlsOpen(false);
              }}
              onOpenWorkspaceControls={narrow ? () => {
                setControlsOpen(true);
                closeInspector();
              } : undefined}
              conferenceOffset={conferenceOffset}
            />
          </>
        );
      }
      case 'substream_lobby':
        return <SubstreamLobbySurface rooms={rooms} onSelectRoom={(roomId) => navigateSurface({ kind: 'substream', roomId })} />;
      case 'substream': {
        const room = rooms.find((item) => item.id === surface.roomId);
        if (!room) {
          return (
            <div className="ws-surface ws-surface--substream-room">
              <InlineNotice title="Room unavailable" tone="warning">The room is not visible in this view or no longer exists.</InlineNotice>
            </div>
          );
        }
        return (
          <div className="ws-surface ws-surface--substream-room">
            <SubstreamRoom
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
          </div>
        );
      }
      case 'documents':
        return <DocumentsSurface documents={documents} delegates={delegates} onSelectDocument={(documentId) => navigateSurface({ kind: 'document', documentId })} isLoading={documentsQ.isLoading} runId={runId ?? undefined} />;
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
      case 'journey':
        return <JourneySurface run={run} documents={documents} onLoadState={(stepSeq)=>onCursorChange({mode:'historical',stepSeq})} />;
    }
  })();

  const gridClass = [
    'workspace-grid',
    leftCollapsed ? 'workspace-grid--left-collapsed' : '',
    preparing ? 'workspace-grid--preparation' : '',
  ].filter(Boolean).join(' ');

  const sheetMeta = inspectorSheetMeta(selection, {
    delegates,
    activityDelegateId: activityVm?.activity.delegate_id,
    publicEventActorId: selectedPublicEvent?.actorId ?? undefined,
  });

  return (
    <div className={gridClass}>
      {!preparing ? (
        <div className="workspace-col workspace-col--left">
          {controls}
          <a className="workspace-integrity" href="#diagnostics" data-state={integrityState(integrityQ.data, integrityQ.isError)}>
            <ShieldCheck size={12} aria-hidden="true" />
            <span>{integrityLabel(integrityQ.data, integrityQ.isError, integrityQ.isLoading)}</span>
            <span className="workspace-integrity__link">Diagnostics</span>
          </a>
        </div>
      ) : null}
      <div className="workspace-col workspace-col--center">
        {!preparing && conferenceOperational && mobile ? (
          <ConferenceControlBar
            run={run}
            control={controlQ.data}
            pending={pending}
            historical={cursor.mode === 'historical'}
            status={surfaceStatus}
            blockingCount={participation.items.filter((item) => isParticipationOutstanding(item)).length}
            onCommand={onCommand}
            onOpenControls={() => {
              setControlsOpen(true);
              closeInspector();
            }}
          />
        ) : null}
        {!preparing && surface.kind !== 'proceedings' ? (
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
        ) : null}
        {center}
      </div>
      {desktop && !preparing ? (
        <div className="workspace-col workspace-col--right">
          {inspectorBody}
        </div>
      ) : null}

      {!desktop && !preparing ? (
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

      <CorrespondenceSheet runId={runId} step={correspondenceStep} delegates={delegates} onClose={() => setCorrespondenceStep(undefined)} />

      {narrow && !preparing ? (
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

      {!preparing ? (
        <SideSheet
          open={chairSheetOpen}
          onClose={() => setChairSheetOpen(false)}
          title="Chair actions"
          subtitle="Procedural commands driven by server capabilities"
          width={420}
          maxWidth={560}
          footer={undefined}
        >
          {chairUnavailable ? (
            <div className="chair-sheet__unavailable">
              <GavelIcon size={16} aria-hidden="true" />
              <p>Chair actions unavailable</p>
              <p className="chair-sheet__unavailable-sub">Authorization or capability data could not be loaded.</p>
            </div>
          ) : (
            <ChairControlPanel
              runId={runId ?? ''}
              capabilities={chairCapabilitiesQ.data}
              delegates={delegates}
              onRefetch={() => void chairCapabilitiesQ.refetch()}
            />
          )}
        </SideSheet>
      ) : null}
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

function CorrespondenceSheet({ runId, step, delegates, onClose }: { runId: string | undefined; step: { step: number; stepId: string } | undefined; delegates: import('../types.js').Delegate[]; onClose: () => void }) {
  const notesQ = useDirectNotes(runId);
  const notes = useMemo(() => (notesQ.data ?? []).filter((n) => n.committed_step_id === step?.stepId), [notesQ.data, step?.stepId]);
  return (
    <SideSheet open={step !== undefined} onClose={onClose} title={step ? `Correspondence · Step ${step.step}` : 'Correspondence'} subtitle={step ? `Private notes committed in this interval` : undefined}>
      {notesQ.isLoading ? <SkeletonRows rows={3} /> : notes.length === 0 ? <EmptyState title="No correspondence in this interval" text="No private notes were committed during this step." /> : <CorrespondenceThread notes={notes} delegates={delegates} />}
    </SideSheet>
  );
}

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
    case 'journey':
      return { type: 'open_journey' };
  }
}

export type { InspectorSelection };
