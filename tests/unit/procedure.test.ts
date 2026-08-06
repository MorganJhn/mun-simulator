/**
 * Unit tests for the generic motion system (phase 2): the TypeBox schema
 * validates every variant, the validator registry enforces per-type bounds,
 * precedence ordering is deterministic, and tie-break records reproduce.
 */
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { MotionInputSchema } from '../../packages/contracts/src/index.js';
import {
  DEFAULT_PRECEDENCE,
  orderMotions,
  validateMotion,
  type MotionValidationContext,
} from '../../packages/domain/src/motions.js';
import { DEFAULT_PROCEDURE_CONFIGURATION } from '../../packages/domain/src/motions.js';
import type { MotionInput, MotionView } from '../../packages/contracts/src/index.js';

const CONTEXT: MotionValidationContext = {
  allowedMotionTypes: new Set(['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution']),
  activeSessionId: null,
  approvedDraftResolutionIds: new Set(['res_approved']),
  implementedSessionKinds: new Set(['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'draft_resolution_presentation']),
  configuration: DEFAULT_PROCEDURE_CONFIGURATION,
};

function motionView(id: string, motionType: MotionInput['motionType'], payload: MotionInput, createdStepSeq = 2): MotionView {
  return {
    id,
    runId: 'run_test',
    proposerDelegateId: 'del_1',
    motionType,
    payload,
    payloadHash: 'h',
    validity: 'valid',
    rulingCode: null,
    rulingSummary: null,
    createdStepSeq,
    createdAt: '2024-01-01T00:00:00.000Z',
  };
}

describe('motion schema (TypeBox)', () => {
  it('validates each of the four variants', () => {
    const samples = [
      { motion_type: 'moderated_caucus', topic: 'Verification', total_duration_seconds: 300, speaker_time_seconds: 60 },
      { motion_type: 'unmoderated_caucus', purpose: 'Drafting', total_duration_seconds: 600 },
      { motion_type: 'consultation_of_whole', topic: 'Agenda item', total_duration_seconds: 900, turn_duration_seconds: 120 },
      { motion_type: 'present_draft_resolution', draft_resolution_id: 'res_approved' },
    ] as const;
    for (const sample of samples) expect(Value.Check(MotionInputSchema, sample)).toBe(true);
  });

  it('rejects unknown motion types and cross-type fields', () => {
    expect(Value.Check(MotionInputSchema, { motion_type: 'special_session' })).toBe(false);
    expect(Value.Check(MotionInputSchema, { motion_type: 'moderated_caucus', purpose: 'x', total_duration_seconds: 300, speaker_time_seconds: 60 })).toBe(false);
    expect(Value.Check(MotionInputSchema, { motion_type: 'unmoderated_caucus', purpose: 'x', total_duration_seconds: 10 })).toBe(false);
  });
});

describe('motion validators', () => {
  it('accepts each valid input inside the configured bounds', () => {
    expect(validateMotion({ motionType: 'moderated_caucus', topic: 'Verification in outer space', totalDurationSeconds: 300, speakerTimeSeconds: 60 }, CONTEXT)).toEqual({ valid: true, normalized: { motionType: 'moderated_caucus', topic: 'Verification in outer space', totalDurationSeconds: 300, speakerTimeSeconds: 60 } });
    expect(validateMotion({ motionType: 'unmoderated_caucus', purpose: 'Informal drafting', totalDurationSeconds: 600 }, CONTEXT)).toMatchObject({ valid: true });
    expect(validateMotion({ motionType: 'consultation_of_whole', topic: 'Agenda item', totalDurationSeconds: 900, turnDurationSeconds: 120 }, CONTEXT)).toMatchObject({ valid: true });
    expect(validateMotion({ motionType: 'present_draft_resolution', draftResolutionId: 'res_approved' }, CONTEXT)).toMatchObject({ valid: true });
  });

  it('rejects out-of-bounds durations and speaker/turn times', () => {
    expect(validateMotion({ motionType: 'moderated_caucus', topic: 'T', totalDurationSeconds: 179, speakerTimeSeconds: 60 }, CONTEXT)).toMatchObject({ valid: false, code: 'invalid_duration' });
    expect(validateMotion({ motionType: 'moderated_caucus', topic: 'T', totalDurationSeconds: 300, speakerTimeSeconds: 44 }, CONTEXT)).toMatchObject({ valid: false, code: 'invalid_turn_duration' });
    expect(validateMotion({ motionType: 'unmoderated_caucus', purpose: 'P', totalDurationSeconds: 1801 }, CONTEXT)).toMatchObject({ valid: false, code: 'invalid_duration' });
    expect(validateMotion({ motionType: 'consultation_of_whole', topic: 'T', totalDurationSeconds: 900, turnDurationSeconds: 181 }, CONTEXT)).toMatchObject({ valid: false, code: 'invalid_turn_duration' });
  });

  it('rejects moderated motions with too few complete speaking slots', () => {
    expect(validateMotion({ motionType: 'moderated_caucus', topic: 'T', totalDurationSeconds: 180, speakerTimeSeconds: 90 }, CONTEXT)).toMatchObject({ valid: false, code: 'insufficient_complete_turns' });
  });

  it('rejects an unapproved draft resolution', () => {
    expect(validateMotion({ motionType: 'present_draft_resolution', draftResolutionId: 'res_not_approved' }, CONTEXT)).toMatchObject({ valid: false, code: 'document_not_approved' });
  });

  it('rejects motion types not permitted by the scenario and motions while a session is active', () => {
    const restricted = { ...CONTEXT, allowedMotionTypes: new Set(['moderated_caucus' as const]) };
    expect(validateMotion({ motionType: 'unmoderated_caucus', purpose: 'P', totalDurationSeconds: 600 }, restricted)).toMatchObject({ valid: false, code: 'motion_not_allowed' });
    expect(validateMotion({ motionType: 'moderated_caucus', topic: 'T', totalDurationSeconds: 300, speakerTimeSeconds: 60 }, { ...CONTEXT, activeSessionId: 'run_ses_000001' })).toMatchObject({ valid: false, code: 'motion_out_of_order' });
  });

  it('§remediation: a valid motion for an unimplemented session kind is a Chair ruling, not an engine failure', () => {
    const restricted = { ...CONTEXT, implementedSessionKinds: new Set(['moderated_caucus' as const]) };
    expect(validateMotion({ motionType: 'unmoderated_caucus', purpose: 'P', totalDurationSeconds: 600 }, restricted)).toMatchObject({ valid: false, code: 'session_kind_not_implemented', message: 'This session type is not available in the current implementation phase.' });
    expect(validateMotion({ motionType: 'consultation_of_whole', topic: 'T', totalDurationSeconds: 600, turnDurationSeconds: 60 }, restricted)).toMatchObject({ valid: false, code: 'session_kind_not_implemented' });
    expect(validateMotion({ motionType: 'present_draft_resolution', draftResolutionId: 'res_approved' }, restricted)).toMatchObject({ valid: false, code: 'session_kind_not_implemented' });
    expect(validateMotion({ motionType: 'moderated_caucus', topic: 'T', totalDurationSeconds: 300, speakerTimeSeconds: 60 }, restricted)).toMatchObject({ valid: true });
  });

  it('§remediation: the document prerequisite precedes the capability check', () => {
    const restricted = { ...CONTEXT, implementedSessionKinds: new Set([]) };
    expect(validateMotion({ motionType: 'present_draft_resolution', draftResolutionId: 'res_missing' }, restricted)).toMatchObject({ valid: false, code: 'document_not_approved' });
    expect(validateMotion({ motionType: 'present_draft_resolution', draftResolutionId: 'res_approved' }, restricted)).toMatchObject({ valid: false, code: 'session_kind_not_implemented' });
  });

  it('§remediation: scenario permission precedes the capability check', () => {
    const restricted = { ...CONTEXT, allowedMotionTypes: new Set(['moderated_caucus' as const]), implementedSessionKinds: new Set(['unmoderated_caucus' as const]) };
    expect(validateMotion({ motionType: 'unmoderated_caucus', purpose: 'P', totalDurationSeconds: 600 }, restricted)).toMatchObject({ valid: false, code: 'motion_not_allowed' });
  });
});

describe('motion precedence ordering', () => {
  const cotw = motionView('m_cotw', 'consultation_of_whole', { motionType: 'consultation_of_whole', topic: 'COTW', totalDurationSeconds: 600, turnDurationSeconds: 90 }, 2);
  const mod = motionView('m_mod', 'moderated_caucus', { motionType: 'moderated_caucus', topic: 'Mod', totalDurationSeconds: 600, speakerTimeSeconds: 60 }, 3);
  const unmod = motionView('m_unmod', 'unmoderated_caucus', { motionType: 'unmoderated_caucus', purpose: 'Unmod', totalDurationSeconds: 600 }, 4);

  it('orders by precedence priority first, then longer duration', () => {
    const { orderedIds, draw } = orderMotions('seed', 5, [mod, unmod, cotw], DEFAULT_PRECEDENCE);
    expect(orderedIds).toEqual(['m_cotw', 'm_mod', 'm_unmod']);
    expect(draw).toBeNull();
  });

  it('breaks equal-priority equal-duration ties with a deterministic draw', () => {
    const first = orderMotions('seed', 5, [mod, { ...mod, id: 'm_mod2', proposerDelegateId: 'del_2' }], DEFAULT_PRECEDENCE);
    expect(first.draw).not.toBeNull();
    expect(first.orderedIds).toHaveLength(2);
    const second = orderMotions('seed', 5, [mod, { ...mod, id: 'm_mod2', proposerDelegateId: 'del_2' }], DEFAULT_PRECEDENCE);
    expect(second).toEqual(first);
    // The drawn winner leads; the runner-up follows in submission order.
    expect(first.orderedIds[0]).toBe(first.draw!.result);
    expect(first.orderedIds.filter((id) => id !== first.draw!.result)).toEqual(['m_mod2']);
  });
});
