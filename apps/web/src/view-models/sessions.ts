import type { ActiveSession } from '../types.js';

/** Humanized session stage labels (ui-revamp §12.1, §16.1): raw stage values
 * are never the primary label. Pure — unit tested (§25.1). */

const MODERATED_STAGE: Record<string, string> = {
  opening: 'Opening',
  floor_window: 'Floor window',
  recognition: 'Recognition',
  speech: 'Speech',
  listener_batch: 'Listener batch',
  formal_point_window: 'Points of information',
  point_response: 'Point response',
  closing: 'Closing',
};

const UNMODERATED_STAGE: Record<string, string> = {
  opening: 'Opening',
  cycle_open: 'Cycle open',
  rooms_active: 'Rooms active',
  cycle_settlement: 'Cycle settlement',
  final_consolidation: 'Final consolidation',
  closing: 'Closing',
};

const COTW_STAGE: Record<string, string> = {
  opening: 'Opening',
  floor_window: 'Floor window',
  recognition: 'Recognition',
  speech: 'Speech',
  listener_batch: 'Listener batch',
  closing: 'Closing',
};

const PRESENTATION_STAGE: Record<string, string> = {
  opening: 'Opening',
  presentation: 'Presentation',
  question_window: 'Question window',
  question_recognition: 'Question recognition',
  question_response: 'Question response',
  closing: 'Closing',
};

const STAGE_BY_KIND: Record<ActiveSession['kind'], Record<string, string>> = {
  moderated_caucus: MODERATED_STAGE,
  unmoderated_caucus: UNMODERATED_STAGE,
  consultation_of_whole: COTW_STAGE,
  draft_resolution_presentation: PRESENTATION_STAGE,
};

export const SESSION_KIND_LABEL: Record<ActiveSession['kind'], string> = {
  moderated_caucus: 'Moderated caucus',
  unmoderated_caucus: 'Unmoderated caucus',
  consultation_of_whole: 'Consultation of the whole',
  draft_resolution_presentation: 'Draft-resolution presentation',
};

/** Humanized session kind label. */
export function sessionKindLabel(kind: ActiveSession['kind']): string {
  return SESSION_KIND_LABEL[kind];
}

/** Humanized stage for a session kind; falls back to title-cased raw value. */
export function sessionStageLabel(session: Pick<ActiveSession, 'kind' | 'stage'>): string {
  return STAGE_BY_KIND[session.kind]?.[session.stage] ?? session.stage.replaceAll('_', ' ');
}

export type SessionStatusLabel = 'Opening' | 'Active' | 'Closing' | 'Closed';
export function sessionStatusLabel(status: string): SessionStatusLabel {
  switch (status) {
    case 'opening':
      return 'Opening';
    case 'closing':
      return 'Closing';
    case 'closed':
      return 'Closed';
    default:
      return 'Active';
  }
}

export type SessionOriginLabel =
  | { type: 'passed_motion'; motionId: string; label: string }
  | { type: 'chair_command'; chairCommandId: string; label: string }
  | { type: 'scenario_fallback'; label: string };

/** Origin label for the session bar (spec §12.1 origin + return phase). */
export function sessionOriginLabel(origin: ActiveSession['origin'] | undefined): SessionOriginLabel | undefined {
  if (!origin) return undefined;
  switch (origin.type) {
    case 'passed_motion':
      return { type: 'passed_motion', motionId: origin.motionId, label: 'Motion' };
    case 'chair_command':
      return { type: 'chair_command', chairCommandId: origin.chairCommandId, label: 'Chair order' };
    case 'scenario_fallback':
      return { type: 'scenario_fallback', label: 'Fallback' };
  }
}

/** Time formatting for session bars — never negative (§25.3). */
export function formatRemaining(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  const clamped = Math.max(0, seconds);
  const minutes = Math.floor(clamped / 60);
  const rest = Math.floor(clamped % 60);
  return `${minutes}:${rest.toString().padStart(2, '0')} remaining`;
}
