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

  it('§budget-precision: decides on the raw ratio, never a rounded percent', () => {
    // Budget 1003 makes every boundary land on a non-round percentage, so
    // these would misfire under a Math.round(usedPct) implementation:
    // 702/1003 = 69.99% used -> old code rounded to 70 and announced.
    expect(budgetReminderPercentRemaining(702, 1003, 0)).toEqual([]);
    expect(budgetReminderPercentRemaining(703, 1003, 0)).toEqual([30]);
    // 902/1003 = 89.93% used -> the 90% threshold is NOT crossed; only 70%
    // is (old code rounded to 90 and announced both).
    expect(budgetReminderPercentRemaining(902, 1003, 0)).toEqual([30]);
    expect(budgetReminderPercentRemaining(903, 1003, 0)).toEqual([30, 10]);
    // 952/1003 = 94.92% used -> the 95% threshold is NOT crossed (old code
    // rounded to 95 and announced all three).
    expect(budgetReminderPercentRemaining(952, 1003, 0)).toEqual([30, 10]);
    expect(budgetReminderPercentRemaining(953, 1003, 0)).toEqual([30, 10, 5]);
  });

  it('§budget-precision: exact raw-ratio boundaries at each threshold fire; one below does not', () => {
    expect(budgetReminderPercentRemaining(1399, 2000, 0)).toEqual([]); // 69.95% used
    expect(budgetReminderPercentRemaining(1400, 2000, 0)).toEqual([30]); // exactly 70%
    expect(budgetReminderPercentRemaining(1799, 2000, 1)).toEqual([]); // 89.95%
    expect(budgetReminderPercentRemaining(1800, 2000, 1)).toEqual([10]); // exactly 90%
    expect(budgetReminderPercentRemaining(1899, 2000, 2)).toEqual([]); // 94.95%
    expect(budgetReminderPercentRemaining(1900, 2000, 2)).toEqual([5]); // exactly 95%
  });
});