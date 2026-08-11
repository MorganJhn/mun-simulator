/**
 * §revision 2.0 E: the paging-budget override policy.
 *
 * Production paging budgets are NOT user-scalable: the localStorage
 * overrides (`munStreamPageSize`, `munMaxRetainedOlderPages`) are honored
 * ONLY in test builds (vitest MODE=test / VITE_E2E=1 e2e build), and even
 * there they are CLAMPED DOWNWARD. Every browser state satisfies:
 *
 *   effective page size      <= production page size
 *   effective retained pages <= production retained pages
 *
 * Tests may scale limits down. They may never scale them up.
 */
import { describe, expect, it } from 'vitest';
import { resolveScaledConstant, STREAM_PAGE_SIZE, MAX_RETAINED_OLDER_PAGES } from '../../apps/web/src/api/query-keys.js';

const PAGE = 200;
const RETAINED = 12;

describe('paging budget override policy (§revision 2.0 E)', () => {
  it('missing override -> production default', () => {
    expect(resolveScaledConstant(null, PAGE, true)).toBe(PAGE);
    expect(resolveScaledConstant(null, RETAINED, true)).toBe(RETAINED);
  });

  it('invalid override -> production default', () => {
    for (const raw of ['abc', 'NaN', '', '  ', '1e', '--3']) {
      expect(resolveScaledConstant(raw, PAGE, true)).toBe(PAGE);
    }
  });

  it('negative override -> production default', () => {
    expect(resolveScaledConstant('-1', PAGE, true)).toBe(PAGE);
    expect(resolveScaledConstant('-999', RETAINED, true)).toBe(RETAINED);
  });

  it('zero override -> production default', () => {
    expect(resolveScaledConstant('0', PAGE, true)).toBe(PAGE);
    expect(resolveScaledConstant('0', RETAINED, true)).toBe(RETAINED);
  });

  it('smaller override -> accepted in test mode', () => {
    expect(resolveScaledConstant('50', PAGE, true)).toBe(50);
    expect(resolveScaledConstant('3', RETAINED, true)).toBe(3);
    // Fractions are floored (a 12.9-page budget is 12 pages, never 13).
    expect(resolveScaledConstant('12.9', RETAINED, true)).toBe(12);
  });

  it('larger override -> clamped to the production default', () => {
    expect(resolveScaledConstant('1000', PAGE, true)).toBe(PAGE);
    expect(resolveScaledConstant('40', RETAINED, true)).toBe(RETAINED);
  });

  it('extremely large override cannot raise the memory bound', () => {
    expect(resolveScaledConstant('99999999999999999999', PAGE, true)).toBe(PAGE);
    expect(resolveScaledConstant(String(Number.MAX_SAFE_INTEGER), RETAINED, true)).toBe(RETAINED);
    expect(resolveScaledConstant('1e308', RETAINED, true)).toBe(RETAINED);
  });

  it('production mode ignores the localStorage override entirely', () => {
    // allowScaling=false models the production build (no VITE_E2E define,
    // MODE=production): every value, valid or not, resolves to the default.
    expect(resolveScaledConstant('50', PAGE, false)).toBe(PAGE);
    expect(resolveScaledConstant('1000', PAGE, false)).toBe(PAGE);
    expect(resolveScaledConstant('1', RETAINED, false)).toBe(RETAINED);
    expect(resolveScaledConstant(null, RETAINED, false)).toBe(RETAINED);
    expect(resolveScaledConstant('garbage', PAGE, false)).toBe(PAGE);
  });

  it('module defaults remain the production budgets in every environment', () => {
    // Under vitest MODE=test the module constant honors (clamped) overrides,
    // but with no override present the exported constants ARE the production
    // budgets — the gate never sees a weakened default.
    expect(STREAM_PAGE_SIZE).toBe(PAGE);
    expect(MAX_RETAINED_OLDER_PAGES).toBe(RETAINED);
  });
});
