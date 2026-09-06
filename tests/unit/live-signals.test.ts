/**
 * §corrective S7: live-signal invalidation coverage.
 *
 * The control query must be refreshed by every signal whose event can
 * change blocking/control state — a 1.5s refetch poll is not the only
 * refresh path. The table is also complete: every LiveSignal maps to an
 * invalidation list.
 */
import { describe, expect, it } from 'vitest';
import { INVALIDATIONS } from '../../apps/web/src/api/live-signals.js';
import { workspaceKeys } from '../../apps/web/src/api/query-keys.js';
import type { LiveSignal } from '../../apps/web/src/types.js';

const ALL_SIGNALS: LiveSignal[] = [
  'activity.updated',
  'trace.updated',
  'step.committed',
  'run.status_changed',
  'run.control_updated',
  'participation.updated',
  'document.updated',
  'chair.capabilities_changed',
  'motion.updated',
  'session.updated',
];

function keysFor(signal: LiveSignal): string[] {
  return (INVALIDATIONS[signal]?.('run_test') ?? []).map((key) => JSON.stringify(key));
}

describe('live-signal invalidations (§corrective S7)', () => {
  it('covers every live signal with an invalidation list', () => {
    for (const signal of ALL_SIGNALS) {
      expect(INVALIDATIONS[signal], `missing invalidation for ${signal}`).toBeDefined();
    }
  });

  it('run.control_updated invalidates the control query itself', () => {
    const keys = keysFor('run.control_updated');
    expect(keys).toContain(JSON.stringify(workspaceKeys.control('run_test')));
    expect(keys).toContain(JSON.stringify(['runs', 'run_test']));
  });

  it('participation.updated refreshes control (a submission changes blocking state)', () => {
    const keys = keysFor('participation.updated');
    expect(keys).toContain(JSON.stringify(workspaceKeys.control('run_test')));
    expect(keys).toContain(JSON.stringify(workspaceKeys.opportunities('run_test', '*')));
    expect(keys).toContain(JSON.stringify(workspaceKeys.controllers('run_test')));
  });

  it('trace.updated refreshes the run-wide traces (main-stream reasoning source) alongside invocations/tool-calls', () => {
    const keys = keysFor('trace.updated');
    expect(keys).toContain(JSON.stringify(workspaceKeys.traces('run_test')));
    expect(keys).toContain(JSON.stringify(workspaceKeys.streamTraces('run_test')));
    expect(keys).toContain(JSON.stringify(workspaceKeys.invocations('run_test')));
    expect(keys).toContain(JSON.stringify(workspaceKeys.toolCalls('run_test')));
  });

  it('step.committed refreshes the slim stream traces (per-step hot path)', () => {
    expect(keysFor('step.committed')).toContain(JSON.stringify(workspaceKeys.streamTraces('run_test')));
  });

  it('step.committed refreshes control (blocking state changes per step)', () => {
    expect(keysFor('step.committed')).toContain(JSON.stringify(workspaceKeys.control('run_test')));
  });
});
