import { Type } from '@sinclair/typebox';

import { OpaqueId } from './api.js';

import { MOTION_TYPE_VALUES } from './enums.js';
import type { MotionType } from './enums.js';
export type { MotionType } from './enums.js';
export type MotionInput =
  | { motionType: 'moderated_caucus'; topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }
  | { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }
  | { motionType: 'consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }
  | { motionType: 'present_draft_resolution'; draftResolutionId: string };
/** Typed motion view returned by the repository and the v2 motions API. */
export interface MotionView {
  id: string;
  runId: string;
  proposerDelegateId: string;
  motionType: MotionType;
  payload: MotionInput;
  payloadHash: string;
  validity: 'valid' | 'invalid' | 'withdrawn';
  rulingCode: string | null;
  rulingSummary: string | null;
  createdStepSeq: number;
  createdAt: string;
}

// §audit WEB-05: the motion_type discriminators derive from the canonical
// MOTION_TYPE_VALUES — the same array the human participation forms render.
export const MotionInputSchema = Type.Union([
  Type.Object({ motion_type: Type.Literal(MOTION_TYPE_VALUES[0]!), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1200 }), speaker_time_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motion_type: Type.Literal(MOTION_TYPE_VALUES[1]!), purpose: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }) }, { additionalProperties: false }),
  Type.Object({ motion_type: Type.Literal(MOTION_TYPE_VALUES[2]!), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }), turn_duration_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motion_type: Type.Literal(MOTION_TYPE_VALUES[3]!), draft_resolution_id: OpaqueId() }, { additionalProperties: false }),
]);
/** §Phase-4: JSON wire form of the CAMELCASE domain MotionInput used by
 * mock scripting (the run-config script is NOT the raise_motion tool
 * contract, which stays snake_case). */
export const MockScriptingMotionSchema = Type.Union([
  Type.Object({ motionType: Type.Literal('moderated_caucus'), topic: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 1200 }), speakerTimeSeconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motionType: Type.Literal('unmoderated_caucus'), purpose: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 1800 }) }, { additionalProperties: false }),
  Type.Object({ motionType: Type.Literal('consultation_of_whole'), topic: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 1800 }), turnDurationSeconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motionType: Type.Literal('present_draft_resolution'), draftResolutionId: OpaqueId() }, { additionalProperties: false }),
]);
