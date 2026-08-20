import { History, X } from 'lucide-react';
import { sessionCloseReasonLabel, type SessionHistoryEntry } from '../../view-models/sessionHistory.js';
import { DefinitionList, EmptyState, SectionHeader, SkeletonRows, StatusIndicator } from '../primitives.js';
import '../../styles/workspace.css';

/** Right-inspector surface for previous committee sessions (ui-revamp
 * §12.2-§12.3): compact rows with kind, topic/purpose, opened/closed steps,
 * close reason, duration, and motion-or-Chair origin. Follows the shared
 * inspector header/scroll pattern (see ActivityTraceInspector). */

export type SessionHistoryPanelProps = {
  sessions: SessionHistoryEntry[];
  onClose: () => void;
  isLoading?: boolean;
};

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${seconds.toString().padStart(2, '0')}s`;
}

function stepRange(entry: SessionHistoryEntry): string {
  if (entry.closedStepSeq === null) return `Step ${entry.openedStepSeq} → open`;
  if (entry.closedStepSeq === entry.openedStepSeq) return `Step ${entry.openedStepSeq}`;
  return `Steps ${entry.openedStepSeq}–${entry.closedStepSeq}`;
}

/** One compact session row. */
function SessionRow({ entry }: { entry: SessionHistoryEntry }) {
  const open = entry.status === 'open';
  const items: Array<{ term: string; detail: string; mono?: boolean }> = [
    { term: 'Steps', detail: stepRange(entry) },
    { term: 'Close', detail: sessionCloseReasonLabel(entry.closeReason) },
    { term: 'Duration', detail: entry.durationSeconds === null ? '—' : formatDuration(entry.durationSeconds) },
    { term: 'Origin', detail: entry.originMotionId ?? 'Chair command', mono: entry.originMotionId !== null },
  ];
  return (
    <li className="session-history__row" data-status={entry.status}>
      <div className="session-history__row-head">
        <span className="session-history__kind">{entry.kindLabel}</span>
        <StatusIndicator tone={open ? 'success' : 'neutral'} label={open ? 'Open' : 'Closed'} />
      </div>
      {entry.topic !== null ? <p className="session-history__topic">{entry.topic}</p> : null}
      <DefinitionList variant="compact" items={items} />
    </li>
  );
}

/** Session history inspector: opens via the workspace header Sessions entry. */
export function SessionHistoryPanel({ sessions, onClose, isLoading }: SessionHistoryPanelProps) {
  const openCount = sessions.reduce((total, entry) => total + (entry.status === 'open' ? 1 : 0), 0);
  return (
    <section className="inspector" aria-label="Session history inspector">
      <header className="inspector__header">
        <span className="inspector__eyebrow">SESSION HISTORY</span>
        <span className="inspector__header-actions">
          <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}>
            <X size={16} />
          </button>
        </span>
      </header>
      <div className="inspector__body">
        {isLoading ? (
          <SkeletonRows rows={5} />
        ) : sessions.length === 0 ? (
          <EmptyState
            icon={<History size={22} />}
            title="No sessions yet"
            text="Session lifecycle events will appear here once the committee opens its first caucus."
          />
        ) : (
          <>
            <SectionHeader
              title="Committee sessions"
              detail={openCount === 0 ? `${sessions.length} total` : `${sessions.length} total · ${openCount} open`}
            />
            <ul className="session-history" aria-label="Sessions">
              {sessions.map((entry) => (
                <SessionRow key={entry.sessionId} entry={entry} />
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
