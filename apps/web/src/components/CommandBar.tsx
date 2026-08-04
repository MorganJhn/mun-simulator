import { ChevronLeft, ChevronRight, Command, Download, Pause, Play, Radio, RotateCcw } from 'lucide-react';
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
  onPalette: () => void;
  onExport: () => void;
  onInspectError: () => void;
  onInspect?: () => void;
};

export function CommandBar({ run, live, displayedStep, latestStep, pending, onBack, onForward, onLive, onCommand, onPalette, onExport, onInspectError, onInspect }: CommandBarProps) {
  const status = run?.status;
  const historical = !live;
  const busy = Boolean(pending);
  const fillPct = latestStep === 0 ? 0 : (displayedStep / latestStep) * 100;

  /** Historical mode disables execution controls; the zone-level Tip explains why. */
  const wrapTip = (label: string, node: ReactNode): ReactNode => (historical ? node : <Tip label={label}>{node}</Tip>);

  const paletteButton = (
    <Tip label="Command palette (Ctrl+K)" align="right">
      <button type="button" className="btn btn--icon" aria-label="Open command palette" onClick={onPalette}>
        <Command size={16} />
      </button>
    </Tip>
  );

  let commands: ReactNode;
  if (status === 'completed') {
    commands = (
      <span className="cmd-zone">
        <Tip label="Export run artifacts" align="right">
          <button type="button" className="btn" onClick={onExport}><Download size={16} /><span className="btn__label">Export</span></button>
        </Tip>
        {onInspect ? (
          <Tip label="Open the run summary" align="right">
            <button type="button" className="btn" onClick={onInspect}><span className="btn__label">Inspect</span></button>
          </Tip>
        ) : null}
        {paletteButton}
      </span>
    );
  } else if (status === 'failed') {
    const resume = wrapTip('Prepare the run for further commands', (
      <button type="button" className="btn btn--primary" onClick={() => onCommand('resume')} disabled={busy || historical}>
        <RotateCcw size={16} /><span className="btn__label">Resume</span>
      </button>
    ));
    const inspectError = (
      <Tip label="Open the failure details" align="right">
        <button type="button" className="btn" onClick={onInspectError}><span className="btn__label">Inspect error</span></button>
      </Tip>
    );
    commands = (
      <span className="cmd-zone">
        {historical ? <Tip label="Return to the live edge to run the simulation."><span className="cmd-zone">{resume}</span></Tip> : resume}
        {inspectError}
        {paletteButton}
      </span>
    );
  } else if (status === 'paused' || status === 'running') {
    const advanceDisabled = historical || busy || status !== 'paused';
    const runToPauseDisabled = historical || busy || status !== 'paused';
    const showPause = status === 'running' || busy;
    const pauseDisabled = !run || busy;
    const advance = wrapTip('Resolve one committed step (Space)', (
      <button type="button" className={`btn btn--fixed${status === 'paused' ? ' btn--primary' : ''}`} onClick={() => onCommand('advance_one_step')} disabled={advanceDisabled}>
        <ChevronRight size={16} /><span className="btn__label btn__label--advance">{pending === 'advance_one_step' ? 'Advancing…' : 'Advance Event'}</span>
      </button>
    ));
    const runToPause = wrapTip('Continue until the next pause (Shift+Enter)', (
      <button type="button" className="btn btn--fixed" onClick={() => onCommand('run_to_pause')} disabled={runToPauseDisabled}>
        <Play size={15} /><span className="btn__label">{pending === 'run_to_pause' ? 'Running…' : 'Run to Pause'}</span>
      </button>
    ));
    const pause = wrapTip('Request cooperative pause (P)', (
      <button type="button" className="btn" onClick={() => onCommand('pause')} disabled={pauseDisabled}>
        <Pause size={15} /><span className="btn__label">{pending === 'pause' ? 'Pause requested' : 'Pause'}</span>
      </button>
    ));
    const execZone = (
      <span className="cmd-zone">
        {advance}
        {runToPause}
        {showPause ? pause : null}
      </span>
    );
    commands = (
      <span className="cmd-zone">
        {historical ? <Tip label="Return to the live edge to run the simulation.">{execZone}</Tip> : execZone}
        {paletteButton}
      </span>
    );
  } else {
    commands = <span className="cmd-zone">{paletteButton}</span>;
  }

  return (
    <footer className="command-bar" aria-label="Run controls">
      <div className="cmd-zone cmd-zone--left">
        <Tip label="Previous committed step (Left arrow)">
          <button type="button" className="btn" onClick={onBack} disabled={displayedStep <= 1 || busy}>
            <ChevronLeft size={16} /><span className="btn__label">Back</span>
          </button>
        </Tip>
        <Tip label="Next committed step (Right arrow)">
          <button type="button" className="btn" onClick={onForward} disabled={live || displayedStep >= latestStep || busy}>
            <span className="btn__label">Forward</span><ChevronRight size={16} />
          </button>
        </Tip>
        {!live ? (
          <Tip label="Return to the live edge">
            <button type="button" className="btn" onClick={onLive} disabled={busy}>
              <Radio size={16} /><span className="btn__label">Return Live</span>
            </button>
          </Tip>
        ) : null}
      </div>
      <div className="cmd-zone cmd-zone--center">
        <div className="observer-pos">
          <span className="mono">Step {displayedStep} of {latestStep}</span>
          <span aria-hidden="true">·</span>
          <span>{live ? 'Live' : 'Historical'}</span>
          <span className="pos-track"><span className="pos-track__fill" style={{ width: `${fillPct}%` }} /></span>
        </div>
      </div>
      <div className="cmd-zone cmd-zone--right">
        {commands}
      </div>
    </footer>
  );
}
