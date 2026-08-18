import { describe, expect, it } from 'vitest';
import { budgetReminderPercentRemaining } from '../../packages/application/src/execution/budget-reminder.js';

describe('budgetReminderPercentRemaining', () => {
  it('announces nothing below the first threshold', () => {
    expect(budgetReminderPercentRemaining(0, 48000, 0)).toEqual([]);
    expect(budgetReminderPercentRemaining(33000, 48000, 0)).toEqual([]); // 68.75% used
  });

  it('announces 30% remaining at the 70%-used threshold, once', () => {
    expect(budgetReminderPercentRemaining(33600, 48000, 0)).toEqual([30]); // exactly 70% used
    expect(budgetReminderPercentRemaining(33601, 48000, 0)).toEqual([30]); // 70.002% used
    expect(budgetReminderPercentRemaining(40000, 48000, 1)).toEqual([]); // already announced
  });

  it('announces thresholds in order', () => {
    expect(budgetReminderPercentRemaining(43200, 48000, 0)).toEqual([30, 10]); // 90%
    expect(budgetReminderPercentRemaining(43200, 48000, 1)).toEqual([10]);
    expect(budgetReminderPercentRemaining(45601, 48000, 0)).toEqual([30, 10, 5]); // 95.002%
    expect(budgetReminderPercentRemaining(45601, 48000, 2)).toEqual([5]);
  });

  it('stops once all thresholds are announced', () => {
    expect(budgetReminderPercentRemaining(47000, 48000, 3)).toEqual([]);
  });

  it('guards degenerate inputs', () => {
    expect(budgetReminderPercentRemaining(-1, 48000, 0)).toEqual([]);
    expect(budgetReminderPercentRemaining(1000, 0, 0)).toEqual([]);
    expect(budgetReminderPercentRemaining(1000, -48000, 0)).toEqual([]);
    expect(budgetReminderPercentRemaining(1000, NaN, 0)).toEqual([]);
    expect(budgetReminderPercentRemaining(1000, 48000, -1)).toEqual([]);
  });
});