import type { ActiveSession, TraceEvent } from '../types.js';
import { stepFromEventId } from '../committeeWorkspace.model.js';
import { sessionKindLabel } from './sessions.js';

/** Session history view model (ui-revamp §12.2-§12.3): repeated committee
 * sessions derived purely from the committed event stream the app already
 * fetches. Sessions open on chair.caucus_opened / chair.fallback_caucus /
 * session.draft_resolution_presentation_opened and close on
 * chair.caucus_closed / session.draft_resolution_presentation_closed /
 * caucus.time_expired / caucus.no_speakers / run.completed. Pure — unit
 * tested (§25.1). */

export type SessionKind = ActiveSession['kind'];

export type SessionCloseReason = 'chair_closed' | 'time_expired' | 'no_speakers' | 'run_completed';

export type SessionHistoryEntry = {
  /** Deterministic per committed open event (opened step + event seq). */
  sessionId: string;
  kind: SessionKind;
  kindLabel: string;
  /** Topic (moderated/COTW), purpose (unmoderated), or document reference
   * for a draft-resolution presentation — whichever the payload carries. */
  topic: string | null;
  openedStepSeq: number;
  closedStepSeq: number | null;
  closeReason: SessionCloseReason | null;
  /** Round((closedAt - openedAt) / 1000) when both committed timestamps
   * exist and are ordered; null while the session is still open. */
  durationSeconds: number | null;
  /** The motion that opened the session, when a motion.submitted preceded
   * it; null means a Chair command or scenario fallback opened it (§12.2
   * origin: "motion or Chair command source"). */
  originMotionId: string | null;
  status: 'open' | 'closed';
};

/** Humanized close-reason label (ui-revamp §12.3). */
export function sessionCloseReasonLabel(reason: SessionCloseReason | null): string {
  switch (reason) {
    case 'chair_closed':
      return 'Session closed by Chair';
    case 'time_expired':
      return 'Session ended because time expired';
    case 'no_speakers':
      return 'Session closed with no eligible speaker';
    case 'run_completed':
      return 'Session completed';
    case null:
      return 'Session in progress';
  }
}

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

const OPEN_EVENT_TYPES: Record<string, true> = {
  'chair.caucus_opened': true,
  'chair.fallback_caucus': true,
  'session.draft_resolution_presentation_opened': true,
};

const CAUCUS_KINDS: Record<string, true> = {
  moderated_caucus: true,
  unmoderated_caucus: true,
  consultation_of_whole: true,
};

function closeReasonForType(type: string): SessionCloseReason | null {
  switch (type) {
    case 'chair.caucus_closed':
    case 'session.draft_resolution_presentation_closed':
      return 'chair_closed';
    case 'caucus.time_expired':
      return 'time_expired';
    case 'caucus.no_speakers':
      return 'no_speakers';
    default:
      return null;
  }
}

function kindForOpenEvent(event: TraceEvent): SessionKind {
  const rawKind = typeof event.payload.kind === 'string' ? event.payload.kind : undefined;
  if (rawKind !== undefined && CAUCUS_KINDS[rawKind] === true) return rawKind as SessionKind;
  if (event.type === 'session.draft_resolution_presentation_opened') return 'draft_resolution_presentation';
  // The engine default caucus; the mock emits chair.caucus_opened without a
  // kind payload. The remediation may enrich the payload with kind/topic.
  return 'moderated_caucus';
}

