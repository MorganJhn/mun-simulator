import { describe, expect, it } from 'vitest';
import { GslService } from '../../packages/application/src/gsl-service.js';
import type { HarnessDatabase } from '../../packages/persistence/src/index.js';

describe('gsl threshold with 0 approved', () => {
  it('percent mode with 0 approved uses roster length not 0', () => {
    const runId = 'run_gsl_test';
    const mockStore = {
      scenario: () => ({ procedure: { gsl: { mode: 'percent', percent: 50 } } }),
      delegates: () => [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }, { id: 'd4' }],
      gsl: {
        getQueue: () => ({ id: 'q1' }),
        listEntries: () => [],
        createQueue: () => 'q1',
      },
      getRun: () => ({ stepSeq: 0 }),
      db: { prepare: () => ({ get: () => undefined }) },
    } as unknown as HarnessDatabase;
    const svc = new GslService(mockStore);
    const threshold = svc.thresholdFor(runId, 'instance1');
    expect(threshold).toBe(2);
    expect(threshold).toBeGreaterThan(0);
  });

  it('fixed mode with minSpeakers enforces at least 1', () => {
    const mockStore = {
      scenario: () => ({ procedure: { gsl: { mode: 'fixed', fixed: 0 } } }),
      delegates: () => [{ id: 'd1' }],
      gsl: {
        getQueue: () => ({ id: 'q1' }),
        listEntries: () => [],
      },
      getRun: () => ({ stepSeq: 0 }),
      db: { prepare: () => ({ get: () => undefined }) },
    } as unknown as HarnessDatabase;
    const svc = new GslService(mockStore);
    const threshold = svc.thresholdFor('run1', 'inst1');
    expect(threshold).toBeGreaterThanOrEqual(1);
  });

  it('fixed threshold larger than the roster clamps to the roster', () => {
    const mockStore = {
      scenario: () => ({ procedure: { gsl: { mode: 'fixed', fixed: 5 } } }),
      delegates: () => [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }],
      gsl: {
        getQueue: () => ({ id: 'q1' }),
        listEntries: () => [],
      },
      getRun: () => ({ stepSeq: 0 }),
      db: { prepare: () => ({ get: () => undefined }) },
    } as unknown as HarnessDatabase;
    const svc = new GslService(mockStore);
    expect(svc.thresholdFor('run1', 'inst1')).toBe(3);
  });
});
