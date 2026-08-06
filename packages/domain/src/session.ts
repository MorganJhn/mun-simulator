/**
 * Session kernel domain model (phase 1 — session kernel).
 *
 * The run keeps a coarse procedural phase; session-specific progression
 * lives in an `ActiveSession`. A session opens from a passed motion or the
 * scenario fallback, advances through its own stage machine, and closes
 * back into the run's procedural flow. Historical sessions are persisted in
 * `committee_sessions`; `runs.state_json` holds only the active session.
 */
import type { ProceduralPhase } from '../../contracts/src/index.js';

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

export type ActiveSession = ModeratedCaucusSession;

/**
 * §Phase-1 completion: a session closes into its `returnPhase` (the motion
 * window) so the committee can run further sessions. The run completes only
 * when the session that closed was at least the Nth session — the explicit
 * completion bound that keeps deterministic mock/continuous runs terminating
 * until later phases introduce the chair-adjourn control. The first session
 * NEVER completes the run.
 */
export const SESSION_COMPLETION_BUDGET = 2;
