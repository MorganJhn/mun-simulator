import { describe, expect, it } from 'vitest';
import { votingGateView } from '../../apps/web/src/components/workspace/journey-voting-gate.js';

describe('votingGateView', () => {
  it('offers an explicit no-vote conclusion when no approved draft resolution exists', () => {
    expect(votingGateView(0)).toEqual({
      title: 'No eligible draft resolutions',
      detail: 'No approved draft resolution was submitted before the deadline, so there is no voting slate to lock.',
      completionLabel: 'Complete without substantive vote',
    });
  });

  it('keeps the regular voting-slate instruction when eligible documents exist', () => {
    expect(votingGateView(2)).toEqual({
      title: 'Select the voting slate',
      detail: 'Only approved draft resolutions are eligible.',
      completionLabel: null,
    });
  });
});
