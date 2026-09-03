import { CirclePause, FastForward, Square, StepForward } from 'lucide-react';
import type { ControlAction, Run, RunControlView } from '../types.js';
import { deriveLifecycleState, selectControlEnablement } from '../committeeWorkspace.selectors.js';
import { Tip } from './primitives.js';
import '../styles/workspace.css';

export type RunControlPanelProps = {
  run?: Run | undefined;
  control?: RunControlView | undefined;
  pending?: string | undefined;
  /** §19.6.6: true while viewing a historical step — all controls disabled. */
  historical?: boolean | undefined;
  onCommand: (type: Exclude<ControlAction, 'continue_deferred' | 'recover'>) => void;
};

/**
 * The one run-motion bar: pause-after-step, run-next-step, stop-now,
 * auto-run. Enablement follows the §3.6 matrix from the persistent control
 * lifecycle. Shared by the conference rail (inside the play-by-play
 * console) and the preparation commandbar slot — one panel, one hook.
 */
export function RunControlPanel({ run, control, pending, historical, onCommand }: RunControlPanelProps) {
  // §19.4/§19.6.6: while the inspector is on a historical step, every
  // control is disabled — history is read-only and never mutates the run.
  const blocked = historical;
  const lifecycle = deriveLifecycleState(run, control, pending, run?.stepSeq ?? 0);
  const hasNext = Boolean(run) && lifecycle !== 'completed' && lifecycle !== 'failed' && run?.phase !== 'run_complete';
  const enablement = selectControlEnablement(lifecycle, hasNext);
  const pauseQueued = lifecycle === 'pause_queued';

  return (
    <div className="pbp__controls" aria-label="Execution controls">
      <Tip label="Pause after the current step settles; stop before the next step (Shift+Enter)">
        <button
          type="button"
          className={`btn pbp__btn${pauseQueued ? ' is-queued' : ''}`}
          disabled={blocked || !enablement.pauseAfterStep && !pauseQueued}
          aria-pressed={pauseQueued}
          onClick={() => onCommand('pause_after_step')}
        >
          <CirclePause size={18} aria-hidden="true" />
          <span className="sr-only">{pauseQueued ? 'Pause queued' : 'Pause after current step'}</span>
        </button>
      </Tip>
      <Tip label="Execute exactly one next step, then stay paused (Space)">
        <button
          type="button"
          className="btn pbp__btn pbp__btn--primary"
          disabled={blocked || !enablement.runNextStep}
          onClick={() => onCommand('play_next')}
        >
          <StepForward size={18} aria-hidden="true" />
          <span className="sr-only">Run next step</span>
        </button>
      </Tip>
      <Tip label="Abort the active attempt now; nothing uncommitted is kept (P)">
        <button
          type="button"
          className="btn pbp__btn pbp__btn--stop"
          disabled={blocked || !enablement.stopNow}
          onClick={() => onCommand('stop_now')}
        >
          <Square size={16} aria-hidden="true" />
          <span className="sr-only">{lifecycle === 'stopping' ? 'Stopping' : 'Stop now'}</span>
        </button>
      </Tip>
      <Tip label="Run continuously until paused or the run completes (start_auto)">
        <button
          type="button"
          className="btn pbp__btn"
          disabled={blocked || !enablement.autoRun}
          onClick={() => onCommand('start_auto')}
        >
          <FastForward size={18} aria-hidden="true" />
          <span className="sr-only">Auto-run</span>
        </button>
      </Tip>
    </div>
  );
}
