/**
 * §Phase-7 SessionStatusHeader — the active session's procedural facts above
 * the stream: kind, stage, remaining time, and its origin. Renders nothing
 * when no session is active.
 */
import { Clock, Flag } from 'lucide-react';
import type { ActiveSession } from '../types.js';

export type SessionStatusHeaderProps = {
  session: ActiveSession | null | undefined;
  sessionCount: number;
};

const KIND_LABELS: Record<string, string> = {
  moderated_caucus: 'Moderated caucus',
  unmoderated_caucus: 'Unmoderated caucus',
  consultation_of_whole: 'Consultation of the whole',
  draft_resolution_presentation: 'Draft resolution presentation',
};

function formatSeconds(total: number | undefined): string {
  if (typeof total !== 'number' || !Number.isFinite(total)) return '—';
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function SessionStatusHeader({ session, sessionCount }: SessionStatusHeaderProps) {
  if (!session) return null;
  const origin = session.origin?.type === 'chair_command' ? 'Chair order' : session.origin?.type === 'scenario_fallback' ? 'Fallback' : 'Motion';
  const remaining = typeof session.remainingSeconds === 'number' ? session.remainingSeconds : typeof session.totalSeconds === 'number' ? session.totalSeconds : undefined;
  return (
    <div className="session-status-header">
      <span className="session-status-header__kind">{KIND_LABELS[session.kind] ?? session.kind}</span>
      <span className="session-status-header__stage">{session.stage ?? ''}</span>
      <span className="session-status-header__fact"><Clock size={12} /> {formatSeconds(remaining)}</span>
      <span className="session-status-header__fact"><Flag size={12} /> {origin}</span>
      <span className="session-status-header__fact">Session {sessionCount}</span>
    </div>
  );
}
