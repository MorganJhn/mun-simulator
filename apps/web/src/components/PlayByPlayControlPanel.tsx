import { PauseCircle, Play, Square, Zap } from 'lucide-react';
import type { Delegate, Invocation, ProceduralState, ResolutionStep, Run } from '../types.js';
import { currentSpeakerName } from '../lib.js';
import { eventLabel, nextStepLabel, statusTone } from '../present.js';
import { StatusIndicator, Tip } from './primitives.js';
import '../styles/workspace.css';

export type PlayByPlayControlPanelProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  steps: ResolutionStep[];
  invocations: Invocation[];
  pending?: string | undefined;
  onCommand: (type: 'advance_one_step' | 'run_to_pause' | 'pause') => void;
  onOpenRunDetails?: (() => void) | undefined;
};

/**
 * Left play-by-play console (§12-13, §A4-A5): current/next step, execution
 * context, and the four execution controls. Auto-run is not supported by the
 * engine (no continuous-execution command), so it renders disabled (§A2).
 */
export function PlayByPlayControlPanel({ run, state, delegates, steps, invocations, pending, onCommand, onOpenRunDetails }: PlayByPlayControlPanelProps) {
  const terminal = !run || run.status === 'completed' || run.status === 'failed';
  const busy = pending !== undefined;
  const canRun = !terminal && !busy;
  const currentStep = steps.at(-1);
  const currentStepLabel = currentStep ? eventLabel(currentStep.type) : 'No step committed yet';
  const currentStepStatus = run?.status === 'completed' ? 'Finished' : run?.status === 'failed' ? 'Failed' : busy ? 'Running' : run ? 'Finished' : '—';
  const nextLabel = nextStepLabel(run);
  const speaker = currentSpeakerName(state, delegates);
  // Active = delegates participating in the latest committed opportunity (§A5).
  const latestStep = run?.stepSeq ?? 0;
  const activeCount = new Set(invocations.filter((item) => item.step_seq === latestStep).map((item) => item.delegate_id)).size;
  const modeLabel = run?.mode === 'provider' ? 'Provider' : 'Mock';
  const stopping = pending === 'pause';
  const pausing = pending === 'run_to_pause';
  const runningStep = pending === 'advance_one_step';

  return (
    <section className="pbp" aria-label="Play-by-play control">
      <header className="pbp__header">
        <h2>Play-by-Play Control</h2>
        <div className="pbp__header-actions">
          {onOpenRunDetails ? (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenRunDetails}>Run details</button>
          ) : null}
          <span className="pbp__mode mono">{modeLabel} · Play-by-Play</span>
        </div>
      </header>

      <div className="pbp__grid">
        <div className="pbp__block">
          <span className="pbp__label">Current Step</span>
          <span className="pbp__value">{currentStepLabel}</span>
          <StatusIndicator tone={statusTone(run?.status ?? 'idle')} label={currentStepStatus} />
        </div>
        <div className="pbp__block">
          <span className="pbp__label">Next Step</span>
          <span className="pbp__value">{nextLabel}</span>
          <StatusIndicator tone={terminal ? 'neutral' : 'active'} label={terminal ? 'No further step' : run?.status === 'failed' ? 'Unavailable' : 'Queued'} />
        </div>
        <div className="pbp__block">
          <span className="pbp__label">Execution Mode</span>
          <span className="pbp__value">{modeLabel}</span>
          <span className="pbp__detail">{run?.seed ? `seed ${run.seed}` : 'no run selected'}</span>
        </div>
        <div className="pbp__block">
          <span className="pbp__label">Current Speaker</span>
          <span className="pbp__value">{speaker}</span>
          <span className="pbp__detail">{state?.currentSpeaker ? (run?.phase === 'speech' ? 'Speaking' : 'Recognized') : '—'}</span>
        </div>
        <div className="pbp__block pbp__block--wide">
          <span className="pbp__label">Active Delegates</span>
          <span className="pbp__value">
            {activeCount} of {delegates.length} active
          </span>
          <span className="pbp__detail">{latestStep === 0 ? 'no opportunity committed yet' : `opportunity at step ${latestStep}`}</span>
        </div>
      </div>

      <div className="pbp__controls" aria-label="Execution controls">
        <Tip label="Finish the current step, then stop before the next pause boundary (Shift+Enter)">
          <button
            type="button"
            className="btn pbp__btn"
            disabled={!canRun}
            aria-pressed={pausing}
            onClick={() => onCommand('run_to_pause')}
          >
            <PauseCircle size={15} />
            {pausing ? 'Pause queued…' : 'Pause after step'}
          </button>
        </Tip>
        <Tip label="Execute exactly one next step, then stay paused (Space)">
          <button
            type="button"
            className="btn pbp__btn pbp__btn--primary"
            disabled={!canRun}
            onClick={() => onCommand('advance_one_step')}
          >
            <Play size={15} />
            {runningStep ? 'Running…' : 'Run next step'}
          </button>
        </Tip>
        <Tip label="Request an immediate stop; the engine applies it at the next safe boundary (P)">
          <button
            type="button"
            className="btn pbp__btn"
            disabled={run?.status !== 'running' || busy}
            onClick={() => onCommand('pause')}
          >
            <Square size={14} />
            {stopping ? 'Stopping…' : 'Stop now'}
          </button>
        </Tip>
        <Tip label="Auto-run requires runtime support and is unavailable for this run">
          <button type="button" className="btn pbp__btn" disabled title="Auto-run requires runtime support">
            <Zap size={15} />
            Auto-run
          </button>
        </Tip>
      </div>
      {run?.status === 'running' && !busy ? (
        <p className="pbp__note">The run is executing a step. Controls resume when it settles.</p>
      ) : null}
    </section>
  );
}
