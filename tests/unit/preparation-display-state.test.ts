import { describe, expect, it } from 'vitest';
import { preparationDisplayState, preparationRunControl } from '../../apps/web/src/components/workspace/preparation-display-state.js';

const stopped = {
  kind: 'run_failed' as const,
  attemptId: 'sat_1',
  message: 'Tool web_search is not read-only.',
  occurredAt: '2026-08-13T00:00:00.000Z',
  affectedDelegateIds: ['del_china'],
};

const base = {
  delegateId: 'del_china',
  controller: 'agent' as const,
  durableStatus: 'not_started' as const,
  paused: false,
  ready: false,
  live: false,
  archived: false,
  runStatus: 'paused' as const,
  stop: undefined,
};

describe('preparationDisplayState', () => {
  it('shows a failed run stop reason for an affected delegate', () => {
    expect(preparationDisplayState({ ...base, runStatus: 'failed', stop: stopped })).toEqual({ label: 'Stopped — run failed', detail: 'Tool web_search is not read-only.', tone: 'failed' });
  });

  it('prioritizes operator control over all execution indicators', () => {
    expect(preparationDisplayState({ ...base, controller: 'human', durableStatus: 'working', ready: true, live: true, runStatus: 'failed', stop: stopped })).toEqual({ label: 'Under operator control', detail: null, tone: 'blocked' });
  });

  it('shows working, complete, and paused durable states', () => {
    expect(preparationDisplayState({ ...base, live: true })).toMatchObject({ label: 'Working now', tone: 'live' });
    expect(preparationDisplayState({ ...base, ready: true })).toMatchObject({ label: 'Complete', tone: 'complete' });
    expect(preparationDisplayState({ ...base, durableStatus: 'paused', paused: true })).toMatchObject({ label: 'Paused', tone: 'paused' });
  });

  it('does not report preparation work as live once the conference has opened', () => {
    expect(preparationDisplayState({ ...base, durableStatus: 'working', live: true, archived: true })).toEqual({ label: 'Preparation complete', detail: null, tone: 'complete' });
  });

  it('shows a review state instead of not started after a delegate has work needing approval', () => {
    expect(preparationDisplayState({ ...base, durableStatus: 'validation_flagged' })).toEqual({ label: 'Needs review', detail: null, tone: 'review' });
  });

  it('does not claim an unaffected failed-run delegate is idle', () => {
    expect(preparationDisplayState({ ...base, delegateId: 'del_germany', runStatus: 'failed', stop: stopped })).toEqual({ label: 'Queued', detail: null, tone: 'queued' });
  });

  it('shows not started before preparation has begun', () => {
    expect(preparationDisplayState(base)).toEqual({ label: 'Not started', detail: null, tone: 'queued' });
  });

  it('does not offer a run-preparation action after terminal failure', () => {
    expect(preparationRunControl('failed')).toEqual({ label: 'Run failed', detail: 'Resume the failed run from the Runs page before continuing.', disabled: true });
    expect(preparationRunControl('paused')).toMatchObject({ label: 'Continue preparation', disabled: false });
  });
});
