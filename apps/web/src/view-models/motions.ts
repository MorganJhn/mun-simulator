import type { MotionInput, MotionView, TraceEvent } from '../types.js';

/** Motion view model (ui-revamp §13.1, §10.5): type-specific display fields
 * for all four motion kinds. Pure — unit tested (§25.1). */

export type MotionType = MotionInput['motionType'];

export const MOTION_TYPE_LABEL: Record<MotionType, string> = {
  moderated_caucus: 'Moderated caucus',
  unmoderated_caucus: 'Unmoderated caucus',
  consultation_of_whole: 'Consultation of the whole',
  present_draft_resolution: 'Present draft resolution',
};

export function motionTypeLabel(motionType: MotionType): string {
  return MOTION_TYPE_LABEL[motionType];
}

export type MotionFieldsVm = {
  label: string;
  fields: Array<{ key: string; label: string; value: string }>;
  /** Presentation motions carry a document reference (title/symbol), never a
   * raw document id in the card (§10.5). */
  draftResolutionId?: string | undefined;
};

/** Type-specific fields for a motion card (moderated: topic/duration/speaker
 * time; unmoderated: purpose/duration; COTW: topic/duration/turn; DR: doc). */
export function motionFields(payload: MotionInput): MotionFieldsVm {
  switch (payload.motionType) {
    case 'moderated_caucus':
      return {
        label: 'Moderated caucus',
        fields: [
          { key: 'topic', label: 'Topic', value: payload.topic },
          { key: 'totalDurationSeconds', label: 'Duration', value: `${payload.totalDurationSeconds}s` },
          { key: 'speakerTimeSeconds', label: 'Speaker time', value: `${payload.speakerTimeSeconds}s` },
        ],
      };
    case 'unmoderated_caucus':
      return {
        label: 'Unmoderated caucus',
        fields: [
          { key: 'purpose', label: 'Purpose', value: payload.purpose },
          { key: 'totalDurationSeconds', label: 'Duration', value: `${payload.totalDurationSeconds}s` },
        ],
      };
    case 'consultation_of_whole':
      return {
        label: 'Consultation of the whole',
        fields: [
          { key: 'topic', label: 'Topic', value: payload.topic },
          { key: 'totalDurationSeconds', label: 'Duration', value: `${payload.totalDurationSeconds}s` },
          { key: 'turnDurationSeconds', label: 'Turn duration', value: `${payload.turnDurationSeconds}s` },
        ],
      };
    case 'present_draft_resolution':
      return {
        label: 'Present draft resolution',
        fields: [],
        draftResolutionId: payload.draftResolutionId,
      };
  }
}

export type MotionStatusVm = {
  validityLabel: string;
  ruling?: { code: string; summary: string } | undefined;
  tone: 'neutral' | 'success' | 'warning' | 'danger';
};

/** Validity/ruling presentation — rejected and unavailable motions are
 * procedural states, never application errors (§13.3). */
export function motionStatus(motion: MotionView): MotionStatusVm {
  if (motion.validity === 'invalid') {
    return {
      validityLabel: 'Ruled out of order',
      ruling: motion.rulingCode ? { code: motion.rulingCode, summary: motion.rulingSummary ?? '' } : undefined,
      tone: 'danger',
    };
  }
  if (motion.validity === 'withdrawn') {
    return { validityLabel: 'Withdrawn', tone: 'neutral' };
  }
  return { validityLabel: 'Valid', tone: 'success' };
}

/** Unavailable-handler ruling: a valid motion whose session kind is not
 * enabled renders as "unavailable", not as an error (§13.3). */
export function unavailableRuling(summary: string | null | undefined): { code: string; summary: string } | undefined {
  if (!summary) return undefined;
  const lowered = summary.toLowerCase();
  if (lowered.includes('unavailable') || lowered.includes('not enabled') || lowered.includes('not supported')) {
    return { code: 'unavailable', summary };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Motion-window live status (ui-revamp §13.2)
// ---------------------------------------------------------------------------

export type MotionWindowState = {
  /** Motions raised during the latest motion window (valid + rejected). */
  submitted: number;
  /** Ruled in order — submitted minus rejected, never negative. */
  valid: number;
  /** Ruled out of order (chair.motion_rejected events in the window). */
  invalid: number;
  /** The window's ordering settled (chair.motion_order / motion.ordered). */
  ordered: boolean;
};

/** Events that mark a motion-window step's record. The engine emits
 * motion.submitted for valid motions, chair.motion_rejected (payload
 * { motionId }) for ruled-out-of-order ones, and motion.no_action when a
 * delegate raises nothing — the payload carries no validity field, so the
 * tallies come from the event types themselves. */
const MOTION_WINDOW_COLLECTION_TYPES: Record<string, true> = {
  'motion.submitted': true,
  'chair.motion_rejected': true,
  'motion.no_action': true,
};

/** Ordering settlement markers: `chair.motion_order` is what the current
 * engine emits inside the motion.ordered step; `motion.ordered` is kept for
 * stream corpora that surface the step type as an event. */
const MOTION_WINDOW_ORDERING_TYPES: Record<string, true> = {
  'chair.motion_order': true,
  'motion.ordered': true,
};

/** §13.2: derive the live motion-window status from committed stream events.
 * Only the LATEST motion-window step is summarized (an earlier window stays
 * untouched after a conference reset opens a fresh one); ordering counts only
 * once the settlement event lands after that step. Returns undefined when the
 * corpus contains no motion-window step at all. Pure — unit tested. */
export function motionWindowState(events: TraceEvent[]): MotionWindowState | undefined {
  let windowStepId: string | undefined;
  let latestCollectionSeq = -1;
  for (const event of events) {
    if (MOTION_WINDOW_COLLECTION_TYPES[event.type] && event.eventSeq > latestCollectionSeq) {
      latestCollectionSeq = event.eventSeq;
      windowStepId = event.stepId;
    }
  }
  if (windowStepId === undefined) return undefined;

  let submitted = 0;
  let invalid = 0;
  let latestOrderingSeq = -1;
  for (const event of events) {
    if (event.stepId === windowStepId) {
      if (event.type === 'motion.submitted' || event.type === 'chair.motion_rejected') submitted += 1;
      if (event.type === 'chair.motion_rejected') invalid += 1;
    }
    if (MOTION_WINDOW_ORDERING_TYPES[event.type]) {
      latestOrderingSeq = Math.max(latestOrderingSeq, event.eventSeq);
    }
  }

  return {
    submitted,
    valid: Math.max(0, submitted - invalid),
    invalid,
    ordered: latestOrderingSeq > latestCollectionSeq,
  };
}
