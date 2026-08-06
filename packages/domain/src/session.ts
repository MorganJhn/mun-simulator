/**
 * Session kernel domain model (phase 1 — session kernel).
 *
 * The run keeps a coarse procedural phase; session-specific progression
 * lives in an `ActiveSession`. A session opens from a passed motion or the
 * scenario fallback, advances through its own stage machine, and closes
 * back into the run's procedural flow. Historical sessions are persisted in
 * `committee_sessions`; `runs.state_json` holds only the active session.
 */
import type { MotionInput, MotionType, MotionView, ProceduralPhase } from '../../contracts/src/index.js';
import { calculateUnmoderatedCycles } from './deliberation-room.js';

export type SessionKind =
  | 'moderated_caucus'
  | 'unmoderated_caucus'
  | 'consultation_of_whole'
  | 'draft_resolution_presentation';

export type SessionStatus =
  | 'opening'
  | 'active'
  | 'closing'
  | 'closed';

export type SessionOrigin =
  | {
      type: 'passed_motion';
      motionId: string;
    }
  | {
      type: 'chair_command';
      chairCommandId: string;
    }
  | {
      type: 'scenario_fallback';
    };

export interface ActiveSessionBase {
  id: string;
  kind: SessionKind;
  stage: string;
  status: SessionStatus;

  topic: string;
  totalSeconds: number;
  remainingSeconds: number;

  origin: SessionOrigin;

  suspendedPhase: ProceduralPhase;
  returnPhase: ProceduralPhase;

  openedStepSeq: number;
}

export interface ModeratedCaucusSession
  extends ActiveSessionBase {
  kind: 'moderated_caucus';

  stage:
    | 'opening'
    | 'floor_window'
    | 'recognition'
    | 'speech'
    | 'listener_batch'
    | 'formal_point_window'
    | 'point_response'
    | 'closing';

  speakerSeconds: number;
  priorSpeakerId: string | null;
  currentSpeakerId: string | null;
}

/** §Phase-4: an unmoderated caucus drives bounded deliberation rooms
 * (substreams) through simulated cycles. The parent clock advances exactly
 * once per committed cycle settlement (remainingSeconds -= secondsPerCycle);
 * provider latency never consumes simulated time. */
export interface UnmoderatedCaucusSession
  extends ActiveSessionBase {
  kind: 'unmoderated_caucus';

  stage:
    | 'opening'
    | 'cycle_open'
    | 'rooms_active'
    | 'cycle_settlement'
    | 'final_consolidation'
    | 'closing';

  purpose: string;

  cycle: number;
  maxCycles: number;
  secondsPerCycle: number;

  activeRoomIds: string[];
  dormantRoomIds: string[];
  workingPaperIds: string[];

  finalCycle: boolean;

  /** Cycle counters (reset at every cycle_open): how many room turns were
   * dispatched and how many messages appended this cycle, plus how many
   * roomless (no active presence) dispatches were used this cycle. They
   * bound the roomless pool and detect the idle early-close condition. */
  dispatchedTurnsThisCycle: number;
  messagesThisCycle: number;
  roomlessTurnsUsedThisCycle: number;
}

/** §Phase-5: a consultation of the whole is a distinct session kind with a
 * floor-request window, fair deterministic recognition, conversational
 * speeches, and an all-settled listener barrier. Time is commit-only:
 * remainingSeconds -= turnSeconds exactly once per committed speech
 * decision; fenced or cancelled attempts never consume time. */
export interface ConsultationOfWholeSession
  extends ActiveSessionBase {
  kind: 'consultation_of_whole';

  stage:
    | 'opening'
    | 'floor_window'
    | 'recognition'
    | 'speech'
    | 'listener_batch'
    | 'closing';

  turnSeconds: number;

  currentSpeakerId: string | null;
  previousSpeakerId: string | null;

  turnNumber: number;

  pendingFloorRequestIds: string[];
  speakingCounts: Record<string, number>;

  /** Consecutive empty floor windows; the empty-floor policy decides whether
   * one retry is allowed (allow_one_retry) before closing. */
  emptyFloorCount: number;
}