function topicForOpenEvent(event: TraceEvent): string | null {
  const { payload } = event;
  for (const key of ['topic', 'purpose', 'documentId'] as const) {
    const value = payload[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function durationSecondsBetween(openedAt: string, closedAt: string): number | null {
  const opened = Date.parse(openedAt);
  const closed = Date.parse(closedAt);
  if (Number.isNaN(opened) || Number.isNaN(closed)) return null;
  const elapsedMs = closed - opened;
  if (elapsedMs < 0) return null;
  return Math.round(elapsedMs / 1000);
}

function findOpenTarget(sessions: SessionHistoryEntry[], event: TraceEvent): SessionHistoryEntry | undefined {
  const rawKind = typeof event.payload.kind === 'string' ? event.payload.kind : undefined;
  if (rawKind !== undefined && CAUCUS_KINDS[rawKind] === true) {
    for (let i = sessions.length - 1; i >= 0; i -= 1) {
      const session = sessions[i];
      if (session !== undefined && session.status === 'open' && session.kind === rawKind) return session;
    }
  }
  // One active session at a time: a kind-less close applies to the most
  // recent open session.
  for (let i = sessions.length - 1; i >= 0; i -= 1) {
    const session = sessions[i];
    if (session !== undefined && session.status === 'open') return session;
  }
  return undefined;
}

/**
 * Derive the ordered session history from committed events. Sessions opened
 * but never closed stay open (status 'open'); run.completed closes every
 * remaining open session. The origin motion is the last motion.submitted
 * before the open event — a chair-command or fallback open carries none.
 *
 * Forced closes (§remediation 9): a Chair close_active_session/adjourn now
 * delegates teardown to the session handler, which emits its own closed
 * event — `substream.unmoderated_caucus_closed` carries `forced: true`;
 * natural unmoderated closes emit the same type without the flag.
 */
export function buildSessionHistory(events: TraceEvent[]): SessionHistoryEntry[] {
  const ordered = [...events].sort((a, b) => a.eventSeq - b.eventSeq);
  const sessions: SessionHistoryEntry[] = [];
  const openedAtBySession = new Map<string, string>();
  let lastMotionId: string | null = null;

  for (const event of ordered) {
    if (OPEN_EVENT_TYPES[event.type] === true) {
      const openedStepSeq = stepFromEventId(event.stepId);
      const kind = kindForOpenEvent(event);
      const payloadMotionId = typeof event.payload.motionId === 'string' ? event.payload.motionId : null;
      const sessionId = `session-s${openedStepSeq}-e${event.eventSeq}`;
      openedAtBySession.set(sessionId, event.createdAt);
      sessions.push({
        sessionId,
        kind,
        kindLabel: sessionKindLabel(kind),
        topic: topicForOpenEvent(event),
        openedStepSeq,
        closedStepSeq: null,
        closeReason: null,
        durationSeconds: null,
        originMotionId: payloadMotionId ?? lastMotionId,
        status: 'open',
      });
      continue;
    }
    if (event.type === 'motion.submitted') {
      lastMotionId = typeof event.payload.motionId === 'string' ? event.payload.motionId : lastMotionId;
      continue;
    }
    if (event.type === 'run.completed') {
      for (const session of sessions) {
        if (session.status !== 'open') continue;
        closeSession(session, openedAtBySession, event, 'run_completed');
      }
      lastMotionId = null;
      continue;
    }
    if (event.type === 'substream.unmoderated_caucus_closed') {
      const target = findOpenTarget(sessions, event);
      if (target === undefined) continue;
      // §remediation 9: `forced: true` marks a Chair-forced close; the
      // natural close (rooms idle) carries no flag.
      closeSession(target, openedAtBySession, event, event.payload.forced === true ? 'chair_closed' : 'time_expired');
      lastMotionId = null;
      continue;
    }
    const closeReason = closeReasonForType(event.type);
    if (closeReason === null) continue;
    const target = findOpenTarget(sessions, event);
    if (target === undefined) continue;
    closeSession(target, openedAtBySession, event, closeReason);
    // A close resets the motion lineage: the next session is either opened
    // by a fresh motion or by a Chair command (§12.2 origin).
    lastMotionId = null;
  }

  sessions.sort(
    (a, b) => a.openedStepSeq - b.openedStepSeq || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
  );
  return sessions;
}

function closeSession(
  session: SessionHistoryEntry,
  openedAtBySession: Map<string, string>,
  closingEvent: TraceEvent,
  reason: SessionCloseReason,
): void {
  session.status = 'closed';
  session.closedStepSeq = stepFromEventId(closingEvent.stepId);
  session.closeReason = reason;
  const openedAt = openedAtBySession.get(session.sessionId);
  session.durationSeconds = openedAt === undefined ? null : durationSecondsBetween(openedAt, closingEvent.createdAt);
  openedAtBySession.delete(session.sessionId);
}
