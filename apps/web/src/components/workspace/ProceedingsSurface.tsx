import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSession, Delegate, Invocation, ResolutionStep, Run, ToolCallRecord, TraceEvent, ViewCursor } from '../../types.js';
import type { ProceedingsStepVm } from '../../view-models/proceedings.js';
import { SessionBar } from './SessionBar.js';
import { ProceedingsStream, type StreamDisplayMode } from './ProceedingsStream.js';

export type ProceedingsSurfaceProps = {
  run: Run | undefined;
  stepsVm: ProceedingsStepVm[];
  events: TraceEvent[];
  invocations: Invocation[];
  delegates: Delegate[];
  live: boolean;
  density: StreamDisplayMode;
  onDensityChange: (mode: StreamDisplayMode) => void;
  expandedSteps: Set<number>;
  onToggleStep: (step: number) => void;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  cursor: ViewCursor;
  session: ActiveSession | null | undefined;
  sessionCount: number;
  onReturnLive: () => void;
  onSelectActivity: (activityId: string, focusToolCallId?: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  onSelectDelegate: (delegateId: string) => void;
  onSelectStep: (stepId: string, step: number) => void;
  jumpRequest: { step: number; nonce: number } | undefined;
  /** §audit PERF-15: paged stream — "load earlier" appends the previous
   * page of stream moments to the workspace's loaded set. */
  hasEarlier: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
};

/** The Proceedings center surface (ui-revamp §9.2): session bar + toolbar +
 * step-grouped stream. The stream remains the official narrative center. */
export function ProceedingsSurface(props: ProceedingsSurfaceProps) {
  const { run, stepsVm, events, invocations, delegates, live, density, onDensityChange, expandedSteps, onToggleStep, selectedActivityId, selectedEventId, cursor, session, sessionCount, onReturnLive, onSelectActivity, onSelectPublicEvent, onSelectDelegate, onSelectStep, jumpRequest, hasEarlier, loadingEarlier, onLoadEarlier } = props;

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
    const currentStep = run?.stepSeq ?? cursor.stepSeq;
    const terminal = run?.status === 'completed' || run?.status === 'failed';
    if (terminal) {
      return { text: `Viewing step ${cursor.stepSeq} of ${currentStep} · Historical activity`, actionLabel: 'Return to final state', onReturn: onReturnLive };
    }
    return { text: `Viewing step ${cursor.stepSeq} · Live run is currently at step ${currentStep}`, actionLabel: 'Return live', onReturn: onReturnLive };
  }, [cursor, run, onReturnLive]);

  return (
    <div className="ws-surface ws-surface--proceedings">
      <SessionBar session={session} sessionCount={sessionCount} />
      {hasEarlier ? (
        <div className="stream-load-earlier">
          <button type="button" className="btn btn--ghost btn--sm" onClick={onLoadEarlier} disabled={loadingEarlier}>
            {loadingEarlier ? 'Loading earlier events…' : 'Load earlier events'}
          </button>
        </div>
      ) : null}
      <ProceedingsStream
        run={run}
        stepsVm={stepsVm}
        events={events}
        invocations={invocations}
        delegates={delegates}
        live={live}
        followLatest={followLatest}
        density={density}
        onDensityChange={onDensityChange}
        expandedSteps={expandedSteps}
        onToggleStep={onToggleStep}
        selectedActivityId={selectedActivityId}
        selectedEventId={selectedEventId}
        session={session}
        historicalBanner={historicalBanner}
        onFollowLatest={setFollowLatest}
        onSelectActivity={onSelectActivity}
        onSelectPublicEvent={onSelectPublicEvent}
        onSelectDelegate={onSelectDelegate}
        onSelectStep={onSelectStep}
        jumpRequest={jumpRequest}
      />
    </div>
  );
}
