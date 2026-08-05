import { ChevronLeft, ChevronRight, Download, FileSearch, Pause, Play, Radio, RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import { Tip } from './primitives.js';
import type { Run } from '../types.js';

export type CommandBarProps = {
  run?: Run | undefined;
  live: boolean;
  displayedStep: number;
  latestStep: number;
  pending?: string | undefined;
  onBack: () => void;
  onForward: () => void;
  onLive: () => void;
  onCommand: (type: string) => void;
  onExport: () => void;
  onInspectError: () => void;
  onViewSummary: () => void;
};

/** 64 px command bar (directive §5.6). */
export function CommandBar({
  run,
  live,
  displayedStep,
  latestStep,
  pending,
  onBack,
  onForward,
  onLive,
  onCommand,
  onExport,
  onInspectError,
  onViewSummary,
}: CommandBarProps) {
  const status = run?.status;
  const historical = !live;
  const busy = Boolean(pending);

  /** Historical mode disables execution controls; the Tip explains why. */
  const execute = (type: string) => (busy ? undefined : () => onCommand(type));

  const navZone = (() => {
    if (historical) {
      return (
        <div className="cmd-zone cmd-zone--left">
          <button type="button" className="btn btn--ghost" aria-label="Back one committed step" onClick={onBack}><ChevronLeft size={16} /></button>
          <button type="button" className="btn btn--ghost" aria-label="Forward one committed step" onClick={onForward}><ChevronRight size={16} /></button>
          <button type="button" className={`btn${busy ? ' btn--pending' : ''}`} aria-label="Return live" onClick={onLive}><Radio size={16} />Return live</button>
        </div>
      );
    }
    if (latestStep > 1) {
      return (
        <div className="cmd-zone cmd-zone--left">
          <button type="button" className="btn btn--ghost" aria-label="Back one committed step" onClick={onBack}><ChevronLeft size={16} /></button>
          <button type="button" className="btn btn--ghost" aria-label="Forward one committed step" onClick={onForward}><ChevronRight size={16} /></button>
        </div>
      );
    }
    return <div className="cmd-zone cmd-zone--left"><span className="historical-note">Live edge</span></div>;
  })();

  let center: ReactNode;
  if (pending === 'pause') {
    center = <span className="cmd-pending">Pausing - finishing the active atomic resolution unit before stopping.</span>;
  } else if (pending) {
    center = <span className="cmd-pending">Command in progress…</span>;
  } else if (historical) {
    center = <span className="observer-pos is-historical">Historical - Step {displayedStep} of {latestStep}</span>;
  } else {
    center = <span className="observer-pos">Step {displayedStep} of {latestStep} · Live</span>;
  }

  let execZone: ReactNode;
  if (status === 'completed') {
    execZone = (
      <div className="cmd-zone cmd-zone--right">
        <span className="historical-note">Run complete</span>
        <button type="button" className="btn" onClick={onViewSummary}><FileSearch size={16} />View summary</button>
        <button type="button" className="btn" onClick={() => run && onExport()}><Download size={16} />Export</button>
      </div>
    );
  } else if (status === 'failed') {
    execZone = (
      <div className="cmd-zone cmd-zone--right">
        <button type="button" className="btn" onClick={onInspectError}><FileSearch size={16} />Inspect error</button>
        <button type="button" className={`btn${busy ? ' btn--pending' : ''}`} onClick={() => run && execute('resume')?.()}> <RotateCcw size={16} />Resume</button>
        <button type="button" className="btn" onClick={() => run && onExport()}><Download size={16} />Export</button>
      </div>
    );
  } else if (status === 'paused' || status === 'running' || status === 'pausing') {
    const isRunning = status === 'running' || status === 'pausing';
    const advance = execute('advance_one_step');
    const runToPause = execute('run_to_pause');
    execZone = (
      <div className="cmd-zone cmd-zone--right">
        {historical ? (
          <Tip label="Execution controls are unavailable while viewing committed history.">
            <span style={{ display: 'inline-flex', gap: 8 }}>
              <button type="button" className="btn btn--primary btn--fixed is-disabled" disabled><Play size={16} />Advance event</button>
              <button type="button" className="btn btn--fixed is-disabled" disabled>Run to pause</button>
              <button type="button" className="btn is-disabled" disabled><Pause size={16} />Pause</button>
            </span>
          </Tip>
        ) : (
          <>
            <button type="button" className={`btn btn--primary btn--fixed${busy ? ' btn--pending' : ''}`} onClick={advance} disabled={busy || isRunning}><Play size={16} />Advance event</button>
            <button type="button" className={`btn btn--fixed${busy ? ' btn--pending' : ''}`} onClick={runToPause} disabled={busy || isRunning}>Run to pause</button>
            {isRunning ? (
              <button type="button" className={`btn${busy ? ' btn--pending' : ''}`} onClick={execute('pause')} disabled={busy}><Pause size={16} />Pause</button>
            ) : (
              <Tip label="Request a cooperative pause; the engine finishes the active unit first.">
                <button type="button" className={`btn${busy ? ' btn--pending' : ''}`} onClick={execute('pause')} disabled={busy}><Pause size={16} />Pause</button>
              </Tip>
            )}
          </>
        )}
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
