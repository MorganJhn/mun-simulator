// Preparation budget reminders: notify the delegate as its generated-token
// budget approaches exhaustion. Thresholds are on PERCENT USED; reminders
// announce PERCENT REMAINING (30% / 10% / 5%).
export const BUDGET_THRESHOLDS_PERCENT_USED = [70, 90, 95] as const;

/**
 * Percent-remaining values still owed to the delegate, in ascending urgency
 * order (30 → 10 → 5). `announcedCount` is how many reminders this delegate
 * already received; reminders are monotonic, so the next one owed is simply
 * the next threshold that has been crossed. Returns [] when none.
 */
export function budgetReminderPercentRemaining(usedTokens: number, budget: number, announcedCount: number): number[] {
  if (budget <= 0 || !Number.isFinite(budget) || usedTokens < 0 || announcedCount < 0) return [];
  // §budget-precision: decide on the RAW ratio with integer arithmetic
  // (usedTokens*100 vs threshold*budget), never on a rounded percent, so a
  // 69.5%-used run cannot fire the 70% reminder and a 70.0%-used run always
  // does. Rounding is display-only, downstream.
  const owed: number[] = [];
  for (let i = announcedCount; i < BUDGET_THRESHOLDS_PERCENT_USED.length; i += 1) {
    const threshold = BUDGET_THRESHOLDS_PERCENT_USED[i];
    if (threshold === undefined) break; // noUncheckedIndexedAccess guard
    if (usedTokens * 100 >= threshold * budget) owed.push(100 - threshold);
    else break; // thresholds ascend; nothing further can be crossed
  }
  return owed;
}