import { describe, expect, it } from 'vitest';
import { validateMotion } from '../../packages/domain/src/procedure.js';

describe('moderated caucus motions', () => {
  it('accepts a three-slot motion inside the scenario bounds', () => {
    expect(validateMotion({
      motionType: 'moderated_caucus',
      topic: 'Verification in outer space',
      totalDurationSeconds: 300,
      speakerTimeSeconds: 60
    })).toEqual({ valid: true });
  });

  it('rejects a motion with fewer than three complete speaking slots', () => {
    expect(validateMotion({
      motionType: 'moderated_caucus',
      topic: 'Verification in outer space',
      totalDurationSeconds: 180,
      speakerTimeSeconds: 90
    })).toMatchObject({ valid: false, code: 'procedure_invalid' });
  });
});
