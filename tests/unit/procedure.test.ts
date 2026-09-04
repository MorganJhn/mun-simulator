/**
 * Unit tests for the generic motion system (phase 2): the TypeBox schema
 * validates every variant, the validator registry enforces per-type bounds,
 * precedence ordering is deterministic, and tie-break records reproduce.
 */
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  DEFAULT_PRECEDENCE,
  DEFAULT_PROCEDURE_CONFIGURATION,
  orderMotions,
  validateMotion,
  type MotionValidationContext,
} from '../../packages/domain/src/motions.js';
import { DEFAULT_MAJORTIES, thresholdYes } from '../../packages/domain/src/procedure.js';
import { MotionInputSchema, type MotionInput, type MotionView } from '../../packages/contracts/src/index.js';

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

describe('motion precedence ordering (§remediation Part V)', () => {
  const cotw = motionView('m_cotw', 'consultation_of_whole', { motionType: 'consultation_of_whole', topic: 'COTW', totalDurationSeconds: 600, turnDurationSeconds: 90 }, 2);
  const mod = motionView('m_mod', 'moderated_caucus', { motionType: 'moderated_caucus', topic: 'Mod', totalDurationSeconds: 600, speakerTimeSeconds: 60 }, 3);
  const unmod = motionView('m_unmod', 'unmoderated_caucus', { motionType: 'unmoderated_caucus', purpose: 'Unmod', totalDurationSeconds: 600 }, 4);
  const ordinalMod = (n: number, duration = 600): MotionView => motionView(`mot_run_test_0000000002_${String(n).padStart(6, '0')}`, 'moderated_caucus', { motionType: 'moderated_caucus', topic: `T${n}`, totalDurationSeconds: duration, speakerTimeSeconds: 60 }, 2);
  const drawRule = (motionType: MotionInput['motionType'], priority = 200): import('../../packages/domain/src/motions.js').MotionPrecedenceRule => ({ motionType, priority, tieBreak: 'deterministic_draw' });

  it('orders by precedence priority first, then longer duration', () => {
    const { orderedIds, draws } = orderMotions('seed', 5, [mod, unmod, cotw], DEFAULT_PRECEDENCE);
    expect(orderedIds).toEqual(['m_cotw', 'm_mod', 'm_unmod']);
    expect(draws).toEqual([]);
  });

  it('orders shorter_duration with the smaller duration first', () => {
    const precedence = [{ motionType: 'moderated_caucus' as const, priority: 200, tieBreak: 'shorter_duration' as const }];
    const { orderedIds, draws } = orderMotions('seed', 5, [ordinalMod(1, 600), ordinalMod(2, 300)], precedence);
    expect(orderedIds).toEqual([`mot_run_test_0000000002_000002`, `mot_run_test_0000000002_000001`]);
    expect(draws).toEqual([]);
  });

  it('resolves an equal-duration tie by submission order — never a silent draw', () => {
    const { orderedIds, draws } = orderMotions('seed', 5, [ordinalMod(2), ordinalMod(1)], DEFAULT_PRECEDENCE);
    expect(draws).toEqual([]);
    expect(orderedIds).toEqual([`mot_run_test_0000000002_000001`, `mot_run_test_0000000002_000002`]);
  });

  it('honors an explicit submission_order policy', () => {
    const precedence = [{ motionType: 'moderated_caucus' as const, priority: 200, tieBreak: 'submission_order' as const }];
    const { orderedIds, draws } = orderMotions('seed', 5, [ordinalMod(3, 30), ordinalMod(1, 600), ordinalMod(2, 300)], precedence);
    expect(orderedIds).toEqual([`mot_run_test_0000000002_000001`, `mot_run_test_0000000002_000002`, `mot_run_test_0000000002_000003`]);
    expect(draws).toEqual([]);
  });

  it('a deterministic-draw group produces a complete order with one draw per pick', () => {
    const precedence = [drawRule('moderated_caucus')];
    const motions = [ordinalMod(1), ordinalMod(2), ordinalMod(3)];
    const { orderedIds, draws } = orderMotions('seed', 5, motions, precedence);
    expect(draws).toHaveLength(2); // final remaining candidate needs no draw
    expect(orderedIds).toHaveLength(3);
    expect(new Set(orderedIds)).toEqual(new Set(motions.map((m) => m.id)));
    // The picks are applied to the shrinking remaining list in order.
    expect(orderedIds[0]).toBe(draws[0]!.result);
    expect(orderedIds[1]).toBe(draws[1]!.result);
    const leftover = motions.map((m) => m.id).filter((id) => id !== draws[0]!.result && id !== draws[1]!.result);
    expect(orderedIds[2]).toBe(leftover[0]);
    expect(draws[0]).toMatchObject({ groupOrdinal: 1, pickOrdinal: 1 });
    expect(draws[1]).toMatchObject({ groupOrdinal: 1, pickOrdinal: 2 });
  });

  it('persists the shrinking eligible candidate set for each pick', () => {
    const precedence = [drawRule('moderated_caucus')];
    const motions = [ordinalMod(1), ordinalMod(2), ordinalMod(3)];
    const { draws } = orderMotions('seed', 5, motions, precedence);
    const fullGroup = motions.map((m) => m.id);
    expect(draws).toHaveLength(2);
    // First pick draws from the full group; the second pick's candidate set
    // is the full group minus the first pick's result — never a stale copy.
    expect(draws[0]!.candidates).toEqual(fullGroup);
    expect(draws[1]!.candidates).toEqual(fullGroup.filter((id) => id !== draws[0]!.result));
  });

  it('draws multiple tie groups independently without overwriting prior draws', () => {
    // Two independent tie groups: moderated (priority 200) and unmoderated
    // (priority 100), each with two equal-duration draw candidates.
    const precedence = [drawRule('moderated_caucus', 200), drawRule('unmoderated_caucus', 100)];
    const modA = ordinalMod(1, 600);
    const modB = ordinalMod(2, 600);
    const unmodA = motionView('mot_run_test_0000000002_000101', 'unmoderated_caucus', { motionType: 'unmoderated_caucus', purpose: 'A', totalDurationSeconds: 600 }, 2);
    const unmodB = motionView('mot_run_test_0000000002_000102', 'unmoderated_caucus', { motionType: 'unmoderated_caucus', purpose: 'B', totalDurationSeconds: 600 }, 2);
    const { orderedIds, draws } = orderMotions('seed', 5, [modA, modB, unmodA, unmodB], precedence);
    expect(draws).toHaveLength(2);
    expect(draws[0]).toMatchObject({ groupOrdinal: 1, pickOrdinal: 1, candidates: [modA.id, modB.id] });
    expect(draws[1]).toMatchObject({ groupOrdinal: 2, pickOrdinal: 1, candidates: [unmodA.id, unmodB.id] });
    // Each group's permutation is self-contained and order-preserving.
    expect(new Set(orderedIds.slice(0, 2))).toEqual(new Set([modA.id, modB.id]));
    expect(new Set(orderedIds.slice(2, 4))).toEqual(new Set([unmodA.id, unmodB.id]));
    expect(draws[0]!.seed).not.toBe(draws[1]!.seed);
  });

  it('identical replay inputs produce identical order and draw rows', () => {
    const precedence = [drawRule('moderated_caucus')];
    const motions = [ordinalMod(1), ordinalMod(2), ordinalMod(3)];
    const first = orderMotions('seed', 5, motions, precedence);
    const second = orderMotions('seed', 5, motions, precedence);
    expect(second).toEqual(first);
  });
});

