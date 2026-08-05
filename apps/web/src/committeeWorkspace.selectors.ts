import type {
  ContextReading,
  Delegate,
  Invocation,
  InvocationTrace,
  ProceduralState,
  ResolutionStep,
  Run,
  RunLifecycleState,
  RunSnapshot,
  TraceEvent,
  ViewCursor,
} from './types.js';
import { eventLabel, nextStepLabel, phaseLabel } from './present.js';
import { buildActivityTrace, invocationStep } from './committeeWorkspace.model.js';
import type { ActivityTraceVm } from './committeeWorkspace.model.js';

// ---------------------------------------------------------------------------
// Corrective spec Part II/§59: explicit selectors for temporal semantics.
// The backend exposes only running|paused|completed|failed (contract B2/B3);
// everything else is derived honestly from the UI's own command state.
// ---------------------------------------------------------------------------

/** Lifecycle from backend status + the web app's in-flight command. */
export function deriveLifecycleState(run: Run | undefined, pending: string | undefined, committedSteps: number): RunLifecycleState {
  if (!run) return 'idle';
  if (pending === 'run_to_pause') return 'pause_queued';
  if (pending === 'pause') return 'stopping';
  if (pending === 'advance_one_step') return 'running';
  if (run.status === 'completed') return 'completed';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'running') return 'running';
  // 'paused' covers both a fresh run (idle) and a paused run.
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
  if (!state?.currentSpeaker) return null;
  return delegates.find((delegate) => delegate.id === state.currentSpeaker)?.country ?? state.currentSpeaker;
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

/** Enablement matrix (spec §25); auto-run is always off: the engine has no
 * continuous-execution command (contract A2/B5). Recovery for failed/stopped
 * runs happens through Run details (resume), not the step controls (B6). */
export function selectControlEnablement(lifecycle: RunLifecycleState, hasNext: boolean): ControlEnablement {
  switch (lifecycle) {
    case 'idle':
      return { pauseAfterStep: false, runNextStep: hasNext, stopNow: false, autoRun: false };
    case 'running':
      return { pauseAfterStep: true, runNextStep: false, stopNow: true, autoRun: false };
    case 'pause_queued':
      return { pauseAfterStep: false, runNextStep: false, stopNow: true, autoRun: false };
    case 'paused':
      return { pauseAfterStep: false, runNextStep: hasNext, stopNow: false, autoRun: false };
    case 'stopping':
    case 'stopped':
    case 'completed':
      return { pauseAfterStep: false, runNextStep: false, stopNow: false, autoRun: false };
    case 'failed':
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

/** Public View keeps only committed public events (spec §47, §10.4). */
export function selectVisibleStreamEvents(events: TraceEvent[], omniscient: boolean): TraceEvent[] {
  return omniscient ? events : events.filter((event) => event.visibility === 'public');
}

/** Spec §51: one snapshot for the play-by-play control panel. */
export function deriveRunSnapshot(  run: Run | undefined,
  state: ProceduralState | undefined,
  delegates: Delegate[],
  steps: ResolutionStep[],
  invocations: Invocation[],
  pending: string | undefined,
): RunSnapshot {
  const committedSteps = steps.length;
  const lifecycleState = deriveLifecycleState(run, pending, committedSteps);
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
    currentStepLabel = run ? `Step ${stepSeq + 1} · ${phaseLabel(run.phase)}` : 'No step committed yet';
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
      : nextStepLabel(run);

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

/** Spec §59: the selected activity's trace VM (built once, shared by page/inspector). */
export function selectSelectedActivityTrace(
  activity: Invocation,
  traces: InvocationTrace[],
  context: ContextReading[],
  publicEvents: TraceEvent[],
  steps: ResolutionStep[],
): ActivityTraceVm {
  return buildActivityTrace(
    activity,
    traces.find((item) => item.invocationId === activity.id),
    context.find((item) => item.invocationId === activity.id),
    publicEvents,
    steps,
  );
}
