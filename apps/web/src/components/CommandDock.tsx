import { ChevronLeft, ChevronRight, FileSearch, Pause, Play, Radio, RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import { Tip } from './primitives.js';
import type { Run } from '../types.js';

export type CommandDockProps = {
  run?: Run | undefined;
  live: boolean;
  displayedStep: number;
  latestStep: number;
  pending?: string | undefined;
  onBack: () => void;
  onForward: () => void;
  onLive: () => void;
  onCommand: (type: string) => void;
  onInspectError: () => void;
};

/** 48 px command dock (directive §5.4): left record nav, center position, right execution per state. */
export function CommandDock({
  run,
  live,
  displayedStep,
  latestStep,
  pending,
  onBack,
  onForward,
  onLive,
  onCommand,
  onInspectError,
}: CommandDockProps) {
  const status = run?.status;
  const historical = !live;
  const busy = Boolean(pending);

  const navZone = (() => {
    if (historical) {
      return (
        <div className="cmd-zone cmd-zone--left">
          <Tip label="Back one committed step"><button type="button" className="btn btn--ghost" aria-label="Back one committed step" onClick={onBack}><ChevronLeft size={16} /></button></Tip>
          <Tip label="Forward one committed step"><button type="button" className="btn btn--ghost" aria-label="Forward one committed step" onClick={onForward}><ChevronRight size={16} /></button></Tip>
          <button type="button" className={`btn${busy ? ' btn--pending' : ''}`} aria-label="Return live" onClick={onLive}><Radio size={16} />Return live</button>
        </div>
      );
    }
    if (latestStep > 1) {
      return (
        <div className="cmd-zone cmd-zone--left">
          <Tip label="Back one committed step"><button type="button" className="btn btn--ghost" aria-label="Back one committed step" onClick={onBack}><ChevronLeft size={16} /></button></Tip>
          <Tip label="Forward one committed step"><button type="button" className="btn btn--ghost" aria-label="Forward one committed step" onClick={onForward}><ChevronRight size={16} /></button></Tip>
        </div>
      );
    }
    return <div className="cmd-zone cmd-zone--left" />;
  })();

  let center: ReactNode;
  if (pending === 'pause') {
    center = <span className="cmd-pending">Pausing - finishing the active atomic resolution unit before stopping.</span>;
  } else if (pending) {
    center = <span className="cmd-pending">Command in progress…</span>;
  } else if (historical) {
    center = <span className="observer-pos is-historical">Historical · Step {displayedStep} of {latestStep}</span>;
  } else {
    center = <span className="observer-pos">Step {displayedStep} of {latestStep} · Live</span>;
  }

  // Right zone per state (directive §5.4): never two primary buttons.
  let execZone: ReactNode;
  if (historical) {
    // Plain text, not disabled buttons.
    execZone = (
      <div className="cmd-zone cmd-zone--right">
        <span className="historical-note">Execution unavailable while viewing history</span>
      </div>
    );
  } else if (status === 'completed') {
    // Page header owns summary/export actions; keep the dock quiet.
    execZone = <div className="cmd-zone cmd-zone--right" />;
  } else if (status === 'failed') {
    execZone = (
      <div className="cmd-zone cmd-zone--right">
        <button type="button" className="btn" onClick={onInspectError}><FileSearch size={16} />Open diagnostics</button>
        <button type="button" className={`btn btn--primary btn--fixed${busy ? ' btn--pending' : ''}`} onClick={() => onCommand('resume')} disabled={busy}><RotateCcw size={16} />Resume</button>
      </div>
    );
  } else if (status === 'paused' || status === 'running' || status === 'pausing') {
    const isRunning = status === 'running' || status === 'pausing';
    execZone = isRunning ? (
      <div className="cmd-zone cmd-zone--right">
        <button type="button" className={`btn btn--primary${busy ? ' btn--pending' : ''}`} onClick={() => onCommand('pause')} disabled={busy}><Pause size={16} />Pause</button>
      </div>
    ) : (
      <div className="cmd-zone cmd-zone--right">
        <button type="button" className={`btn btn--primary btn--fixed${busy ? ' btn--pending' : ''}`} onClick={() => onCommand('advance_one_step')} disabled={busy}><Play size={16} />Advance event</button>
        <button type="button" className={`btn btn--fixed${busy ? ' btn--pending' : ''}`} onClick={() => onCommand('run_to_pause')} disabled={busy}>Run to pause</button>
      </div>
    );
  } else {
    execZone = (
      <div className="cmd-zone cmd-zone--right">
        <span className="historical-note">Commit a step to enable controls</span>
      </div>
    );
  }

  return (
    <footer className="command-bar" aria-label="Run controls">
      {navZone}
      <div className="cmd-zone cmd-zone--center">{center}</div>
      {execZone}
    </footer>
  );
}
