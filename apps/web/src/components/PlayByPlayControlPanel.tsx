import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, PauseCircle, Play, RotateCcw, Square, Zap } from 'lucide-react';
import type { Delegate, Invocation, ProceduralState, ResolutionStep, Run } from '../types.js';
import { formatClock } from '../lib.js';
import { deriveRunSnapshot, selectControlEnablement } from '../committeeWorkspace.selectors.js';
import { invocationStep } from '../committeeWorkspace.model.js';
import { StatusIndicator, Tip } from './primitives.js';
import '../styles/workspace.css';

export type PlayByPlayControlPanelProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  steps: ResolutionStep[];
  invocations: Invocation[];
  pending?: string | undefined;
  onCommand: (type: 'advance_one_step' | 'run_to_pause' | 'pause' | 'export') => void;
  onOpenRunDetails?: (() => void) | undefined;
  onRewind?: ((step: number) => void) | undefined;
};

/** Elapsed time of the step currently executing, from the first recorded
 * invocation in that step (real backend data; no fabricated timers). */
function StepElapsed({ run, invocations }: { run: Run; invocations: Invocation[] }) {
  const [now, setNow] = useState(() => Date.now());
  const start = useMemo(() => {
    const step = (run.stepSeq ?? 0) + 1;
    const candidates = invocations
      .filter((item) => invocationStep(item) === step && item.status === 'running')
      .map((item) => Date.parse(item.created_at))
      .filter(Number.isFinite);
    return candidates.length > 0 ? Math.min(...candidates) : undefined;
  }, [run.stepSeq, invocations]);
  useEffect(() => {
    if (start === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  if (start === undefined) return null;
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const label = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return <span className="pbp__elapsed mono" aria-label={`${label} elapsed`}>{label}</span>;
}

/**
 * Left play-by-play console (corrective spec §22-25): a current-to-next
 * orchestration sequence, execution context, and the four execution
 * controls with the §25 enablement matrix. Auto-run stays disabled: the
 * engine has no continuous-execution command (contract A2/B5). Stop maps
 * to the engine's pause command, which lets the current step settle
 * (contract A3/A18); the product contract therefore allows immediate stop
 * without a confirmation popover (spec §24.3 exception).
 */
export function PlayByPlayControlPanel({ run, state, delegates, steps, invocations, pending, onCommand, onOpenRunDetails, onRewind }: PlayByPlayControlPanelProps) {
  const snapshot = deriveRunSnapshot(run, state, delegates, steps, invocations, pending);
  const lifecycle = snapshot.lifecycleState;
  const enablement = selectControlEnablement(lifecycle, snapshot.nextStep !== null);
  const modeLabel = run ? (run.mode === 'provider' ? 'Provider' : 'Mock') : '—';
  const modeDetail = run ? (run.seed ? `· ${run.seed}` : '') : '';
  const speaker = snapshot.currentSpeakerId ?? 'None';

  const currentStatus = (() => {
    switch (lifecycle) {
      case 'completed':
        return 'Finished';
      case 'failed':
        return 'Failed';
      case 'pause_queued':
        return 'Pause queued — current step continues';
      case 'stopping':
        return 'Stopping…';
      case 'running':
        return 'Running';
      case 'paused':
        return 'Paused';
      case 'idle':
        return 'Awaiting first step';
      default:
        return '—';
    }
  })();
  const nextStatus = snapshot.nextStepLabel === null || snapshot.nextStep === null ? 'No further step' : 'Queued';

  return (
    <section className="pbp" aria-label="Play-by-play control">
      <header className="pbp__header">
        <h2>Play-by-Play Control</h2>
        <div className="pbp__header-actions">
          {onOpenRunDetails ? (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenRunDetails}>Run details</button>
          ) : null}
        </div>
      </header>

      <div className="pbp__sequence">
        <div className="pbp__block pbp__block--current">
          <span className="pbp__label">CURRENT</span>
          <span className="pbp__value">{snapshot.currentStepLabel}</span>
          <span className="pbp__status">
            <StatusIndicator tone={statusToneFor(lifecycle)} label={currentStatus} />
            {lifecycle === 'running' && run ? <StepElapsed run={run} invocations={invocations} /> : null}
          </span>
        </div>
        <span className="pbp__connector" aria-hidden="true">↓</span>
        <div className="pbp__block pbp__block--next">
          <span className="pbp__label">NEXT</span>
          <span className="pbp__value">{snapshot.nextStep === null ? snapshot.nextStepLabel ?? 'No further step' : `Step ${snapshot.nextStep} · ${snapshot.nextStepLabel ?? '—'}`}</span>
          <span className="pbp__status">
            <StatusIndicator tone={snapshot.nextStep === null ? 'neutral' : lifecycle === 'failed' ? 'danger' : 'active'} label={nextStatus} />
          </span>
        </div>
      </div>

      <div className="pbp__context">
        <span className="pbp__context-item"><span className="pbp__context-label">MODE</span><b>{modeLabel}</b>{modeDetail ? <span className="pbp__context-detail mono">{modeDetail}</span> : null}</span>
        <span className="pbp__context-item"><span className="pbp__context-label">Current speaker</span><b>{speaker}</b></span>
        <span className="pbp__context-item"><span className="pbp__context-label">Active delegates</span><b>{snapshot.activeDelegateCount} of {snapshot.totalDelegateCount}</b></span>
      </div>

      <div className="pbp__controls" aria-label="Execution controls">
        <Tip label="Finish the current step, then stop before the next pause boundary (Shift+Enter)">
          <button
            type="button"
            className={`btn pbp__btn${snapshot.pauseQueued ? ' is-queued' : ''}`}
            disabled={!enablement.pauseAfterStep && !snapshot.pauseQueued}
            aria-pressed={snapshot.pauseQueued}
            onClick={() => onCommand('run_to_pause')}
          >
            <PauseCircle size={15} />
            {snapshot.pauseQueued ? 'Pause queued' : 'Pause after current step'}
          </button>
        </Tip>
        <Tip label="Execute exactly one next step, then stay paused (Space)">
          <button
            type="button"
            className="btn pbp__btn pbp__btn--primary"
            disabled={!enablement.runNextStep}
            onClick={() => onCommand('advance_one_step')}
          >
            <Play size={15} />
            Run next step
          </button>
        </Tip>
        <Tip label="Request a stop; the engine pauses at the next safe boundary (P)">
          <button
            type="button"
            className="btn pbp__btn pbp__btn--stop"
            disabled={!enablement.stopNow}
            onClick={() => onCommand('pause')}
          >
            <Square size={14} />
            {lifecycle === 'stopping' ? 'Stopping…' : 'Stop now'}
          </button>
        </Tip>
        <Tip label="Auto-run requires runtime support and is unavailable for this run">
          <button type="button" className="btn pbp__btn" disabled title="Auto-run requires runtime support">
            <Zap size={15} />
            Auto-run
          </button>
        </Tip>
      </div>

      {lifecycle === 'completed' || lifecycle === 'failed' ? (
        <div className="pbp__terminal">
          <p className="pbp__terminal-summary">
            Run {lifecycle === 'completed' ? 'completed' : 'failed'} · {snapshot.currentStep ?? 0} steps · {runElapsed(run)}
          </p>
          <div className="pbp__terminal-actions">
            {onRewind ? <TerminalRewind steps={steps} onRewind={onRewind} /> : null}
            <Tip label="Export the run record (events, snapshots, messages, tool calls)">
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => onCommand('export')}>
                <Download size={13} />Export record
              </button>
            </Tip>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** Elapsed wall time of a run: created → last update (or now while live). */
function runElapsed(run: Run | undefined): string {
  if (!run) return '—';
  const start = Date.parse(run.createdAt);
  const end = Date.parse(run.updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—';
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** Compact step picker for rewinding the stream view (§16.2). */
function TerminalRewind({ steps, onRewind }: { steps: ResolutionStep[]; onRewind: (step: number) => void }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const stepNumbers = [...steps.map((step) => step.stepSeq)].sort((a, b) => a - b);
  return (
    <div className="pbp__rewind" ref={anchorRef}>
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <RotateCcw size={13} />Rewind to step
      </button>
      {open ? (
        <div className="pbp__rewind-panel" role="listbox" aria-label="Rewind to step">
          {stepNumbers.map((step) => (
            <button
              key={step}
              type="button"
              role="option"
              className="pbp__rewind-item"
              onClick={() => {
                onRewind(step);
                setOpen(false);
              }}
            >
              Step {step}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function statusToneFor(lifecycle: string): 'success' | 'danger' | 'active' | 'warning' | 'neutral' {
  switch (lifecycle) {
    case 'completed':
      return 'success';
    case 'failed':
      return 'danger';
    case 'pause_queued':
      return 'warning';
    case 'running':
    case 'stopping':
      return 'active';
    case 'paused':
    case 'idle':
      return 'neutral';
    default:
      return 'neutral';
  }
}
