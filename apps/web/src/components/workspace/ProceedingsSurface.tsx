import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSession, Delegate, Run, StreamMoment, ViewCursor } from '../../types.js';
import type { StreamWindowMode } from '../../api/workspace-queries.js';
import type { ProceedingsStepVm } from '../../view-models/proceedings.js';
import { SessionBar } from './SessionBar.js';
import { ProceedingsStream, type StreamDisplayMode } from './ProceedingsStream.js';

export type ProceedingsSurfaceProps = {
  run: Run | undefined;
  stepsVm: ProceedingsStepVm[];
  /** §remediation S2: the loaded stream moments (the live edge). */
  moments: StreamMoment[];
  delegates: Delegate[];
  live: boolean;
  density: StreamDisplayMode;
  expandedSteps: Set<number>;
  onToggleStep: (step: number) => void;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  cursor: ViewCursor;
  session: ActiveSession | null | undefined;
  sessionCount: number;
  onReturnLive: () => void;
  onSelectActivity: (activityId: string, focusToolCallId?: string, focusReasoningId?: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  onSelectMotion: (motionId: string) => void;
  onSelectDelegate: (delegateId: string) => void;
  onSelectStep: (stepId: string, step: number) => void;
  onSelectCorrespondence?: (step: number, stepId: string) => void;
  jumpRequest: { step: number; nonce: number } | undefined;
  /** §audit PERF-15: paged stream — "load earlier" appends the previous
   * page of stream moments to the workspace's loaded set. */
  hasEarlier: boolean;
  /** §post-remediation Revision B: retention cap reached with more history
   * available — Load-earlier is replaced by the limit notice. */
  historyCapReached: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  // ---- §revision 2.0 D: historical navigation mode ----
  mode: StreamWindowMode;
  historicalAnchorStep: number | null;
  historicalLoading: boolean;
  historicalError: string | null;
  hasHistoricalEarlier: boolean;
  hasHistoricalLater: boolean;
  loadingHistoricalPage: boolean;
  onLoadHistoricalEarlier: () => void;
  onLoadHistoricalNewer: () => void;
  onHistoricalRetry: () => void;
  onReturnLiveFromHistorical: () => void;
  onPreviewActivity?: ((activityId: string) => void) | undefined;
  sessionsActive?: boolean | undefined;
  onOpenSessions?: (() => void) | undefined;
  onOpenWorkspaceControls?: (() => void) | undefined;
  conferenceOffset?: number | undefined;
};

/** The Proceedings center surface (ui-revamp §9.2): session bar + toolbar +
 * step-grouped stream. The stream remains the official narrative center. */
function ProceedingsSurfaceInner(props: ProceedingsSurfaceProps) {
  const { run, stepsVm, moments, delegates, live, density, expandedSteps, onToggleStep, selectedActivityId, selectedEventId, cursor, session, sessionCount, onReturnLive, onSelectActivity, onSelectPublicEvent, onSelectMotion, onSelectDelegate, onSelectStep, onSelectCorrespondence, jumpRequest } = props;

  // Local follow-latest (per run); the caller is notified on change.
  const [followLatest, setFollowLatest] = useState(true);
  const runId = run?.id;
  // Reset follow only when the selected run ACTUALLY changes. `run` derives
  // from `run.data ?? selectedRun`, which can transiently flicker through
  // undefined while the run query refetches; resetting on that flicker would
  // silently re-enable follow after the user turned it off (corrective
  // revision: the float must stay hidden until the user opts back in).
  const previousRunIdRef = useRef<string | undefined>(runId);
  useEffect(() => {
    if (runId !== undefined && previousRunIdRef.current !== runId) {
      previousRunIdRef.current = runId;
      setFollowLatest(true);
    }
  }, [runId]);

  const historicalBanner = useMemo(() => {
    if (cursor.mode !== 'historical') return undefined;
    const offset = props.conferenceOffset ?? 0;
    const toDisplay = (n: number) => (offset > 0 ? Math.max(1, n - offset) : n);
    const currentStep = run?.stepSeq ?? cursor.stepSeq;
    const displayCursor = toDisplay(cursor.stepSeq);
    const displayCurrent = toDisplay(currentStep);
    const terminal = run?.status === 'completed' || run?.status === 'failed';
    if (terminal) {
      return { text: `Viewing step ${displayCursor} of ${displayCurrent} · Historical activity`, actionLabel: 'Return to final state', onReturn: onReturnLive };
    }
    return { text: `Viewing step ${displayCursor} · Live run is currently at step ${displayCurrent}`, actionLabel: 'Return live', onReturn: onReturnLive };
  }, [cursor, run, onReturnLive, props.conferenceOffset]);

  return (
    <div className="ws-surface ws-surface--proceedings">
      <SessionBar session={session} sessionCount={sessionCount} />
      <ProceedingsStream
        run={run}
        stepsVm={stepsVm}
        moments={moments}
        delegates={delegates}
        live={live}
        followLatest={followLatest}
        density={density}
        expandedSteps={expandedSteps}
        onToggleStep={onToggleStep}
        selectedActivityId={selectedActivityId}
        selectedEventId={selectedEventId}
        session={session}
        historicalBanner={historicalBanner}
        onFollowLatest={setFollowLatest}
        onSelectActivity={onSelectActivity}
        onSelectPublicEvent={onSelectPublicEvent}
        onSelectMotion={onSelectMotion}
        onSelectDelegate={onSelectDelegate}
        onSelectStep={onSelectStep}
        onSelectCorrespondence={onSelectCorrespondence}
        jumpRequest={jumpRequest}
        hasEarlier={props.hasEarlier}
        historyCapReached={props.historyCapReached}
        loadingEarlier={props.loadingEarlier}
        onLoadEarlier={props.onLoadEarlier}
        mode={props.mode}
        historicalAnchorStep={props.historicalAnchorStep}
        historicalLoading={props.historicalLoading}
        historicalError={props.historicalError}
        hasHistoricalEarlier={props.hasHistoricalEarlier}
        hasHistoricalLater={props.hasHistoricalLater}
        loadingHistoricalPage={props.loadingHistoricalPage}
        onLoadHistoricalEarlier={props.onLoadHistoricalEarlier}
        onLoadHistoricalNewer={props.onLoadHistoricalNewer}
        onReturnLive={props.onReturnLiveFromHistorical}
        onHistoricalRetry={props.onHistoricalRetry}
        sessionsActive={props.sessionsActive}
        onOpenSessions={props.onOpenSessions}
        onOpenWorkspaceControls={props.onOpenWorkspaceControls}
        onPreviewActivity={props.onPreviewActivity}
        conferenceOffset={props.conferenceOffset}
      />
    </div>
  );
}

/** Inspector selection must not rebuild the full chronological stream. */
export const ProceedingsSurface = memo(ProceedingsSurfaceInner, (previous, next) => (
  previous.run === next.run
  && previous.stepsVm === next.stepsVm
  && previous.moments === next.moments
  && previous.delegates === next.delegates
  && previous.live === next.live
  && previous.density === next.density
  && previous.expandedSteps === next.expandedSteps
  && previous.cursor === next.cursor
  && previous.session === next.session
  && previous.sessionCount === next.sessionCount
  && previous.jumpRequest === next.jumpRequest
  && previous.hasEarlier === next.hasEarlier
  && previous.loadingEarlier === next.loadingEarlier
  && previous.historyCapReached === next.historyCapReached
  && previous.mode === next.mode
  && previous.historicalAnchorStep === next.historicalAnchorStep
  && previous.historicalLoading === next.historicalLoading
  && previous.historicalError === next.historicalError
  && previous.hasHistoricalEarlier === next.hasHistoricalEarlier
  && previous.hasHistoricalLater === next.hasHistoricalLater
  && previous.loadingHistoricalPage === next.loadingHistoricalPage
  && previous.sessionsActive === next.sessionsActive
  && (previous.onOpenSessions ?? null) === (next.onOpenSessions ?? null)
  && (previous.onOpenWorkspaceControls ?? null) === (next.onOpenWorkspaceControls ?? null)
  && previous.selectedActivityId === next.selectedActivityId
  && previous.selectedEventId === next.selectedEventId
  && (previous.conferenceOffset ?? 0) === (next.conferenceOffset ?? 0)
));
