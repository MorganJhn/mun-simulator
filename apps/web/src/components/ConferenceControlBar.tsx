import { SlidersHorizontal } from 'lucide-react';
import type { ControlAction, Run, RunControlView } from '../types.js';
import { RunControlPanel } from './RunControlPanel.js';

export type ConferenceControlBarProps = {
  run?: Run | undefined;
  control?: RunControlView | undefined;
  pending?: string | undefined;
  /** §19.6.6: true while viewing a historical step — all controls disabled. */
  historical?: boolean | undefined;
  /** Precomputed workspace status label (single source of truth, same as the header). */
  status: string | undefined;
  /** Open required participation items (participation windows query). */
  blockingCount: number;
  onCommand: (type: Exclude<ControlAction, 'continue_deferred'> | 'export') => void;
  onOpenControls: () => void;
};

/**
 * Mobile conference control bar: the run-motion buttons live in a compact
 * sticky header row instead of behind the sidebar/sheet. Chrome only — the
 * buttons are the shared RunControlPanel (same enablement matrix, same
 * onCommand), the status is the shared workspace label, and everything else
 * stays one tap away behind the controls sheet. Mounted mobile-only by the
 * caller (useIsMobile, same query as MobileShell).
 */
export function ConferenceControlBar({ run, control, pending, historical, status, blockingCount, onCommand, onOpenControls }: ConferenceControlBarProps) {
  return (
    <div className="confbar" role="toolbar" aria-label="Conference controls">
      <span className="confbar__status" role="status">
        <span className="confbar__status-text">{status ?? '—'}</span>
        {blockingCount > 0 ? <span className="confbar__badge" aria-label={`${blockingCount} open required responses`}>{blockingCount}</span> : null}
      </span>
      <RunControlPanel run={run} control={control} pending={pending} historical={historical} onCommand={onCommand} />
      <button type="button" className="btn btn--ghost confbar__more" onClick={onOpenControls} aria-label="Open workspace controls">
        <SlidersHorizontal size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
