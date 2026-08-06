/**
 * Session kernel registry (phase 1).
 *
 * The run phase `session_execution` dispatches to the handler registered for
 * the ACTIVE session's kind; each handler owns its stage machine: plan()
 * produces the next deterministic plan, reduce() turns settled outcomes into
 * a commit decision (stage change + session effects), and
 * isNaturalBoundary() tells the boundary execution mode where to pause.
 */
import type { RunView, DelegateView } from '../../contracts/src/index.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';
import type { ActivityOutcome } from '../../domain/src/resolution-outcome.js';
import type { ActiveSession, CommitteeCompletionPolicy, SessionKind } from '../../domain/src/session.js';
import type { ProceduralState } from './step-committer.js';
import type { StepDecision } from './resolution-reducer.js';
import { moderatedCaucusHandler } from './sessions/moderated-caucus.js';

export interface SessionPlanInput<
  TSession extends ActiveSession = ActiveSession,
> {
  run: RunView;
  state: ProceduralState;
  session: TSession;
  delegates: DelegateView[];
  workerEpoch: number;
  /** The attempt's retry ordinal — ids stay distinct across retries. */
  retryOrdinal?: number;
  /** Scenario gate: points of information are enabled for this run. */
  pointsEnabled: boolean;
}

/** Store-derived facts the pure session reducers need (engine-provided). */
export interface SessionReduceContext {
  pointsEnabled: boolean;
  latestPublic: number;
  priorEvents: number;
  /** §remediation: scenario completion policy (maxSessions: null = never
   * auto-complete on session count). */
  completion: CommitteeCompletionPolicy;
}

export interface SessionReduceInput<
  TSession extends ActiveSession = ActiveSession,
> {
  run: RunView;
  state: ProceduralState;
  session: TSession;
  /** Delegates in roster order; outcomes[i] corresponds to delegates[i]. */
  delegates: DelegateView[];
  outcomes: ActivityOutcome[];
  context: SessionReduceContext;
}

export interface SessionHandler<
  TSession extends ActiveSession = ActiveSession,
> {
  kind: TSession['kind'];

  plan(
    input: SessionPlanInput<TSession>,
  ): ResolutionPlan;

  reduce(
    input: SessionReduceInput<TSession>,
  ): StepDecision;

  isNaturalBoundary(
    session: TSession,
  ): boolean;
}

const handlers = new Map<SessionKind, SessionHandler>([
  ['moderated_caucus', moderatedCaucusHandler],
]);

export function sessionHandlerFor(
  kind: SessionKind,
): SessionHandler {
  const handler = handlers.get(kind);
  if (!handler) {
    throw new Error(`No session handler for ${kind}`);
  }
  return handler;
}

/** §remediation Part III: motion validation asks whether the session kind
 * that a (structurally valid) motion would open has a stage machine. */
export function hasSessionHandler(kind: SessionKind): boolean {
  return handlers.has(kind);
}

/** Registered session kinds as a defensive copy — the mutable map is not
 * exported. */
export function registeredSessionKinds(): ReadonlySet<SessionKind> {
  return new Set(handlers.keys());
}
