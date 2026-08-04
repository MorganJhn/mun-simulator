import { Check, Info, OctagonAlert, TriangleAlert } from 'lucide-react';
import type { ProceduralState, Run } from '../types.js';

export type PhaseGroup = 'prepare' | 'motions' | 'caucus' | 'complete';

const PHASES: Array<{ group: PhaseGroup; label: string; states: string[] }> = [
  { group: 'prepare', label: 'Prepare', states: ['preparation', 'conference_reset'] },
  { group: 'motions', label: 'Motions', states: ['motion_window', 'motion_validation', 'motion_ballot'] },
  {
    group: 'caucus',
    label: 'Caucus',
    states: ['caucus_open', 'floor_window', 'speaker_recognition', 'speech', 'listener_batch', 'formal_point_window', 'point_response'],
  },
  { group: 'complete', label: 'Complete', states: ['caucus_closed', 'run_complete'] },
];

function groupForPhase(phase: string): PhaseGroup | undefined {
  return PHASES.find((entry) => entry.states.includes(phase))?.group;
}

function formatSeconds(totalSeconds: number): string {
  const whole = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function elapsedSeconds(run: Run): number | null {
  const start = Date.parse(run.createdAt);
  const end = Date.parse(run.updatedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.max(0, Math.floor((end - start) / 1000));
}

function renderClock(run: Run | undefined, state: ProceduralState | undefined, activeGroup: PhaseGroup | undefined) {
  if (!run) return null;
  if (run.status === 'completed') {
    const elapsed = elapsedSeconds(run);
    if (elapsed === null) return null;
    return (
      <span className="context-rail__clock">
        Elapsed <strong>{formatSeconds(elapsed)}</strong>
      </span>
    );
  }
  if ((activeGroup === 'motions' || activeGroup === 'caucus') && state?.selectedMotion) {
    if (state.caucusRemaining === undefined) return null;
    return (
      <span className="context-rail__clock">
        <strong>{formatSeconds(Math.ceil(state.caucusRemaining))}</strong> remaining
        <span className="context-rail__clock-extra">of {state.selectedMotion.totalSeconds}s</span>
      </span>
    );
  }
  return null;
}

export type RailAlert = {
  kind: 'warning' | 'error' | 'info';
  label: string;
  onClick?: () => void;
};

export type ContextRailProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  live: boolean;
  displayedStep: number;
  latestStep: number;
  onPhaseClick: (group: PhaseGroup) => void;
  alerts: RailAlert[];
};

/** 40 px run context rail: phase segments, clock, observer position, alerts. */
export function ContextRail({ run, state, live, displayedStep, latestStep, onPhaseClick, alerts }: ContextRailProps) {
  const activeGroup = run ? groupForPhase(run.phase) : undefined;
  const activeIndex = activeGroup ? PHASES.findIndex((entry) => entry.group === activeGroup) : -1;
  const clock = renderClock(run, state, activeGroup);

  return (
    <div className="context-rail">
      <div className="context-rail__phase" role="group" aria-label="Procedure phase">
        {PHASES.map((entry, index) => {
          const isPast = activeIndex >= 0 && index < activeIndex;
          const isActive = index === activeIndex;
          const phaseState = isPast ? 'completed' : isActive ? 'active' : 'upcoming';
          return (
            <button
              type="button"
              key={entry.group}
              className={`phase-seg${isPast ? ' is-past' : ''}${isActive ? ' is-active' : ''}${!isPast && !isActive ? ' is-future' : ''}`}
              aria-label={`${entry.label} phase, ${phaseState}`}
              disabled={!isPast}
              onClick={() => onPhaseClick(entry.group)}
            >
              <span className="phase-seg__dot" aria-hidden="true" />
              {isPast ? <Check size={12} className="phase-seg__check" aria-hidden="true" /> : null}
              {entry.label}
            </button>
          );
        })}
      </div>

      {clock ? (
        <>
          <span className="context-rail__sep" aria-hidden="true" />
          {clock}
        </>
      ) : null}

      {live ? (
        <span className="context-rail__position">
          Viewing live · <span className="mono">Step {latestStep}</span>
        </span>
      ) : (
        <span className="history-banner">
          HISTORICAL VIEW · <span className="mono">Step {displayedStep} of {latestStep}</span>
        </span>
      )}

      {alerts.length > 0 ? (
        <div className="context-rail__alerts">
          {alerts.map((alert, index) => {
            const AlertIcon = alert.kind === 'error' ? OctagonAlert : alert.kind === 'info' ? Info : TriangleAlert;
            const modifier = alert.kind === 'error' ? ' rail-alert--error' : alert.kind === 'info' ? ' rail-alert--info' : '';
            const className = `rail-alert${modifier}`;
            return alert.onClick ? (
              <button type="button" key={`${alert.kind}-${index}`} className={className} onClick={alert.onClick}>
                <AlertIcon size={14} />{alert.label}
              </button>
            ) : (
              <span key={`${alert.kind}-${index}`} className={className}>
                <AlertIcon size={14} />{alert.label}
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