/** §Phase-6: a draft-resolution presentation presents an approved FROZEN
 * draft resolution and conducts bounded, deterministic questions. The
 * document never changes during the session. Selection is deterministic
 * (lowest prior selected-question count, prior requester excluded when
 * alternatives exist, seeded draw among ties); the answer follows the
 * scenario's answer mode. */
export interface DraftResolutionPresentationSession
  extends ActiveSessionBase {
  kind: 'draft_resolution_presentation';

  stage:
    | 'opening'
    | 'presentation'
    | 'question_window'
    | 'question_recognition'
    | 'question_response'
    | 'closing';

  draftResolutionId: string;
  approvedRevision: number;

  presentingSponsorIds: string[];
  leadSponsorId: string | null;

  presentationCompleted: boolean;

  questionCount: number;
  maxQuestions: number;
  /** Per-requester count of SELECTED questions (fairness rule). */
  selectedQuestionCounts: Record<string, number>;
  pendingQuestionIds: string[];
  activeQuestionId: string | null;
  /** Deterministic answer mode (scenario config; default lead_sponsor). */
  answerMode: 'lead_sponsor' | 'any_sponsor' | 'round_robin';
  /** Seconds budgeted for the presentation itself (scenario config). */
  presentationSeconds: number;
  /** Seconds budgeted per answered question (scenario config). */
  questionSeconds: number;
  /** The immediately-prior requester (fairness exclusion). */
  previousRequesterId: string | null;
}

export type ActiveSession = ModeratedCaucusSession | UnmoderatedCaucusSession | ConsultationOfWholeSession | DraftResolutionPresentationSession;

/**
 * §remediation: explicit scenario completion policy. The Phase-1 constant
 * `SESSION_COMPLETION_BUDGET` was a kernel invariant ("every committee ends
 * after exactly two sessions"); it is now scenario configuration. A null
 * `maxSessions` means no automatic session-count completion — the committee
 * stays in the motion window loop.
 */
export interface CommitteeCompletionPolicy {
  maxSessions: number | null;
}

/** §Phase-5: what the Chair does when a COTW floor window produces no
 * requests. `allow_one_retry` (default) keeps the window open once more;
 * `close_immediately` closes at the first empty window; `chair_decides`
 * defers to a durable Chair opportunity (Phase 7) — until then it behaves
 * like allow_one_retry, then closes. */
export type CotwEmptyFloorPolicy =
  | 'close_immediately'
  | 'allow_one_retry'
  | 'chair_decides';

/** Pure completion decision: explicit policies only; null never completes. */
export function committeeCompletionReached(
  closedSessionCount: number,
  policy: CommitteeCompletionPolicy,
): boolean {
  return (
    policy.maxSessions !== null &&
    closedSessionCount >= policy.maxSessions
  );
}

/** Motion types and session kinds share a domain except the presentation
 * naming: `present_draft_resolution` ↔ `draft_resolution_presentation`. */
export function sessionKindForMotion(motionType: MotionType): SessionKind {
  return motionType === 'present_draft_resolution' ? 'draft_resolution_presentation' : motionType;
}


/**
 * §Phase-2: session kind that has no stage machine yet. The motion is
 * valid, but its session arrives in a later phase; runs fail explicitly
 * instead of silently misbehaving.
 */
export class SessionKindNotImplementedError extends Error {
  constructor(public readonly kind: SessionKind) {
    super(`Sessions of kind '${kind}' are not implemented yet.`);
    this.name = 'SessionKindNotImplementedError';
  }
}

