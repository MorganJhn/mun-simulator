/**
 * Generic motion system (Phase 2): one typed pipeline for moderated caucus,
 * unmoderated caucus, consultation of the whole, and draft-resolution
 * presentation motions. Pure and deterministic.
 */
import type { MotionInput, MotionType, MotionView } from '../../contracts/src/index.js';
import { sessionKindForMotion, type SessionKind } from './session.js';
import { sha256Canonical } from './canonical-json.js';
import { deterministicPick } from './prng.js';

/** Per-type procedural bounds; scenario-configurable, defaults below. */
export interface MotionTypeBounds {
  moderatedCaucus: {
    minTotalSeconds: number;
    maxTotalSeconds: number;
    minSpeakerSeconds: number;
    maxSpeakerSeconds: number;
    minimumCompleteSlots: number;
  };
  unmoderatedCaucus: { minTotalSeconds: number; maxTotalSeconds: number };
  consultationOfWhole: { minTotalSeconds: number; maxTotalSeconds: number; minTurnSeconds: number; maxTurnSeconds: number };
}
export type ProcedureConfiguration = MotionTypeBounds;

/** Defaults preserve the pre-Phase-2 chair bounds. */
export const DEFAULT_PROCEDURE_CONFIGURATION: ProcedureConfiguration = {
  moderatedCaucus: { minTotalSeconds: 180, maxTotalSeconds: 480, minSpeakerSeconds: 45, maxSpeakerSeconds: 90, minimumCompleteSlots: 3 },
  unmoderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1800 },
  consultationOfWhole: { minTotalSeconds: 60, maxTotalSeconds: 1800, minTurnSeconds: 15, maxTurnSeconds: 180 },
};

export interface MotionValidationContext {
  allowedMotionTypes: Set<MotionType>;
  activeSessionId: string | null;
  approvedDraftResolutionIds: Set<string>;
  /** §remediation Part III: session kinds with a registered stage machine.
   * A valid-but-unimplemented motion is a Chair ruling, not an engine
   * failure. */
  implementedSessionKinds: ReadonlySet<SessionKind>;
  configuration: ProcedureConfiguration;
}

export type MotionValidation =
  | { valid: true; normalized: MotionInput }
  | { valid: false; code: 'motion_not_allowed' | 'motion_out_of_order' | 'invalid_duration' | 'invalid_turn_duration' | 'insufficient_complete_turns' | 'document_not_approved' | 'session_kind_not_implemented'; message: string };

type InvalidCode = Extract<MotionValidation, { valid: false }>['code'];
function invalid(code: InvalidCode, message: string): MotionValidation {
  return { valid: false, code, message };
}

type Validator<T extends MotionInput> = (input: T, context: MotionValidationContext) => MotionValidation;

const validators: { [K in MotionType]: Validator<Extract<MotionInput, { motionType: K }>> } = {
  moderated_caucus(input, context) {
    const config = context.configuration.moderatedCaucus;
    if (input.totalDurationSeconds < config.minTotalSeconds || input.totalDurationSeconds > config.maxTotalSeconds) return invalid('invalid_duration', 'Moderated-caucus duration is out of bounds.');
    if (input.speakerTimeSeconds < config.minSpeakerSeconds || input.speakerTimeSeconds > config.maxSpeakerSeconds) return invalid('invalid_turn_duration', 'Speaker time is out of bounds.');
    if (Math.floor(input.totalDurationSeconds / input.speakerTimeSeconds) < config.minimumCompleteSlots) return invalid('insufficient_complete_turns', 'The motion allows too few complete speeches.');
    if (!input.topic.trim()) return invalid('invalid_duration', 'The Chair requires a topic.');
    return { valid: true, normalized: input };
  },
  unmoderated_caucus(input, context) {
    const config = context.configuration.unmoderatedCaucus;
    if (input.totalDurationSeconds < config.minTotalSeconds || input.totalDurationSeconds > config.maxTotalSeconds) return invalid('invalid_duration', 'Unmoderated-caucus duration is out of bounds.');
    if (!input.purpose.trim()) return invalid('invalid_duration', 'The Chair requires a purpose.');
    return { valid: true, normalized: input };
  },
  consultation_of_whole(input, context) {
    const config = context.configuration.consultationOfWhole;
    if (input.totalDurationSeconds < config.minTotalSeconds || input.totalDurationSeconds > config.maxTotalSeconds) return invalid('invalid_duration', 'COTW duration is out of bounds.');
    if (input.turnDurationSeconds < config.minTurnSeconds || input.turnDurationSeconds > config.maxTurnSeconds) return invalid('invalid_turn_duration', 'COTW turn duration is out of bounds.');
    if (!input.topic.trim()) return invalid('invalid_duration', 'The Chair requires a topic.');
    return { valid: true, normalized: input };
  },
  present_draft_resolution(input, context) {
    if (!context.approvedDraftResolutionIds.has(input.draftResolutionId)) return invalid('document_not_approved', 'The referenced draft resolution is not approved.');
    return { valid: true, normalized: input };
  },
};

