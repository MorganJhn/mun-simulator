/**
 * Remediation addendum §3.5-§3.6: lifecycle derivation and the control
 * enablement matrix, driven by the persistent control view.
 */
import { describe, expect, it } from 'vitest';
import { activeDelegateCount, activeDelegateLabel, runNextBlockedAtSessionHold } from '../../apps/web/src/components/PlayByPlayControlPanel.js';
import { deriveLifecycleState, selectControlEnablement } from '../../apps/web/src/committeeWorkspace.selectors.js';
import type { Run, RunControlView } from '../../apps/web/src/types.js';

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    status: 'paused',
    phase: 'preparation',
    stepSeq: 0,
    seed: 's',
    mode: 'mock',
    config: {
      scenarioId: 'smoke-paros',
      seed: 's',
      mode: 'mock',
      mockProfile: 'happy_path',
      rosterSize: 4,
      provider: { endpoint: 'http://localhost:4310', model: 'm', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 },
      limits: { preparationContinuations: 3, sourceReads: 8, bankCodePoints: 8000, notebookCodePoints: 8000, conferenceContinuations: 3, speechRate: 220 },
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function control(overrides: Partial<RunControlView> = {}): RunControlView {
  return {
    runId: 'run_1',
    desiredState: 'paused',
    executionMode: 'manual',
    remainingStepBudget: null,
    pauseAfterStep: false,
    stopRequested: false,
    controlRevision: 0,
    workerOwner: null,
    workerEpoch: 0,
    leaseExpiresAt: null,
    heartbeatAt: null,
    activeAttemptId: null,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

it('counts unique delegate activity, excluding chair/system work', () => {
  expect(activeDelegateCount([
    { id: 'act_chair', reason: 'chair ruling', startedAt: '2026-08-13T00:00:00.000Z', delegateId: null },
    { id: 'act_china_a', reason: 'prepare motion', startedAt: '2026-08-13T00:00:00.000Z', delegateId: 'del_china' },
    { id: 'act_china_b', reason: 'read notes', startedAt: '2026-08-13T00:00:01.000Z', delegateId: 'del_china' },
    { id: 'act_germany', reason: 'prepare motion', startedAt: '2026-08-13T00:00:02.000Z', delegateId: 'del_germany' },
  ])).toBe(2);
});

it('does not render a zero-sized roster while delegate data is still loading', () => {
  expect(activeDelegateLabel(0, 0, true)).toBe('Loading roster…');
  expect(activeDelegateLabel(2, 3, false)).toBe('2 of 3');
});

it('reserves a session-hold transition for the Journey action', () => {
  expect(runNextBlockedAtSessionHold(run({ phase: 'session_hold' }))).toBe(true);
  expect(runNextBlockedAtSessionHold(run({ phase: 'motion_window' }))).toBe(false);
});

describe('deriveLifecycleState (§3.5)', () => {
  it('ranks terminal statuses first', () => {
    expect(deriveLifecycleState(run({ status: 'completed' }), control(), undefined, 12)).toBe('completed');
    expect(deriveLifecycleState(run({ status: 'failed' }), control(), undefined, 4)).toBe('failed');
  });

  it('derives running from activeAttemptId, not from runs.status', () => {
    const paused = run({ status: 'paused', stepSeq: 3 });
    expect(deriveLifecycleState(paused, control({ activeAttemptId: 'sat_1' }), undefined, 3)).toBe('running');
    expect(deriveLifecycleState(paused, control({ activeAttemptId: null }), undefined, 3)).toBe('paused');
  });

  it('derives stopping from stopRequested and pause_queued from pauseAfterStep + active attempt', () => {
    expect(deriveLifecycleState(run({ status: 'running' }), control({ stopRequested: true }), undefined, 1)).toBe('stopping');
    expect(deriveLifecycleState(run({ status: 'paused' }), control({ pauseAfterStep: true, activeAttemptId: 'sat_1' }), undefined, 3)).toBe('pause_queued');
  });

  it('derives starting from desiredState=running with no attempt yet', () => {
    expect(deriveLifecycleState(run({ status: 'paused' }), control({ desiredState: 'running' }), undefined, 3)).toBe('starting');
  });

  it('falls back to idle for a fresh run and paused otherwise', () => {
    expect(deriveLifecycleState(run({ stepSeq: 0 }), control(), undefined, 0)).toBe('idle');
    expect(deriveLifecycleState(run({ stepSeq: 5 }), control(), undefined, 5)).toBe('paused');
  });

  it('reconstructs running after a reload while an attempt is active', () => {
    // No pending command (fresh page load), but the control view says active.
    expect(deriveLifecycleState(run({ status: 'paused', stepSeq: 2 }), control({ activeAttemptId: 'sat_9', desiredState: 'running' }), undefined, 2)).toBe('running');
  });
});

describe('selectControlEnablement (§3.6)', () => {
  it('idle enables run-next and auto-run only', () => {
    expect(selectControlEnablement('idle', true)).toEqual({ pauseAfterStep: false, runNextStep: true, stopNow: false, autoRun: true });
  });

  it('running/starting disable run-next and auto-run; enable pause and stop', () => {
    expect(selectControlEnablement('running', true)).toEqual({ pauseAfterStep: true, runNextStep: false, stopNow: true, autoRun: false });
    expect(selectControlEnablement('starting', true)).toEqual({ pauseAfterStep: true, runNextStep: false, stopNow: true, autoRun: false });
  });

  it('pause_queued keeps stop enabled', () => {
    expect(selectControlEnablement('pause_queued', true)).toEqual({ pauseAfterStep: false, runNextStep: false, stopNow: true, autoRun: false });
  });

  it('paused re-enables run-next and auto-run', () => {
    expect(selectControlEnablement('paused', true)).toEqual({ pauseAfterStep: false, runNextStep: true, stopNow: false, autoRun: true });
  });

  it('stopping/completed/failed disable every execution control', () => {
    for (const lifecycle of ['stopping', 'stopped', 'completed', 'failed'] as const) {
      expect(selectControlEnablement(lifecycle, true)).toEqual({ pauseAfterStep: false, runNextStep: false, stopNow: false, autoRun: false });
    }
  });
});