export function moderatedSessionFromMotion(motion: MotionView, sessionOrdinal: number, stepSeq: number): ModeratedCaucusSession {
  if (motion.motionType !== 'moderated_caucus') throw new SessionKindNotImplementedError(sessionKindForMotion(motion.motionType));
  const payload = motion.payload as Extract<MotionInput, { motionType: 'moderated_caucus' }>;
  return {
    id: `${motion.runId}_ses_${String(sessionOrdinal).padStart(6, '0')}`,
    kind: 'moderated_caucus',
    stage: 'opening',
    status: 'opening',
    topic: payload.topic,
    totalSeconds: payload.totalDurationSeconds,
    remainingSeconds: payload.totalDurationSeconds,
    speakerSeconds: payload.speakerTimeSeconds,
    priorSpeakerId: null,
    currentSpeakerId: null,
    origin: { type: 'passed_motion', motionId: motion.id },
    // A passed motion is always opened from the ballot (run phase at open
    // time) — the same suspendedPhase the reducer's fallback path records.
    suspendedPhase: 'motion_ballot',
    returnPhase: 'motion_window',
    openedStepSeq: stepSeq,
  };
}

/** §Phase-4: an unmoderated caucus opened from a passed motion. The session
 * clock comes from the motion's duration; the cycle count derives from the
 * duration (calculateUnmoderatedCycles) and each cycle consumes an equal
 * slice of simulated time at settlement. */
export function unmoderatedSessionFromMotion(motion: MotionView, sessionOrdinal: number, stepSeq: number): UnmoderatedCaucusSession {
  if (motion.motionType !== 'unmoderated_caucus') throw new SessionKindNotImplementedError(sessionKindForMotion(motion.motionType));
  const payload = motion.payload as Extract<MotionInput, { motionType: 'unmoderated_caucus' }>;
  const maxCycles = calculateUnmoderatedCycles(payload.totalDurationSeconds);
  return {
    id: `${motion.runId}_ses_${String(sessionOrdinal).padStart(6, '0')}`,
    kind: 'unmoderated_caucus',
    stage: 'opening',
    status: 'opening',
    topic: payload.purpose,
    totalSeconds: payload.totalDurationSeconds,
    remainingSeconds: payload.totalDurationSeconds,
    purpose: payload.purpose,
    cycle: 0,
    maxCycles,
    secondsPerCycle: payload.totalDurationSeconds / maxCycles,
    activeRoomIds: [],
    dormantRoomIds: [],
    workingPaperIds: [],
    finalCycle: false,
    dispatchedTurnsThisCycle: 0,
    messagesThisCycle: 0,
    roomlessTurnsUsedThisCycle: 0,
    origin: { type: 'passed_motion', motionId: motion.id },
    suspendedPhase: 'motion_ballot',
    returnPhase: 'motion_window',
    openedStepSeq: stepSeq,
  };
}

/** §Phase-5: a consultation of the whole opened from a passed motion. The
 * session clock comes from the motion's duration; each committed speech
 * consumes exactly one turnSeconds slice. */
export function cotwSessionFromMotion(motion: MotionView, sessionOrdinal: number, stepSeq: number): ConsultationOfWholeSession {
  if (motion.motionType !== 'consultation_of_whole') throw new SessionKindNotImplementedError(sessionKindForMotion(motion.motionType));
  const payload = motion.payload as Extract<MotionInput, { motionType: 'consultation_of_whole' }>;
  return {
    id: `${motion.runId}_ses_${String(sessionOrdinal).padStart(6, '0')}`,
    kind: 'consultation_of_whole',
    stage: 'opening',
    status: 'opening',
    topic: payload.topic,
    totalSeconds: payload.totalDurationSeconds,
    remainingSeconds: payload.totalDurationSeconds,
    turnSeconds: payload.turnDurationSeconds,
    currentSpeakerId: null,
    previousSpeakerId: null,
    turnNumber: 0,
    pendingFloorRequestIds: [],
    speakingCounts: {},
    emptyFloorCount: 0,
    origin: { type: 'passed_motion', motionId: motion.id },
    suspendedPhase: 'motion_ballot',
    returnPhase: 'motion_window',
    openedStepSeq: stepSeq,
  };
}