export function validateMotion(input: MotionInput, context: MotionValidationContext): MotionValidation {
  // §remediation Part III: fixed sequence — scenario permission, session
  // order, type-specific bounds, document prerequisite, then the session
  // kind capability. An approved presentation without a presentation
  // handler must reach `session_kind_not_implemented`, never a document or
  // engine failure.
  if (!context.allowedMotionTypes.has(input.motionType)) return invalid('motion_not_allowed', 'This motion is not permitted by the scenario.');
  if (context.activeSessionId) return invalid('motion_out_of_order', 'A session is already active.');
  const ruled = (validators[input.motionType] as Validator<MotionInput>)(input, context);
  if (!ruled.valid) return ruled;
  if (!context.implementedSessionKinds.has(sessionKindForMotion(input.motionType))) {
    return invalid('session_kind_not_implemented', 'This session type is not available in the current implementation phase.');
  }
  return ruled;
}

/** Parse a raise_motion tool call's snake_case arguments into a MotionInput. */
export function motionInputFromTool(arguments_: Record<string, unknown>): MotionInput {
  const motionType = String(arguments_.motion_type ?? '');
  switch (motionType) {
    case 'moderated_caucus':
      return { motionType, topic: String(arguments_.topic ?? ''), totalDurationSeconds: Number(arguments_.total_duration_seconds), speakerTimeSeconds: Number(arguments_.speaker_time_seconds) };
    case 'unmoderated_caucus':
      return { motionType, purpose: String(arguments_.purpose ?? ''), totalDurationSeconds: Number(arguments_.total_duration_seconds) };
    case 'consultation_of_whole':
      return { motionType, topic: String(arguments_.topic ?? ''), totalDurationSeconds: Number(arguments_.total_duration_seconds), turnDurationSeconds: Number(arguments_.turn_duration_seconds) };
    case 'present_draft_resolution':
      return { motionType, draftResolutionId: String(arguments_.draft_resolution_id ?? '') };
    default:
      throw new Error(`Unknown motion type: ${motionType}`);
  }
}

/** Run-scoped deterministic motion id (unchanged format from §15.2). */
export function motionIdFor(runId: string, stepSeq: number, index: number): string {
  return `mot_${runId}_${String(stepSeq).padStart(10, '0')}_${String(index).padStart(6, '0')}`;
}

const MOTION_LABEL: Record<MotionType, string> = {
  moderated_caucus: 'a moderated caucus',
  unmoderated_caucus: 'an unmoderated caucus',
  consultation_of_whole: 'a consultation of the whole',
  present_draft_resolution: 'to present the draft resolution',
};

export function motionSubject(input: MotionInput): string {
  if (input.motionType === 'moderated_caucus') return `on ${input.topic}`;
  if (input.motionType === 'unmoderated_caucus') return `on ${input.purpose}`;
  if (input.motionType === 'consultation_of_whole') return `on ${input.topic}`;
  return '';
}

