import type { PreparationDelegateStatus, PreparationStopView, RunStatus } from '../../../../../packages/contracts/src/index.js';

export type PreparationDisplayStateInput = {
  delegateId: string;
  controller: 'agent' | 'human' | 'assisted';
  durableStatus: PreparationDelegateStatus;
  paused: boolean;
  ready: boolean;
  live: boolean;
  archived: boolean;
  runStatus: RunStatus;
  stop: PreparationStopView | undefined;
};

export type PreparationDisplayState = {
  label: 'Under operator control' | 'Working now' | 'Complete' | 'Preparation complete' | 'Paused' | 'Stopped — run failed' | 'Needs review' | 'Queued' | 'Not started';
  detail: string | null;
  tone: 'blocked' | 'live' | 'complete' | 'paused' | 'failed' | 'review' | 'queued';
};

export type PreparationRunControl = {
  label: 'Run preparation' | 'Continue preparation' | 'Run failed';
  detail: string;
  disabled: boolean;
};

export function preparationRunControl(runStatus: RunStatus): PreparationRunControl {
  if (runStatus === 'failed') return { label: 'Run failed', detail: 'Resume the failed run from the Runs page before continuing.', disabled: true };
  if (runStatus === 'paused') return { label: 'Continue preparation', detail: 'Run preparation continuously until review or a safety pause.', disabled: false };
  return { label: 'Run preparation', detail: 'Run preparation continuously until review or a safety pause.', disabled: false };
}

export function preparationDisplayState(input: PreparationDisplayStateInput): PreparationDisplayState {
  if (input.archived) return { label: 'Preparation complete', detail: null, tone: 'complete' };
  if (input.controller !== 'agent') return { label: 'Under operator control', detail: null, tone: 'blocked' };
  if (input.live || input.durableStatus === 'working') return { label: 'Working now', detail: null, tone: 'live' };
  if (input.ready) return { label: 'Complete', detail: null, tone: 'complete' };
  if (input.paused || input.durableStatus === 'paused') return { label: 'Paused', detail: null, tone: 'paused' };
  if (input.stop?.kind === 'run_failed' && input.stop.affectedDelegateIds.includes(input.delegateId)) {
    return { label: 'Stopped — run failed', detail: input.stop.message, tone: 'failed' };
  }
  if (input.durableStatus === 'validation_flagged' || input.durableStatus === 'incomplete_budget_exhausted' || input.durableStatus === 'blocked_provider') {
    return { label: 'Needs review', detail: null, tone: 'review' };
  }
  if (input.runStatus === 'running' || input.runStatus === 'failed') return { label: 'Queued', detail: null, tone: 'queued' };
  return { label: 'Not started', detail: null, tone: 'queued' };
}
