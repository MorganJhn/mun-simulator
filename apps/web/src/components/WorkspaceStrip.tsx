import { OctagonAlert, PanelLeft, TriangleAlert, Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { phaseLabel } from '../present.js';
import type { WorkspaceDest } from '../types.js';

export type RailAlert = {
  kind: 'warning' | 'error' | 'info';
  label: string;
  onClick?: () => void;
};

export type WorkspaceStripProps = {
  dest: WorkspaceDest;
  onDest: (dest: WorkspaceDest) => void;
  phase?: string | undefined;
  clock?: string | undefined;
  step: number;
  latestStep: number;
  live: boolean;
  alerts: RailAlert[];
  activityPinned: boolean;
  onToggleActivity: () => void;
};

const DESTINATIONS: Array<{ id: WorkspaceDest; label: string }> = [
  { id: 'committee', label: 'Committee' },
  { id: 'delegates', label: 'Delegates' },
  { id: 'transcript', label: 'Transcript' },
  { id: 'diagnostics', label: 'Diagnostics' },
];

/** 44 px workspace strip (directive §5.2). */
export function WorkspaceStrip({ dest, onDest, phase, clock, step, latestStep, live, alerts, activityPinned, onToggleActivity }: WorkspaceStripProps) {
  return (
    <div className="workspace-strip">
      <nav className="ws-nav" aria-label="Workspace views">
        {DESTINATIONS.map((item) => (
          <button
            type="button"
            key={item.id}
            className={`ws-tab${dest === item.id ? ' is-active' : ''}`}
            aria-current={dest === item.id ? 'page' : undefined}
            onClick={() => onDest(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <div className="ws-strip-right">
        {!activityPinned ? (
          <button type="button" className="btn btn--ghost btn--sm" aria-label="Show activity" onClick={onToggleActivity}>
            <PanelLeft size={15} />Activity
          </button>
        ) : null}
        {phase !== undefined ? (
          <span className="ws-phase">
            {phaseLabel(phase)}
            {clock ? <span className="ws-phase__clock">· {clock}</span> : null}
          </span>
        ) : null}
        <span className={`ws-step${live ? '' : ' is-historical'}`}>
          {live ? `Step ${step} of ${latestStep} · Live` : `Historical - Step ${step} of ${latestStep}`}
        </span>
        {alerts.length > 0 ? (
          <span className="ws-alerts">
            {alerts.map((alert, index) => {
              const AlertIcon = alert.kind === 'error' ? OctagonAlert : alert.kind === 'info' ? Info : TriangleAlert;
              const node: ReactNode = (
                <>
                  <AlertIcon size={14} />{alert.label}
                </>
              );
              return alert.onClick ? (
                <button type="button" key={`${alert.kind}-${index}`} className={`rail-alert${alert.kind === 'error' ? ' rail-alert--error' : alert.kind === 'info' ? ' rail-alert--info' : ''}`} onClick={alert.onClick}>
                  {node}
                </button>
              ) : (
                <span key={`${alert.kind}-${index}`} className={`rail-alert${alert.kind === 'error' ? ' rail-alert--error' : alert.kind === 'info' ? ' rail-alert--info' : ''}`}>{node}</span>
              );
            })}
          </span>
        ) : null}
      </div>
    </div>
  );
}