/** §Phase-6: document facts the engine resolves at ballot time for a
 * presentation motion (approved frozen revision + active sponsors). */
export interface PresentationDocumentResolution {
  draftResolutionId: string;
  approvedRevision: number;
  presentingSponsorIds: string[];
  leadSponsorId: string | null;
  maxQuestions: number;
  presentationSeconds: number;
  questionSeconds: number;
  answerMode: 'lead_sponsor' | 'any_sponsor' | 'round_robin';
}

/** §Phase-6: a draft-resolution presentation opened from a passed motion.
 * The clock is the presentation budget plus the question budget; time is
 * commit-only (a committed presentation consumes presentationSeconds; each
 * answered question consumes questionSeconds). */
export function presentationSessionFromMotion(motion: MotionView, sessionOrdinal: number, stepSeq: number, doc: PresentationDocumentResolution): DraftResolutionPresentationSession {
  if (motion.motionType !== 'present_draft_resolution') throw new SessionKindNotImplementedError(sessionKindForMotion(motion.motionType));
  const totalSeconds = doc.presentationSeconds + doc.maxQuestions * doc.questionSeconds;
  return {
    id: `${motion.runId}_ses_${String(sessionOrdinal).padStart(6, '0')}`,
    kind: 'draft_resolution_presentation',
    stage: 'opening',
    status: 'opening',
    topic: 'Presentation of the draft resolution',
    totalSeconds,
    remainingSeconds: totalSeconds,
    draftResolutionId: doc.draftResolutionId,
    approvedRevision: doc.approvedRevision,
    presentingSponsorIds: doc.presentingSponsorIds,
    leadSponsorId: doc.leadSponsorId,
    presentationCompleted: false,
    questionCount: 0,
    maxQuestions: doc.maxQuestions,
    selectedQuestionCounts: {},
    pendingQuestionIds: [],
    activeQuestionId: null,
    answerMode: doc.answerMode,
    presentationSeconds: doc.presentationSeconds,
    questionSeconds: doc.questionSeconds,
    previousRequesterId: null,
    origin: { type: 'passed_motion', motionId: motion.id },
    suspendedPhase: 'motion_ballot',
    returnPhase: 'motion_window',
    openedStepSeq: stepSeq,
  };
}

/**
 * §Phase-2: passed motion → the session its kind owns. Kinds without a
 * stage machine yet throw {@link SessionKindNotImplementedError}.
 *
 * `sessionOrdinal` is the run's next session count (1-based) — session ids
 * are `${runId}_ses_<ordinal>` regardless of the opening step, keeping the
 * Phase-1 id invariant.
 *
 * §Phase-6: presentation sessions need the engine-resolved document facts
 * (approved revision, sponsors, question budget) — `resolvePresentation`
 * supplies them; the reducer stays pure.
 */
export function sessionFromPassedMotion(
  motion: MotionView,
  sessionOrdinal: number,
  stepSeq: number,
  resolvePresentation?: (motion: MotionView) => PresentationDocumentResolution,
): ActiveSession {
  switch (motion.motionType) {
    case 'moderated_caucus':
      return moderatedSessionFromMotion(motion, sessionOrdinal, stepSeq);
    case 'unmoderated_caucus':
      return unmoderatedSessionFromMotion(motion, sessionOrdinal, stepSeq);
    case 'consultation_of_whole':
      return cotwSessionFromMotion(motion, sessionOrdinal, stepSeq);
    case 'present_draft_resolution': {
      if (!resolvePresentation) throw new SessionKindNotImplementedError(sessionKindForMotion(motion.motionType));
      return presentationSessionFromMotion(motion, sessionOrdinal, stepSeq, resolvePresentation(motion));
    }
    default:
      throw new SessionKindNotImplementedError(sessionKindForMotion(motion.motionType));
  }
}
