import { useEffect, useMemo, useRef, useState } from 'react';
import { CirclePause, Download, FastForward, Info, RotateCcw, Square, StepForward } from 'lucide-react';
import type { ControlAction, Delegate, ProceduralState, Run, RunControlView } from '../types.js';
import { useNow } from '../lib/useNow.js';
import { deriveRunSnapshot, selectControlEnablement } from '../committeeWorkspace.selectors.js';
import { blockingLabel } from '../view-models/workspace.js';
import { StatusIndicator, Tip } from './primitives.js';
import '../styles/workspace.css';

/** Human label for a delegate id (local convention, DiagnosticsPanel parity). */
function delegateLabel(id: string, delegates: Delegate[]): string {
  return delegates.find((delegate) => delegate.id === id)?.country ?? id;
}

export type PlayByPlayControlPanelProps = {
  run?: Run | undefined;
  control?: RunControlView | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  /** §remediation S2: committed step numbers (from stream step boundaries),
   * for the terminal rewind picker — never a full step-record fetch. */
  stepNumbers: number[];
  /** §remediation S2: live activities of the in-flight step, from stream
   * moments — the panel needs no invocation records. */
  liveActivities: Array<{ id: string; reason: string; startedAt: string }>;
  pending?: string | undefined;
  // §Phase E: continue_deferred is an INTERNAL transition (server-side
  // submission path only) — never part of the web control surface.
  onCommand: (type: Exclude<ControlAction, 'continue_deferred'> | 'export') => void;
  onOpenRunDetails?: (() => void) | undefined;
  onRewind?: ((step: number) => void) | undefined;
  /** §19.6.6: true while viewing a historical step — all controls disabled. */
  historical?: boolean | undefined;
  /** §18.6: open required participation items (from the participation
   * windows query) shown in the blocking banner. */
  blockingItemsCount?: number | undefined;
  conferenceOffset?: number | undefined;
};

/** Elapsed time of the step currently executing, from the earliest live
 * activity moment of the in-flight step (real backend data; no fabricated
 * timers). The tick comes from the ONE shared module-level clock
 * (§audit PERF-16). */
function StepElapsed({ startedAt }: { startedAt: string | undefined }) {
  const now = useNow();
  if (startedAt === undefined) return null;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const label = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return <span className="pbp__elapsed mono" aria-label={`${label} elapsed`}>{label}</span>;
}

/**
 * Left play-by-play console (addendum §3): a current-to-next orchestration
 * sequence, execution context, and the execution controls. §3.1 mapping:
 * Run next step -> play_next; Pause after current step -> pause_after_step;
 * Stop now -> stop_now; Auto-run -> start_auto (continuous). Lifecycle
 * derives from the persistent control view (§3.4-§3.5), and the enablement
 * matrix follows §3.6. Boundary execution (start_auto + boundary) is a
 * distinct action, never labeled "Pause after current step".
 */
