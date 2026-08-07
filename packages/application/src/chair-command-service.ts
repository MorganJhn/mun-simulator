/**
 * §Phase-7: procedural Chair control.
 *
 * Chair commands are a SEPARATE transport from execution control
 * (ControlAction stays play_next/start_auto/pause_after_step/stop_now/
 * resume). A command is accepted with expectations, planned as a normal
 * resolution (one chair_ruling system activity), executed by the engine,
 * and completed atomically with its owning step.
 *
 * The frontend never infers eligibility: the server computes capabilities
 * from committed state and exposes them per action.
 */
import type { ChairCapabilities, ChairCommandRequest, ChairCommandView, DelegateView, MotionView, ParticipationWindowKind, ProceduralPhase, ProcedureChairCommand, RunView } from '../../contracts/src/index.js';
import type { DocumentRepository } from '../../ports/src/index.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { canTransitionStatus } from '../../domain/src/documents.js';
import { committeeCompletionReached, sessionFromPassedMotion, type PresentationDocumentResolution } from '../../domain/src/session.js';
import { validateMotion, type MotionValidationContext } from '../../domain/src/motions.js';
import { registeredSessionKinds, sessionHandlerFor } from './session-registry.js';
import type { RoomPlanContext } from './deliberation-room-context.js';
import type { ActiveSession } from '../../domain/src/session.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';
import { DeterministicIdGenerator, type HarnessDatabase, type CommitEffects } from '../../persistence/src/index.js';
import type { ProceduralState } from './step-committer.js';
import type { StepDecision, StepEvent } from './resolution-reducer.js';
import { resetMotionWindowState } from './resolution-reducer.js';

import { motionPayloadHash } from '../../domain/src/motions.js';

const event = (visibility: StepEvent['visibility'], type: string, content: string, actorId: string | null = null, payload: Record<string, unknown> = {}): StepEvent => ({ visibility, type, content, actorId, payload });
type PlannedActivity = import('../../domain/src/resolution-plan.js').PlannedActivity;
const ids = new DeterministicIdGenerator();
function systemActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, activityType: import('../../domain/src/activity.js').ActivityType, triggerRef: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: null, activityType, triggerType: 'chair_command', triggerRef, ordinal, required: true };
}

export function chairCommandView(row: Record<string, unknown>): ChairCommandView {
  return {
    id: String(row.id),
    runId: String(row.runId),
    commandType: String(row.commandType) as ChairCommandView['commandType'],
    payload: JSON.parse(String(row.payloadJson)) as ProcedureChairCommand,
    requestHash: String(row.requestHash),
    expectedStepSeq: Number(row.expectedStepSeq),
    expectedPhase: String(row.expectedPhase) as ProceduralPhase,
    expectedControlRevision: Number(row.expectedControlRevision),
    expectedActiveSessionId: row.expectedActiveSessionId === null || row.expectedActiveSessionId === undefined ? null : String(row.expectedActiveSessionId),
    status: String(row.status) as ChairCommandView['status'],
    acceptedStepId: row.acceptedStepId === null || row.acceptedStepId === undefined ? null : String(row.acceptedStepId),
    rejectionCode: row.rejectionCode === null || row.rejectionCode === undefined ? null : String(row.rejectionCode),
    rejectionSummary: row.rejectionSummary === null || row.rejectionSummary === undefined ? null : String(row.rejectionSummary),
    createdAt: String(row.createdAt),
    completedAt: row.completedAt === null || row.completedAt === undefined ? null : String(row.completedAt),
  };
}

export interface ChairCommandContext {
  run: RunView;
  state: ProceduralState;
  command: ChairCommandView;
  delegates: DelegateView[];
  scenario: import('../../scenario/src/index.js').Scenario;
  documents: DocumentRepository;
  resolvePresentation: (motion: MotionView) => PresentationDocumentResolution;
  /** §remediation 9: committed room facts for unmoderated-caucus teardown
   * (engine-built when the active session is a caucus). */
  rooms?: RoomPlanContext;
}

export class ChairCommandService {
  constructor(private readonly store: HarnessDatabase, private readonly documents: DocumentRepository) {}

