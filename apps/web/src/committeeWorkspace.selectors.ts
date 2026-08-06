import type {
  Delegate,
  Invocation,
  ProceduralState,
  ResolutionStep,
  Run,
  RunControlView,
  RunLifecycleState,
  RunSnapshot,
  ViewCursor,
} from './types.js';
import { displayPhase, eventLabel, nextStepLabel } from './present.js';
import { invocationStep } from './committeeWorkspace.model.js';

// ---------------------------------------------------------------------------
// §3.4-§3.6: explicit selectors for temporal semantics. Lifecycle derives
// from the persistent v2 control view (activeAttemptId, desiredState,
// stopRequested, pauseAfterStep) — the backend control row is the source of
// truth, not runs.status or local pending state.
// ---------------------------------------------------------------------------

/** §3.5: lifecycle from persistent control state — never from local pending
 * state alone. pending only accelerates feedback between POST and the next
 * control poll; on reload the control view reconstructs the exact state. */
export function deriveLifecycleState(run: Run | undefined, control: RunControlView | undefined, pending: string | undefined, committedSteps: number): RunLifecycleState {
  if (!run) return 'idle';
  if (run.status === 'completed') return 'completed';
  if (run.status === 'failed') return 'failed';
  if (control) {
    if (control.stopRequested) return 'stopping';
    if (control.pauseAfterStep && control.activeAttemptId) return 'pause_queued';
    if (control.activeAttemptId) return 'running';
    if (control.desiredState === 'running') return 'starting';
  }
  if (pending !== undefined) {
    if (pending === 'play_next' || pending === 'start_auto') return 'starting';
    if (pending === 'stop_now') return 'stopping';
    if (pending === 'pause_after_step') return 'pause_queued';
  }
  return committedSteps === 0 ? 'idle' : 'paused';
}

/** Display current speaker; always null for terminal runs (spec §7, §59). */
export function selectDisplayCurrentSpeaker(
  run: Run | undefined,
  state: ProceduralState | undefined,
  delegates: Delegate[],
): string | null {
  if (!run) return null;
  if (run.status === 'completed' || run.status === 'failed') return null;
  const speaker = state?.activeSession?.currentSpeakerId;
  if (!speaker) return null;
  return delegates.find((delegate) => delegate.id === speaker)?.country ?? speaker;
}

/** Active delegates = distinct participants in the latest committed opportunity. */
export function selectDisplayActiveDelegates(run: Run | undefined, invocations: Invocation[], latestStep: number): number {
  if (!run || run.status === 'completed' || run.status === 'failed') return 0;
  if (latestStep === 0) return 0;
  return new Set(invocations.filter((item) => invocationStep(item) === latestStep).map((item) => item.delegate_id)).size;
}

export type ControlEnablement = {
  pauseAfterStep: boolean;
  runNextStep: boolean;
  stopNow: boolean;
  autoRun: boolean;
};

/** §3.6: enablement matrix from the persistent control lifecycle. Auto-run
 * is enabled at idle/paused; stop is enabled whenever an attempt is active;
 * a queued pause keeps stop enabled. */
export function selectControlEnablement(lifecycle: RunLifecycleState, hasNext: boolean): ControlEnablement {
  switch (lifecycle) {
    case 'idle':
      return { pauseAfterStep: false, runNextStep: hasNext, stopNow: false, autoRun: hasNext };
    case 'starting':
    case 'running':
      return { pauseAfterStep: true, runNextStep: false, stopNow: true, autoRun: false };
    case 'pause_queued':
      return { pauseAfterStep: false, runNextStep: false, stopNow: true, autoRun: false };
    case 'paused':
      return { pauseAfterStep: false, runNextStep: hasNext, stopNow: false, autoRun: hasNext };
    case 'stopping':
    case 'stopped':
    case 'completed':
      return { pauseAfterStep: false, runNextStep: false, stopNow: false, autoRun: false };
    case 'failed':
      // §3.6: failed enables resume (Run details), never execution controls.
      return { pauseAfterStep: false, runNextStep: false, stopNow: false, autoRun: false };
  }
}

/** View cursor semantics: historical inspection of a prior step. */
export function selectIsHistoricalView(cursor: ViewCursor): boolean {
  return cursor.mode === 'historical';
}

/** An activity is historical when it belongs to a prior step or a terminal run. */
export function selectActivityIsHistorical(activityStep: number, run: Run | undefined, cursor: ViewCursor): boolean {
  if (run && (run.status === 'completed' || run.status === 'failed')) {
    // In a terminal run only the final step counts as the final state.
    return cursor.mode === 'historical' || activityStep < (run.stepSeq ?? 0);
  }
  return cursor.mode === 'historical';
}

/** Spec §14: at <1180 px the left rail collapses while the inspector is open. */
export function selectShouldCollapseLeftRail(compact: boolean, inspectorOpen: boolean): boolean {
  return compact && inspectorOpen;
}

/** Spec §51: one snapshot for the play-by-play control panel. */
export function deriveRunSnapshot(  run: Run | undefined,
  control: RunControlView | undefined,
  state: ProceduralState | undefined,
  delegates: Delegate[],
  steps: ResolutionStep[],
  invocations: Invocation[],
  pending: string | undefined,
): RunSnapshot {
  const committedSteps = steps.length;
  const lifecycleState = deriveLifecycleState(run, control, pending, committedSteps);
  const stepSeq = run?.stepSeq ?? 0;
  const lastStep = steps.at(-1);
  const finalStep = lastStep ? lastStep.stepSeq : null;
  const terminal = lifecycleState === 'completed' || lifecycleState === 'failed';
  const runComplete = run?.phase === 'run_complete';

  let currentStepLabel: string;
  if (lifecycleState === 'completed') {
    currentStepLabel = 'Run completed';
  } else if (lifecycleState === 'failed') {
    currentStepLabel = lastStep ? `Step ${stepSeq} · ${eventLabel(lastStep.type)}` : 'Run failed';
  } else if (lifecycleState === 'running' || lifecycleState === 'pause_queued' || lifecycleState === 'stopping') {
    currentStepLabel = run ? `Step ${stepSeq + 1} · ${displayPhase(run, state)}` : 'No step committed yet';
  } else if (lastStep) {
    currentStepLabel = `Step ${stepSeq} · ${eventLabel(lastStep.type)}`;
  } else {
    currentStepLabel = 'No step committed yet';
  }

  const hasNext = !terminal && !runComplete;
  const nextStepLabelValue = !run
    ? null
    : terminal || runComplete
      ? 'No further step'
      : nextStepLabel(run, state);

  return {
    currentStep: stepSeq,
    finalStep,
    currentStepLabel,
    nextStep: hasNext ? stepSeq + 1 : null,
    nextStepLabel: nextStepLabelValue,
    currentSpeakerId: selectDisplayCurrentSpeaker(run, state, delegates),
    activeDelegateCount: selectDisplayActiveDelegates(run, invocations, stepSeq),
    totalDelegateCount: delegates.length,
    lifecycleState,
    playMode: 'manual',
    pauseQueued: lifecycleState === 'pause_queued',
  };
}