export function PlayByPlayControlPanel({ run, control, state, delegates, stepNumbers, liveActivities, pending, historical, onCommand, onOpenRunDetails, onRewind, blockingItemsCount, conferenceOffset }: PlayByPlayControlPanelProps) {
  // §19.4/§19.6.6: while the inspector is on a historical step, every control
  // is disabled — history is read-only and never mutates the run.
  const blocked = historical;
  const toDisplay = (n: number) => (conferenceOffset && conferenceOffset > 0 ? Math.max(1, n - conferenceOffset) : n);
  const snapshot = deriveRunSnapshot(run, control, state, delegates, pending, liveActivities.length);
  const lifecycle = snapshot.lifecycleState;
  // Conference phase restarts numbering at 1; derive display labels from conferenceOffset.
  const displaySnapshot = (() => {
    if (!conferenceOffset || conferenceOffset === 0) return snapshot;
    const displayCurrent = snapshot.currentStep !== null ? toDisplay(snapshot.currentStep) : snapshot.currentStep;
    const displayNext = snapshot.nextStep !== null ? toDisplay(snapshot.nextStep) : snapshot.nextStep;
    const currentLabel = snapshot.currentStepLabel.replace(/Step \d+/, displayCurrent !== null ? `Step ${displayCurrent}` : 'Step —');
    return { ...snapshot, currentStep: displayCurrent, nextStep: displayNext, currentStepLabel: currentLabel };
  })();
  const enablement = selectControlEnablement(lifecycle, snapshot.nextStep !== null);
  const modeLabel = run ? (run.mode === 'provider' ? 'Provider' : 'Mock') : '—';
  const modeDetail = run ? (run.seed ? `· ${run.seed}` : '') : '';
  const speaker = snapshot.currentSpeakerId ?? 'None';

  const stepStartedAt = useMemo(() => {
    const candidates = liveActivities.map((item) => Date.parse(item.startedAt)).filter(Number.isFinite);
    return candidates.length > 0 ? new Date(Math.min(...candidates)).toISOString() : undefined;
  }, [liveActivities]);
  const blocking = blockingLabel(control?.blockingReason ?? undefined);
  const currentStatus = (() => {
    if (blocking !== undefined && (lifecycle === 'running' || lifecycle === 'starting')) {
      // §18.6: a run blocked on required human input is NOT executing.
      return blocking;
    }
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
      case 'starting':
        return 'Starting';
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
            <Tip label="Run details">
              <button type="button" className="btn btn--ghost btn--sm pbp__header-icon" aria-label="Run details" onClick={onOpenRunDetails}>
                <Info size={15} />
              </button>
            </Tip>
          ) : null}
        </div>
      </header>

      <div className="pbp__sequence">
        <div className="pbp__block pbp__block--current">
          <span className="pbp__label">CURRENT</span>
          <span className="pbp__value">{displaySnapshot.currentStepLabel}</span>
          <span className="pbp__status">
            <StatusIndicator tone={statusToneFor(lifecycle)} label={currentStatus} />
            {lifecycle === 'running' && run ? <StepElapsed startedAt={stepStartedAt} /> : null}
          </span>
        </div>
        <span className="pbp__connector" aria-hidden="true">↓</span>
        <div className="pbp__block pbp__block--next">
          <span className="pbp__label">NEXT</span>
          <span className="pbp__value">{displaySnapshot.nextStep === null ? displaySnapshot.nextStepLabel ?? 'No further step' : `Step ${displaySnapshot.nextStep} · ${displaySnapshot.nextStepLabel ?? '—'}`}</span>
          <span className="pbp__status">
            <StatusIndicator tone={displaySnapshot.nextStep === null ? 'neutral' : lifecycle === 'failed' ? 'danger' : 'active'} label={nextStatus} />
          </span>
        </div>
      </div>

      <div className="pbp__context">
        <span className="pbp__context-item"><span className="pbp__context-label">MODE</span><b>{modeLabel}</b>{modeDetail ? <span className="pbp__context-detail mono">{modeDetail}</span> : null}</span>
        <span className="pbp__context-item"><span className="pbp__context-label">Current speaker</span><b>{speaker}</b></span>
        <span className="pbp__context-item"><span className="pbp__context-label">Active delegates</span><b>{snapshot.activeDelegateCount} of {snapshot.totalDelegateCount}</b></span>
      </div>

      {control?.blockingReason ? (
        <div className="pbp__blocking" role="status" data-reason={control.blockingReason}>
          <span className="pbp__blocking-title">{blocking ?? 'Blocked'}</span>
          <span className="pbp__blocking-detail">
            The worker is not executing — the run waits on required human input
            {blockingItemsCount !== undefined && blockingItemsCount > 0 ? ` (${blockingItemsCount} open required response${blockingItemsCount === 1 ? '' : 's'})` : ''}
            {control.blockingState?.kind === 'awaiting_delegate_input' && control.blockingState.delegateIds.length > 0
              ? `: ${control.blockingState.delegateIds.map((id) => delegateLabel(id, delegates)).join(', ')} (${control.blockingState.actionKind.replaceAll('_', ' ')})`
              : '.'}
          </span>
        </div>
      ) : null}

      <div className="pbp__controls" aria-label="Execution controls">
        <Tip label="Pause after the current step settles; stop before the next step (Shift+Enter)">
          <button
            type="button"
            className={`btn pbp__btn${snapshot.pauseQueued ? ' is-queued' : ''}`}
            disabled={blocked || !enablement.pauseAfterStep && !snapshot.pauseQueued}
            aria-pressed={snapshot.pauseQueued}
            onClick={() => onCommand('pause_after_step')}
          >
            <CirclePause size={18} aria-hidden="true" />
            <span className="sr-only">{snapshot.pauseQueued ? 'Pause queued' : 'Pause after current step'}</span>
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

      {lifecycle === 'completed' || lifecycle === 'failed' ? (
        <div className="pbp__terminal">
          <p className="pbp__terminal-summary">
            Run {lifecycle === 'completed' ? 'completed' : 'failed'} · {displaySnapshot.currentStep ?? 0} steps · {runElapsed(run)}
          </p>
          <div className="pbp__terminal-actions">
            {onRewind ? <TerminalRewind stepNumbers={stepNumbers} onRewind={onRewind} conferenceOffset={conferenceOffset} /> : null}
            <Tip label="Export the run record (events, snapshots, messages, tool calls)">
              <button type="button" className="btn btn--ghost btn--sm pbp__terminal-icon" aria-label="Export run record" onClick={() => onCommand('export')}>
                <Download size={14} />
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
function TerminalRewind({ stepNumbers, onRewind, conferenceOffset }: { stepNumbers: number[]; onRewind: (step: number) => void; conferenceOffset?: number | undefined }) {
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
  const ordered = [...stepNumbers].sort((a, b) => a - b);
  const toDisplay = (n: number) => (conferenceOffset && conferenceOffset > 0 ? Math.max(1, n - conferenceOffset) : n);
  return (
    <div className="pbp__rewind" ref={anchorRef}>
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <RotateCcw size={14} />
        <span className="sr-only">Rewind to step</span>
      </button>
      {open ? (
        <div className="pbp__rewind-panel" role="listbox" aria-label="Rewind to step">
          {ordered.map((step) => (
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
              Step {toDisplay(step)}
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