  private controlRevision(runId: string): number {
    const row = this.store.db.prepare('SELECT control_revision FROM run_control WHERE run_id=?').get(runId) as { control_revision: number } | undefined;
    return row?.control_revision ?? 0;
  }

  /**
   * Accept a chair command when its expectations match committed state and
   * the command itself is valid in that context. The acceptance is
   * transactional; a repeated command id replays the recorded result.
   */
  submit(runId: string, commandId: string, request: ChairCommandRequest): ChairCommandView {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const state = this.store.state(runId) as ProceduralState;
    const recorded = this.store.getCommandRecord(commandId);
    if (recorded) {
      if (recorded.runId !== runId || recorded.type !== 'chair_command') {
        throw Object.assign(new Error('The command id was already used for a different request.'), { code: 'idempotency_conflict' });
      }
      if (recorded.requestHash !== sha256Canonical(request)) {
        throw Object.assign(new Error('The command id was already used with different content.'), { code: 'idempotency_conflict' });
      }
      if (recorded.status === 'completed' && recorded.resultJson) return chairCommandView(JSON.parse(recorded.resultJson) as Record<string, unknown>);
      const row = this.store.chairCommandRow(commandId);
      if (row) return chairCommandView(row);
      throw Object.assign(new Error('The command record is incomplete.'), { code: 'command_record_lost' });
    }
    const requestHash = sha256Canonical(request);
    // Expectations must match the CURRENT committed state exactly.
    const currentControlRevision = this.controlRevision(runId);
    const activeSessionId = state.activeSession?.id ?? null;
    if (request.expectedStepSeq !== run.stepSeq || request.expectedPhase !== run.phase || request.expectedControlRevision !== currentControlRevision || request.expectedActiveSessionId !== activeSessionId) {
      throw Object.assign(new Error('The command expectations do not match the current committee state.'), {
        code: 'stale_expectations',
        details: { expectedStepSeq: request.expectedStepSeq, actualStepSeq: run.stepSeq, expectedPhase: request.expectedPhase, actualPhase: run.phase, expectedControlRevision: request.expectedControlRevision, actualControlRevision: currentControlRevision, expectedActiveSessionId: request.expectedActiveSessionId, actualActiveSessionId: activeSessionId },
      });
    }
    this.validateAction(run, state, request.command, request.expectedPhase);
    const id = commandId;
    this.store.transaction(() => {
      this.store.insertChairCommand({ id, runId, commandType: request.command.action, payload: request.command, requestHash, expectedStepSeq: request.expectedStepSeq, expectedPhase: request.expectedPhase, expectedControlRevision: request.expectedControlRevision, expectedActiveSessionId: request.expectedActiveSessionId, status: 'accepted' });
      this.store.startCommand(commandId, runId, 'chair_command', request);
    });
    return chairCommandView(this.store.chairCommandRow(id)!);
  }

