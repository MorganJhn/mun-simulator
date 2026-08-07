import type { Run } from '../types.js';
import type { DelegateGrantOption } from '../api/participation-queries.js';
import type { InspectorSelection } from '../workspace-model.js';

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

/** Session kind → display label (workspace status lines). */
export function sessionKindLabel(kind: string | undefined): string {
  switch (kind) {
    case 'moderated_caucus':
      return 'Moderated Caucus';
    case 'unmoderated_caucus':
      return 'Unmoderated Caucus';
    case 'consultation_of_whole':
      return 'Consultation of the Whole';
    case 'draft_resolution_presentation':
      return 'Draft Resolution Presentation';
    default:
      return kind?.replaceAll('_', ' ') ?? 'Session';
  }
}

/** Workspace status line (corrective revision §7). The global application
 * header derives its label from `run.status`; this helper derives from the
 * SAME run status so the two headers can never contradict each other.
 * `running`/`paused` with no active session must not invent a session. */
export function workspaceStatusLabel(
  run: Run | undefined,
  state: { activeSession?: { kind: string } | null; sessionCount?: number } | undefined,
): string | undefined {
  if (!run) return undefined;
  if (run.status === 'completed') return 'Completed';
  if (run.status === 'failed') return 'Failed';
  const session = state?.activeSession;
  if (session) {
    const label = `Session ${state?.sessionCount ?? 0} · ${sessionKindLabel(session.kind)}`;
    return run.status === 'running' ? `Live · ${label}` : `Paused · ${label}`;
  }
  const phase = phaseLabel(run.phase);
  return run.status === 'running' ? `Live · ${phase}` : `Paused · ${phase}`;
}

export type InspectorSheetContext = {
  delegates: Array<{ id: string; country: string }>;
  /** Activity delegate id (for the activity-trace sheet subtitle). */
  activityDelegateId?: string | undefined;
  /** Actor id of the selected public event (for its subtitle). */
  publicEventActorId?: string | undefined;
};

/** Inspector sheet presentation metadata (corrective revision §8): ONE
 * exhaustive title mapping per selection kind — participation and document
 * must never fall through to a generic "Activity trace" title. Subtitles
 * stay context-derived but are resolved here, not in a nested ternary. */
export function inspectorSheetMeta(
  selection: InspectorSelection,
  context: InspectorSheetContext,
): { title: string; subtitle?: string | undefined } {
  const countryOf = (delegateId: string | undefined): string | undefined =>
    delegateId ? context.delegates.find((item) => item.id === delegateId)?.country : undefined;
  switch (selection.kind) {
    case 'activity':
      return { title: 'Activity trace', subtitle: countryOf(context.activityDelegateId) };
    case 'delegate':
      return { title: 'Delegate', subtitle: countryOf(selection.delegateId) };
    case 'public_event':
      return { title: 'Public event', subtitle: countryOf(context.publicEventActorId) };
    case 'step':
      return { title: 'Step', subtitle: `Step ${selection.stepId.slice(-6)}` };
    case 'motion':
      return { title: 'Motion' };
    case 'document':
      return { title: 'Document' };
    case 'participation':
      return { title: 'Participation' };
    case 'sessions':
      return { title: 'Sessions' };
    case 'none':
      // The sheet is never rendered for a none selection; exhaustive anyway.
      return { title: '' };
  }
}
