import { Clock, Flag, UserRound } from 'lucide-react';
import type { ActiveSession } from '../../types.js';
import {
  formatRemaining,
  sessionKindLabel,
  sessionOriginLabel,
  sessionStageLabel,
  sessionStatusLabel,
} from '../../view-models/sessions.js';
import { SESSION_KIND_LABEL } from '../../view-models/sessions.js';

export type SessionBarProps = {
  session: ActiveSession | null | undefined;
  sessionCount: number;
};

/** Session bar above the Proceedings surface (ui-revamp §12.1): kind,
 * humanized stage, topic/purpose/document, status, remaining time, current
 * turn/speaker, session number, origin, return phase. Raw stage values never
 * appear as the primary label. Completed sessions show no live state (§14). */
export function SessionBar({ session, sessionCount }: SessionBarProps) {
  if (!session) return null;
  const kindLabel = sessionKindLabel(session.kind);
  const stageLabel = sessionStageLabel(session);
  const statusLabel = sessionStatusLabel(session.status);
  const origin = sessionOriginLabel(session.origin);
  const remaining = formatRemaining(session.remainingSeconds);
  const detailLine = detailFor(session);
  const closed = session.status === 'closed';

  return (
    <div className="session-bar" data-kind={session.kind} data-closed={closed ? 'true' : 'false'} role="status">
      <span className="session-bar__kind">{kindLabel}</span>
      <span className="session-bar__stage">{stageLabel}</span>
      {detailLine ? <span className="session-bar__detail">{detailLine}</span> : null}
      <span className="session-bar__spacer" />
      {!closed && remaining ? <span className="session-bar__fact"><Clock size={12} aria-hidden="true" /> {remaining}</span> : null}
      <span className="session-bar__fact"><Flag size={12} aria-hidden="true" /> {origin?.label ?? 'Motion'}</span>
      <span className="session-bar__fact">Session {sessionCount}</span>
      <span className={`session-bar__status session-bar__status--${session.status}`}>{statusLabel}</span>
    </div>
  );
}

function detailFor(session: ActiveSession): string | undefined {
  const speakerId = session.currentSpeakerId;
  const speakerName = typeof speakerId === 'string' ? speakerId : undefined;
  const topic = typeof session.topic === 'string' ? session.topic : undefined;
  const purpose = typeof session.purpose === 'string' ? session.purpose : undefined;
  switch (session.kind) {
    case 'moderated_caucus':
      return speakerName ? `Speaker · ${speakerName}` : topic ? topic : undefined;
    case 'unmoderated_caucus': {
      const cycle = session.cycle;
      const maxCycles = session.maxCycles;
      if (typeof cycle === 'number' && typeof maxCycles === 'number') {
        return `Cycle ${cycle} of ${maxCycles}`;
      }
      return purpose ?? undefined;
    }
    case 'consultation_of_whole': {
      const turn = session.turnNumber;
      if (typeof turn === 'number') {
        return speakerName ? `Speech · ${speakerName} · Turn ${turn}` : `Turn ${turn}`;
      }
      return speakerName ? `Speech · ${speakerName}` : undefined;
    }
    case 'draft_resolution_presentation': {
      const questionCount = session.questionCount;
      const maxQuestions = session.maxQuestions;
      const active = session.activeQuestionId;
      if (typeof questionCount === 'number' && typeof maxQuestions === 'number') {
        return active ? `Question ${questionCount} of ${maxQuestions} · answering` : `Question ${questionCount} of ${maxQuestions}`;
      }
      return undefined;
    }
  }
}

export { SESSION_KIND_LABEL };