  /** Server-computed eligibility — the frontend never infers it. */
  capabilities(runId: string): ChairCapabilities {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const state = this.store.state(runId) as ProceduralState;
    const scenario = this.store.scenario(runId);
    const delegates = this.store.delegates(runId);
    const activeSessionId = state.activeSession?.id ?? null;
    const inMotionWindow = run.phase === 'motion_window' && state.activeSession === null || run.phase === 'motion_window';
    const approved = this.documents.listApprovedDraftResolutionIds(runId);
    const pending = this.documents.listVisible({ runId, viewerDelegateId: null, operator: true }).filter((document) => document.documentType === 'draft_resolution' && document.status === 'submitted' && document.submittedRevision !== null);
    const bounds = scenario.procedure.configuration;
    const cotwActive = state.activeSession?.kind === 'consultation_of_whole';
    const cotwStage = cotwActive ? (state.activeSession as { stage?: string }).stage : null;
    const actions: ChairCapabilities['actions'] = [];
    const action = (actionName: ProcedureChairCommand['action'], enabled: boolean, reason: string | undefined, extra: { eligibleDelegateIds?: string[]; eligibleDocumentIds?: string[]; constraints?: Record<string, unknown> } = {}) => {
      actions.push({ action: actionName, enabled, ...(reason ? { reason } : {}), ...extra });
    };
    action('open_unmoderated_caucus', run.phase === 'motion_window' && state.activeSession === null, run.phase === 'motion_window' ? undefined : 'Only available in the motion window with no active session.', { constraints: { minTotalSeconds: bounds.unmoderatedCaucus.minTotalSeconds, maxTotalSeconds: bounds.unmoderatedCaucus.maxTotalSeconds } });
    action('open_consultation_of_whole', run.phase === 'motion_window' && state.activeSession === null, run.phase === 'motion_window' ? undefined : 'Only available in the motion window with no active session.', { constraints: { minTotalSeconds: bounds.consultationOfWhole.minTotalSeconds, maxTotalSeconds: bounds.consultationOfWhole.maxTotalSeconds, minTurnSeconds: bounds.consultationOfWhole.minTurnSeconds, maxTurnSeconds: bounds.consultationOfWhole.maxTurnSeconds } });
    action('open_draft_resolution_presentation', run.phase === 'motion_window' && state.activeSession === null && approved.length > 0, approved.length > 0 ? undefined : 'An approved frozen draft resolution is required.', { eligibleDocumentIds: approved });
    action('recognize_cotw_speaker', cotwActive && (cotwStage === 'floor_window' || cotwStage === 'recognition'), cotwActive ? undefined : 'Only during a consultation of the whole.', { eligibleDelegateIds: delegates.map((delegate) => delegate.id) });
    action('close_active_session', state.activeSession !== null, state.activeSession !== null ? undefined : 'No active session.');
    action('approve_draft_resolution', pending.length > 0, pending.length > 0 ? undefined : 'A submitted draft resolution is required.', { eligibleDocumentIds: pending.map((document) => document.id), constraints: { statuses: ['submitted'] } });
    action('reject_draft_resolution', pending.length > 0, pending.length > 0 ? undefined : 'A submitted draft resolution is required.', { eligibleDocumentIds: pending.map((document) => document.id), constraints: { statuses: ['submitted'] } });
    action('adjourn_committee', run.status !== 'completed' && run.status !== 'failed', run.status !== 'completed' && run.status !== 'failed' ? undefined : 'The committee is already adjourned.');
    return { runId, stepSeq: run.stepSeq, phase: run.phase, controlRevision: this.controlRevision(runId), activeSessionId, actions };
  }

  /** Contextual validation at ACCEPT time (the execute path re-validates and
   * rejects the command atomically if the context changed). */
  private validateAction(run: RunView, state: ProceduralState, command: ProcedureChairCommand, phase: ProceduralPhase): void {
    const scenario = this.store.scenario(run.id);
    const delegates = this.store.delegates(run.id);
    switch (command.action) {
      case 'open_unmoderated_caucus': {
        if (phase !== 'motion_window' || state.activeSession !== null) throw Object.assign(new Error('A session is already active or the phase is not the motion window.'), { code: 'invalid_request' });
        const bounds = scenario.procedure.configuration.unmoderatedCaucus;
        if (command.totalDurationSeconds < bounds.minTotalSeconds || command.totalDurationSeconds > bounds.maxTotalSeconds) {
          throw Object.assign(new Error(`The duration must be within ${bounds.minTotalSeconds}-${bounds.maxTotalSeconds} seconds.`), { code: 'invalid_request' });
        }
        break;
      }
      case 'open_consultation_of_whole': {
        if (phase !== 'motion_window' || state.activeSession !== null) throw Object.assign(new Error('A session is already active or the phase is not the motion window.'), { code: 'invalid_request' });
        const bounds = scenario.procedure.configuration.consultationOfWhole;
        if (command.totalDurationSeconds < bounds.minTotalSeconds || command.totalDurationSeconds > bounds.maxTotalSeconds || command.turnDurationSeconds < bounds.minTurnSeconds || command.turnDurationSeconds > bounds.maxTurnSeconds) {
          throw Object.assign(new Error(`The duration must be within the scenario bounds (${bounds.minTotalSeconds}-${bounds.maxTotalSeconds}s total, ${bounds.minTurnSeconds}-${bounds.maxTurnSeconds}s turns).`), { code: 'invalid_request' });
        }
        break;
      }
      case 'open_draft_resolution_presentation': {
        if (phase !== 'motion_window' || state.activeSession !== null) throw Object.assign(new Error('A session is already active or the phase is not the motion window.'), { code: 'invalid_request' });
        const approved = this.documents.listApprovedDraftResolutionIds(run.id);
        if (!approved.includes(command.draftResolutionId)) throw Object.assign(new Error('The document is not an approved frozen draft resolution.'), { code: 'document_not_approved' });
        break;
      }
      case 'recognize_cotw_speaker': {
        if (state.activeSession?.kind !== 'consultation_of_whole') throw Object.assign(new Error('No consultation of the whole is active.'), { code: 'invalid_request' });
        if (!delegates.some((delegate) => delegate.id === command.delegateId)) throw Object.assign(new Error('The delegate is not on the roster.'), { code: 'invalid_request' });
        break;
      }
      case 'close_active_session': {
        if (state.activeSession === null) throw Object.assign(new Error('No active session to close.'), { code: 'invalid_request' });
        break;
      }
      case 'approve_draft_resolution': {
        const document = this.documents.get(run.id, command.documentId);
        if (!document || !canTransitionStatus(document.status, 'approved') || document.currentRevision !== command.expectedRevision) {
          throw Object.assign(new Error('The document cannot be approved at that revision.'), { code: 'invalid_request' });
        }
        break;
      }
      case 'reject_draft_resolution': {
        const document = this.documents.get(run.id, command.documentId);
        const target = command.revisable ? 'active' : 'rejected';
        if (!document || !canTransitionStatus(document.status, target) || document.currentRevision !== command.expectedRevision) {
          throw Object.assign(new Error('The document cannot be rejected at that revision.'), { code: 'invalid_request' });
        }
        break;
      }
      case 'adjourn_committee': {
        if (run.status === 'completed' || run.status === 'failed') throw Object.assign(new Error('The committee is already adjourned.'), { code: 'invalid_request' });
        break;
      }
    }
  }