/** Public event text for a submitted/rejected motion (§ public event text matches type). */
export function motionEventText(delegateCountry: string, input: MotionInput, valid: boolean): string {
  if (!valid) return `The Chair rules ${delegateCountry}'s motion out of order.`;
  const subject = motionSubject(input);
  return `${delegateCountry} moves for ${MOTION_LABEL[input.motionType]}${subject ? ` ${subject}` : ''}.`;
}

/** Precedence policy (§ Phase 2): scenario-configurable; defaults below. */
export interface MotionPrecedenceRule {
  motionType: MotionType;
  priority: number;
  tieBreak: 'longer_duration' | 'shorter_duration' | 'submission_order' | 'deterministic_draw';
}
export const DEFAULT_PRECEDENCE: MotionPrecedenceRule[] = [
  { motionType: 'present_draft_resolution', priority: 400, tieBreak: 'submission_order' },
  { motionType: 'consultation_of_whole', priority: 300, tieBreak: 'longer_duration' },
  { motionType: 'moderated_caucus', priority: 200, tieBreak: 'longer_duration' },
  { motionType: 'unmoderated_caucus', priority: 100, tieBreak: 'longer_duration' },
];

export function precedenceFor(motionType: MotionType, precedence: MotionPrecedenceRule[]): MotionPrecedenceRule {
  return precedence.find((rule) => rule.motionType === motionType) ?? { motionType, priority: 0, tieBreak: 'submission_order' };
}

function durationKey(motion: MotionView, tieBreak: MotionPrecedenceRule['tieBreak']): number {
  switch (tieBreak) {
    case 'longer_duration': return motion.payload.motionType === 'present_draft_resolution' ? 0 : 'totalDurationSeconds' in motion.payload ? motion.payload.totalDurationSeconds : 0;
    case 'shorter_duration': return motion.payload.motionType === 'present_draft_resolution' ? 0 : 'totalDurationSeconds' in motion.payload ? -motion.payload.totalDurationSeconds : 0;
    case 'submission_order': return motion.createdStepSeq;
    case 'deterministic_draw': return 0;
  }
}

export interface MotionOrderResult {
  orderedIds: string[];
  /** Tie-break draw among the leading precedence group, when one fired. */
  draw: { candidates: string[]; seed: string; result: string } | null;
}

/**
 * Deterministic procedural ordering: precedence priority desc, then the
 * per-rule duration key, then submission order. Rows equal on
 * (priority, duration key) resolve by deterministic draw.
 */
export function orderMotions(runSeed: string, stepSeq: number, motions: MotionView[], precedence: MotionPrecedenceRule[] = DEFAULT_PRECEDENCE): MotionOrderResult {
  const ranked = motions
    .map((motion) => {
      const rule = precedenceFor(motion.motionType, precedence);
      return { motion, priority: rule.priority, key: durationKey(motion, rule.tieBreak), submission: motion.createdStepSeq, tieBreak: rule.tieBreak };
    })
    .sort((a, b) => b.priority - a.priority || b.key - a.key || a.submission - b.submission);
  const orderedIds: string[] = [];
  let draw: MotionOrderResult['draw'] = null;
  let index = 0;
  while (index < ranked.length) {
    const group = [ranked[index]!];
    while (index + 1 < ranked.length && ranked[index + 1]!.priority === ranked[index]!.priority && ranked[index + 1]!.key === ranked[index]!.key && ranked[index + 1]!.tieBreak === ranked[index]!.tieBreak && ranked[index + 1]!.tieBreak !== 'submission_order') {
      group.push(ranked[index + 1]!);
      index += 1;
    }
    index += 1;
    if (group.length === 1) {
      orderedIds.push(group[0]!.motion.id);
      continue;
    }
    const pick = deterministicPick(runSeed, 'motion_order_tie_break', stepSeq, group.map((item) => item.motion.id));
    draw = { candidates: group.map((item) => item.motion.id), seed: pick.seed, result: pick.result };
    orderedIds.push(pick.result, ...group.map((item) => item.motion.id).filter((id) => id !== pick.result));
  }
  return { orderedIds, draw };
}

/** Canonical payload hash for a motion (audit-contract form). */
export function motionPayloadHash(payload: MotionInput): string {
  return sha256Canonical(payload);
}
