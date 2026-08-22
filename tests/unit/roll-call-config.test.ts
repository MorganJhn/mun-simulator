import { normalizeScenario } from '../../packages/scenario/src/index.js';
import { describe, expect, it } from 'vitest';
describe('rollCall defaults', () => {
  it('injects default attendanceTypes when missing', () => {
    const s = normalizeScenario({} as any);
    expect(s.procedure.rollCall.attendanceTypes.map((t: any) => t.id)).toEqual(['present', 'present_and_voting']);
    expect(s.procedure.gsl.mode).toBe('fixed');
  });
});
