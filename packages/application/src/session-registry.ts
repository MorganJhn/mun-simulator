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
import type { ActiveSession, CommitteeCompletionPolicy, CotwEmptyFloorPolicy, SessionKind } from '../../domain/src/session.js';
import type { ResolutionDocumentContent } from '../../domain/src/documents.js';
import type { ProceduralState } from './step-committer.js';
import type { StepDecision } from './resolution-reducer.js';
import type { RoomPlanContext } from './deliberation-room-context.js';
import { moderatedCaucusHandler } from './sessions/moderated-caucus.js';
import { unmoderatedCaucusHandler } from './sessions/unmoderated-caucus.js';
import { cotwSessionHandler } from './sessions/cotw.js';
import { presentationSessionHandler } from './sessions/draft-resolution-presentation.js';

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
  /** §Phase-4: committed room facts for unmoderated-caucus planning. */
  rooms?: RoomPlanContext;
}

/** Store-derived facts the pure session reducers need (engine-provided). */
export interface SessionReduceContext {
  pointsEnabled: boolean;
  latestPublic: number;
  priorEvents: number;
  /** §remediation: scenario completion policy (maxSessions: null = never
   * auto-complete on session count). */
  completion: CommitteeCompletionPolicy;
  /** §Phase-5: COTW empty-floor policy from the scenario. */
  cotwEmptyFloor: CotwEmptyFloorPolicy;
  /** §Phase-5: public event ids the reducers may cite as speech references
   * (same-run, public-visibility events committed so far). */
  visibleEventIds?: ReadonlySet<string>;
  /** §Phase-6: the approved FROZEN revision content of the active
   * presentation document (clause-reference validation; never mutated). */
  documentContent?: ResolutionDocumentContent;
  /** §Phase-4: the plan being settled (room-turn dispatch records ride in
   * activity triggerRefs) and the committed room facts. */
  plan?: ResolutionPlan;
  rooms?: RoomPlanContext;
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
  ['unmoderated_caucus', unmoderatedCaucusHandler],
  ['consultation_of_whole', cotwSessionHandler],
  ['draft_resolution_presentation', presentationSessionHandler],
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
