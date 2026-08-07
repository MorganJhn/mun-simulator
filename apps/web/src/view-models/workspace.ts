import type { Run } from '../types.js';
import type { DelegateGrantOption } from '../api/participation-queries.js';

/** Workspace view model: run-level facts the shell surfaces consume. */

export type RunSummaryVm = {
  id: string;
  status: string;
  phase: string;
  stepSeq: number;
  mode: 'mock' | 'provider';
  seed: string;
  terminal: boolean;
  live: boolean;
};

export function toRunSummary(run: Run | undefined): RunSummaryVm | undefined {
  if (!run) return undefined;
  return {
    id: run.id,
    status: run.status,
    phase: run.phase,
    stepSeq: run.stepSeq,
    mode: run.mode,
    seed: run.seed,
    terminal: run.status === 'completed' || run.status === 'failed',
    live: run.status === 'running' || run.status === 'paused',
  };
}

export const PHASE_LABEL: Record<string, string> = {
  preparation: 'Preparation',
  preparation_finalization: 'Preparation finalization',
  conference_reset: 'Conference reset',
  motion_window: 'Motion window',
  motion_validation: 'Motion validation',
  motion_ballot: 'Motion ballot',
  session_execution: 'Session',
  document_review: 'Document review',
  run_complete: 'Run complete',
};

export function phaseLabel(phase: string | undefined): string {
  return PHASE_LABEL[phase ?? ''] ?? phase?.replaceAll('_', ' ') ?? '—';
}

/** Blocking-reason text for the run/session surface (§18.6): the server
 * supplies the reason; the UI only labels it. */
export function blockingLabel(blockingReason: string | undefined): string | undefined {
  if (!blockingReason) return undefined;
  if (blockingReason === 'awaiting_delegate_input') {
    return 'Waiting for delegate input';
  }
  return blockingReason.replaceAll('_', ' ');
}

/** Grant-option mapping (ui-revamp §15.3): zero grants → observe-only; one
 * grant → the represented delegate without a dropdown; multiple → selectable.
 * This pure function receives ONLY server-authorized options. */
export type GrantOptionSet =
  | { mode: 'observe_only' }
  | { mode: 'single'; option: DelegateGrantOption }
  | { mode: 'multiple'; options: DelegateGrantOption[] };

export function grantOptionSet(options: DelegateGrantOption[]): GrantOptionSet {
  if (options.length === 0) return { mode: 'observe_only' };
  if (options.length === 1) return { mode: 'single', option: options[0]! };
  return { mode: 'multiple', options };
}

/** Operator impersonation label: acting on behalf of a delegate. */
export function actingLabel(delegateId: string, country: string): string {
  return `Acting on behalf of ${country}`;
}