  /** The command's session-opening motion (mirrors the passed-motion path). */
  private motionFor(command: ProcedureChairCommand, runId: string): MotionView {
    const payload = ((): NonNullable<import('../../contracts/src/index.js').MotionInput> => {
      switch (command.action) {
        case 'open_unmoderated_caucus': return { motionType: 'unmoderated_caucus', purpose: command.purpose, totalDurationSeconds: command.totalDurationSeconds };
        case 'open_consultation_of_whole': return { motionType: 'consultation_of_whole', topic: command.topic, totalDurationSeconds: command.totalDurationSeconds, turnDurationSeconds: command.turnDurationSeconds };
        case 'open_draft_resolution_presentation': return { motionType: 'present_draft_resolution', draftResolutionId: command.draftResolutionId };
        default: throw new Error('Not a session-opening command.');
      }
    })();
    return { id: 'chair_command', runId, proposerDelegateId: 'chair', motionType: payload.motionType, payload, payloadHash: motionPayloadHash(payload), validity: 'valid', rulingCode: null, rulingSummary: null, createdStepSeq: 0, createdAt: '' };
  }

  /** Deterministic plan: one system chair_ruling activity, ordered_single. */
  plan(command: ChairCommandView, input: { run: RunView; state: ProceduralState; workerEpoch: number; retryOrdinal?: number }): ResolutionPlan {
    const { run, workerEpoch, retryOrdinal = 1 } = input;
    const activities: PlannedActivity[] = [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', command.id)];
    return {
      runId: run.id,
      intendedStepSeq: run.stepSeq + 1,
      phaseBefore: run.phase,
      resolutionType: `chair_command:${command.commandType}`,
      commitPolicy: 'ordered_single',
      workerEpoch,
      retryOrdinal,
      activities,
    };
  }

  /** Execute the command against committed state; re-validates every
   * precondition and rejects the command atomically when the context
   * drifted. Returns the step decision (never bypasses the committer). */
  reduce(ctx: ChairCommandContext): StepDecision {
    const { run, state, command, delegates, scenario, documents, resolvePresentation } = ctx;
    const completed = (extraEffects: CommitEffects = {}): CommitEffects => ({ ...extraEffects, chairCommandResults: [{ commandId: command.id, status: 'completed' }] });
    const rejected = (code: string, summary: string): StepDecision => {
      const decision = { type: 'chair_command.rejected', summary, phase: run.phase, events: [event('system', 'chair.command_rejected', `The Chair command was rejected: ${summary}.`, null, { commandId: command.id, code })], effects: { chairCommandResults: [{ commandId: command.id, status: 'rejected' as const, rejectionCode: code, rejectionSummary: summary }] } };
      return decision;
    };
    switch (command.commandType) {
      case 'open_unmoderated_caucus':
      case 'open_consultation_of_whole':
      case 'open_draft_resolution_presentation': {
        const currentSession = state.activeSession;
        if (currentSession !== null) return rejected('session_already_active', 'A session is already active.');
        const activeSessionId = currentSession === null ? null : (currentSession as { id: string }).id;
        const motion = this.motionFor(command.payload, run.id);
        const validationContext: MotionValidationContext = {
          allowedMotionTypes: new Set(scenario.procedure.allowedMotionTypes),
          activeSessionId,
          approvedDraftResolutionIds: new Set(documents.listApprovedDraftResolutionIds(run.id)),
          implementedSessionKinds: registeredSessionKinds(),
          configuration: scenario.procedure.configuration,
        };
        const validation = validateMotion(motion.payload, validationContext);
        if (!validation.valid) return rejected('invalid_command', validation.message);
        state.sessionCount += 1;
        const session = sessionFromPassedMotion(motion, state.sessionCount, run.stepSeq + 1, resolvePresentation);
        // The motion is synthetic — the session's true origin is the Chair's
        // order, not a passed motion.
        session.origin = { type: 'chair_command', chairCommandId: command.id };
        state.activeSession = session;
        resetMotionWindowState(state);
        const label = command.commandType === 'open_unmoderated_caucus' ? 'unmoderated caucus' : command.commandType === 'open_consultation_of_whole' ? 'consultation of the whole' : 'draft resolution presentation';
        return {
          type: 'chair_command.opened', summary: `chair_command.opened (${command.commandType})`, phase: 'session_execution',
          events: [event('public', 'chair.session_opened', `The Chair opens a ${label} by order of the Chair.`, null, { commandId: command.id, sessionId: session.id })],
          effects: completed({ sessionOpens: [{ session }] }),
        };
      }
      case 'recognize_cotw_speaker': {
        const active = state.activeSession as (ProceduralState['activeSession'] & { kind: string; stage?: string }) | null;
        if (!active || active.kind !== 'consultation_of_whole') return rejected('no_cotw', 'No consultation of the whole is active.');
        const delegate = delegates.find((item) => item.id === (command.payload as { delegateId: string }).delegateId);
        if (!delegate) return rejected('unknown_delegate', 'The delegate is not on the roster.');
        active.currentSpeakerId = delegate.id;
        active.pendingFloorRequestIds = [delegate.id];
        active.emptyFloorCount = 0;
        active.stage = 'recognition';
        return {
          type: 'chair_command.recognized', summary: 'chair_command.recognized', phase: run.phase,
          events: [event('public', 'cotw.speaker_recognized', `The Chair recognizes ${delegate.country} by order of the Chair.`, delegate.id, { commandId: command.id })],
          effects: completed({ sessionUpdates: [{ sessionId: active.id, stage: 'recognition', remainingSeconds: (active as { remainingSeconds: number }).remainingSeconds, stateJson: JSON.stringify(active), status: 'active' }] }),
        };
      }
      case 'close_active_session': {
        if (state.activeSession === null) return rejected('no_active_session', 'No active session to close.');
        const active = state.activeSession as ActiveSession;
        // §remediation 9.2: the ACTIVE session's handler owns the teardown —
        // the Chair never nulls activeSession directly.
        const decision = this.forceCloseActiveSession(ctx, active);
        return { ...decision, effects: completed(decision.effects ?? {}) };
      }
      case 'approve_draft_resolution': {
        const payload = command.payload as { documentId: string; expectedRevision: number; assignedSymbol?: string };
        const document = documents.get(run.id, payload.documentId);
        if (!document || !canTransitionStatus(document.status, 'approved') || document.currentRevision !== payload.expectedRevision) {
          return rejected('document_not_approvable', 'The document cannot be approved at that revision.');
        }
        const assignedSymbol = (payload as { assignedSymbol?: string }).assignedSymbol;
        return {
          type: 'chair_command.approved', summary: 'chair_command.approved', phase: run.phase,
          events: [event('public', 'document.approved', `The Chair approves the draft resolution${assignedSymbol === undefined ? '' : ` under symbol ${assignedSymbol}`}.`, null, { commandId: command.id, documentId: payload.documentId, approvedRevision: payload.expectedRevision, ...(assignedSymbol === undefined ? {} : { assignedSymbol }) })],
          effects: completed({ documentStatusChanges: [{ documentId: payload.documentId, status: 'approved', editMode: 'frozen', submittedRevision: document.submittedRevision, submittedContentHash: document.submittedContentHash, rejectionCode: null, rejectionSummary: null, documentType: 'draft_resolution', ...(assignedSymbol === undefined ? {} : { assignedSymbol }) }] }),
        };
      }
      case 'reject_draft_resolution': {
        const payload = command.payload as { documentId: string; expectedRevision: number; rejectionCode: string; summary: string; revisable: boolean };
        const document = documents.get(run.id, payload.documentId);
        const target = payload.revisable ? 'active' : 'rejected';
        if (!document || !canTransitionStatus(document.status, target) || document.currentRevision !== payload.expectedRevision) {
          return rejected('document_not_rejectable', 'The document cannot be rejected at that revision.');
        }
        return {
          type: 'chair_command.rejected_document', summary: 'chair_command.rejected_document', phase: run.phase,
          events: [event('public', 'document.rejected', `The Chair rejects the draft resolution: ${payload.summary}`, null, { commandId: command.id, documentId: payload.documentId, rejectionCode: payload.rejectionCode, revisable: payload.revisable })],
          effects: completed({ documentStatusChanges: [{ documentId: payload.documentId, status: target, editMode: payload.revisable ? 'editable' : 'frozen', submittedRevision: null, submittedContentHash: null, rejectionCode: payload.rejectionCode, rejectionSummary: payload.summary, documentType: 'draft_resolution' }] }),
        };
      }
      case 'adjourn_committee': {
        // §remediation 9.6: adjournment FIRST executes the active session's
        // forced teardown, THEN completes the run — the same resolution.
        let events: StepEvent[] = [];
        let effects: CommitEffects = {};
        if (state.activeSession !== null) {
          const teardown = this.forceCloseActiveSession(ctx, state.activeSession as ActiveSession);
          events = teardown.events;
          effects = teardown.effects ?? {};
        }
        resetMotionWindowState(state);
        state.activeSession = null;
        return {
          type: 'run.completed', summary: 'run.completed', phase: 'run_complete', status: 'completed',
          events: [...events, event('public', 'committee.adjourned', `The Chair adjourns the committee: ${(command.payload as { reason: string }).reason}`, null, { commandId: command.id })],
          effects: completed({ ...effects }),
        };
      }
    }
  }

  /** §remediation 9.2: delegate the active session's forced closure to its
   * handler, with the session's open participation windows and committed
   * room facts supplied. The handler owns the teardown; the Chair command
   * records completion atomically with the closing resolution. */
  private forceCloseActiveSession(ctx: ChairCommandContext, active: ActiveSession): StepDecision {
    const handler = sessionHandlerFor(active.kind);
    const sessionWindows = this.store.participationWindowRows(ctx.run.id)
      .filter((row) => row.session_id === active.id && row.status === 'open')
      .map((row) => ({ id: String(row.id), kind: row.kind as ParticipationWindowKind }));
    return handler.forceClose({
      run: ctx.run,
      state: ctx.state,
      session: active,
      delegates: ctx.delegates,
      context: {
        pointsEnabled: ctx.scenario.procedure.allowPointsOfInformation,
        latestPublic: 0,
        priorEvents: 0,
        completion: ctx.scenario.procedure.completion,
        cotwEmptyFloor: ctx.scenario.procedure.cotwEmptyFloor,
        ...(ctx.rooms ? { rooms: ctx.rooms } : {}),
      },
      sessionWindows,
    });
  }
}
