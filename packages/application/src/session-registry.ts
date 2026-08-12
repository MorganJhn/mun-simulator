/**
 * Session kernel registry (phase 1).
 *
 * The run phase `session_execution` dispatches to the handler registered for
 * the ACTIVE session's kind; each handler owns its stage machine: plan()
 * produces the next deterministic plan, reduce() turns settled outcomes into
 * a commit decision (stage change + session effects), and
 * isNaturalBoundary() tells the boundary execution mode where to pause.
 */
import type { RunView, DelegateView, ParticipationWindowKind } from '../../contracts/src/index.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';
import type { ActivityOutcome } from '../../domain/src/resolution-outcome.js';
import { committeeCompletionReached, type ActiveSession, type CommitteeCompletionPolicy, type CotwEmptyFloorPolicy, type SessionKind } from '../../domain/src/session.js';
import type { ResolutionDocumentContent } from '../../domain/src/documents.js';
import type { ProceduralState, StepEvent } from './step-committer.js';
import { resetMotionWindowState, type StepDecision } from './resolution-reducer.js';
import type { RoomPlanContext } from './deliberation-room-context.js';
import type { CommitEffects } from '../../persistence/src/index.js';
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
  /** §9: per-question durable identity reservation (injected by the engine);
   * absent in pure unit contexts, which fall back to session.questionCount.
   * Rollback→fork must not re-derive the same question id from replay state. */
  reserveQuestionOrdinal?: () => number;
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

/** §remediation 9: deterministic Chair-forced closure input. The handler
 * owns the teardown of its session-owned resources; the store-backed
 * session windows (open participation opportunities) are supplied so the
 * handler can expire them in the same fenced resolution. */
export interface SessionForceCloseInput<
  TSession extends ActiveSession = ActiveSession,
> {
  run: RunView;
  state: ProceduralState;
  session: TSession;
  delegates: DelegateView[];
  context: SessionReduceContext;
  /** Open participation windows owned by this session (expire them). */
  sessionWindows: Array<{ id: string; kind: ParticipationWindowKind }>;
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

  /** §remediation 9: teardown every session-owned resource and route back
   * to a clean motion window (or complete the run). The Chair-command
   * reducer delegates closure here — it never nulls `activeSession`
   * directly. */
  forceClose(
    input: SessionForceCloseInput<TSession>,
  ): StepDecision;
}

const event = (visibility: 'public' | 'delegate_private' | 'system' | 'debug', type: string, content: string, actorId: string | null = null, payload: Record<string, unknown> = {}): StepEvent => ({ visibility, type, content, actorId, payload });

/** §remediation 9: ONE shared closure decision — close the session row and
 * either complete the run (completion policy reached) or return to a clean
 * motion window. Handlers reuse this for both natural and forced closure. */
export function sessionClosureDecision(
  run: RunView,
  state: ProceduralState,
  session: ActiveSession,
  events: StepEvent[],
  effects: CommitEffects,
  completion: CommitteeCompletionPolicy,
): StepDecision {
  const finalStateJson = JSON.stringify({ ...state.activeSession!, status: 'closed' });
  state.activeSession = null;
  const closeEffect: CommitEffects = { ...effects, sessionCloses: [{ sessionId: session.id, reason: 'session.closed', finalStateJson }] };
  if (committeeCompletionReached(state.sessionCount, completion)) {
    return { type: 'run.completed', summary: 'run.completed', phase: 'run_complete', status: 'completed', events: [...events, event('system', 'run.completed', 'The run is complete.')], effects: closeEffect };
  }
  resetMotionWindowState(state);
  return { type: 'session.closed', summary: 'session.closed', phase: 'motion_window', events: [...events, event('system', 'session.closed', 'The session closed; the committee returns to the motion window.')], effects: closeEffect };
}

/** §remediation 9: expire every open participation window owned by the
 * session — emitted inside the closing resolution so the windows settle
 * atomically with the teardown. */
export function sessionWindowExpirations(sessionWindows: SessionForceCloseInput['sessionWindows']): NonNullable<CommitEffects['participationWindowSettlements']> {
  return sessionWindows.map((window) => ({ id: window.id, status: 'expired' as const }));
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