describe('majority rules (RoP config)', () => {
  it('defaults reproduce the current hardcoded thresholds', () => {
    expect(thresholdYes(DEFAULT_MAJORTIES.quorum, { present: 19, roster: 20 })).toBe(10);
    expect(thresholdYes(DEFAULT_MAJORTIES.proceduralMotion, { present: 19, roster: 20 })).toBe(10);
    expect(DEFAULT_MAJORTIES.substantiveVote).toEqual({ mode: 'majority_of_votes_cast', requireNoVeto: true });
    expect(DEFAULT_MAJORTIES.gslEmptyRoundsBeforeFloor).toBe(2);
  });
  it('supports the RoP variants conferences actually adopt', () => {
    expect(thresholdYes({ mode: 'two_thirds' }, { present: 19, roster: 20 })).toBe(13);
    expect(thresholdYes({ mode: 'absolute_majority' }, { present: 10, roster: 30 })).toBe(16);
    expect(thresholdYes({ mode: 'unanimous' }, { present: 19, roster: 20 })).toBe(19);
    expect(thresholdYes({ mode: 'fixed', fixed: 9 }, { present: 19, roster: 20 })).toBe(9);
  });
  it('invalid modes are rejected, never silently defaulted', () => {
    expect(() => thresholdYes({ mode: 'plurality' as never }, { present: 19, roster: 20 })).toThrow();
  });
});
