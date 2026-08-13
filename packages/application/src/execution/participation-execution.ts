/**
 * §12.7: participation execution — durable participation windows (open,
 * settlement plans, announcements), the human/assisted delegate answer
 * path, the authoritative window context builder, and submission
 * consumption. Owns the consumedSubmissions map and the DeferredAnswer
 * contract.
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged. The document repository is INJECTED (never constructed per
 * call); the live room-context override is read through a call-time getter.
 */
import { HarnessDatabase, SqliteDocumentRepository } from '../../../persistence/src/index.js';
import { parseRoomOpportunityId } from '../../../domain/src/deliberation-room.js';
import { MOTION_TYPE_VALUES, ROOM_TURN_TERMINAL_VALUES } from '../../../contracts/src/enums.js';
import type { DelegateView, InvocationReason, ParticipationWindowContext, ParticipationWindowKind, RunView, ToolName } from '../../../contracts/src/index.js';
import type { ActivityOutcome, CommitEffects } from '../../../domain/src/resolution-outcome.js';
import type { PlannedActivity } from '../../../domain/src/resolution-plan.js';
import { terminalToolForReason, windowKindForReason } from '../../../domain/src/invocation-registry.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { DelegateControlService } from '../delegate-control-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { ActivityLifecycleService } from './activity-lifecycle.js';
import type { ToolLoopService, ToolLoopResult } from './tool-loop.js';
import type { RoomContextOverride } from './prompt-context.js';

/** §remediation 7: a step that cannot commit yet — a human-controlled
 * delegate has no validated submission (or a delegate is durably paused,
 * §12.3). The attempt is abandoned, the window stays open, and the run
 * pauses until a submission lands or the operator continues the delegate. */
export type DeferredAnswer = { deferred: true; blockingReason: 'awaiting_delegate_input' | 'delegate_paused' };
export const isDeferredAnswer = (value: unknown): value is DeferredAnswer =>
  typeof value === 'object' && value !== null && (value as { deferred?: unknown }).deferred === true;
const DELEGATE_PAUSE_ABORT = Symbol('delegate_pause');

/** Normalize a human/assisted submission payload to the typed terminal tool
 * call for its action kind. The payload is either a full tool call
 * ({name, arguments}) or the plain terminal arguments (domain forms). */
function terminalToolCallFor(reason: InvocationReason, payload: unknown): { name: ToolName; arguments: Record<string, unknown> } {
  if (typeof payload === 'object' && payload !== null && 'name' in payload && typeof (payload as { name?: unknown }).name === 'string' && 'arguments' in payload) {
    const candidate = payload as { name: string; arguments?: unknown };
    return { name: candidate.name as ToolName, arguments: (candidate.arguments ?? {}) as Record<string, unknown> };
  }
  const name = terminalToolForReason(reason);
  if (!name) throw new Error(`No terminal tool contract for human reason ${reason}.`);
  // §remediation 7.2: an explicit decline submits the agent-side end_turn
  // contract (reducers read it as no_action / no vote).
  if (typeof payload === 'object' && payload !== null && (payload as { action?: unknown }).action === 'no_action' && reason !== 'procedural_vote') {
    return { name: 'end_turn', arguments: {} };
  }
  return { name, arguments: (payload ?? {}) as Record<string, unknown> };
}

/** §12.7: participation windows + human/assisted delegate answers. */
export class ParticipationExecutionService {
  /** §remediation 7.2: validated submissions consumed by this attempt —
   * committed atomically with the step via CommitEffects. */
  private readonly consumedSubmissions = new Map<string, string[]>();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly delegateControl: DelegateControlService | undefined,
    private readonly documents: SqliteDocumentRepository,
    private readonly activities: ActivityLifecycleService,
    private readonly toolLoop: ToolLoopService,
    /** Live room-context override (the facade's public field); read at call
     * time so the engine's in-flight snapshot is always current. */
    private readonly roomContext: () => RoomContextOverride,
  ) {}

  /** §remediation 7.2: the validated submissions consumed by this attempt
   * (deduplicated), to be committed atomically with the step. */
  pendingSubmissionConsumptions(ctx: AttemptContext): NonNullable<CommitEffects['submissionConsumptions']> {
    return (this.consumedSubmissions.get(ctx.attemptId) ?? []).map((id) => ({ id }));
  }

  private consumeSubmissionForAttempt(ctx: AttemptContext, submissionId: string): void {
    const existing = this.consumedSubmissions.get(ctx.attemptId) ?? [];
    if (!existing.includes(submissionId)) {
      this.consumedSubmissions.set(ctx.attemptId, [...existing, submissionId]);
      // §remediation S4: live participation state — the consuming attempt
      // announces the consumption so open participation surfaces refresh.
      const row = this.store.submissionRows(ctx.runId).find((item) => item.id === submissionId) as { delegate_id?: string; opportunity_id?: string } | undefined;
      this.spine.emit({ runId: ctx.runId, eventType: 'delegate.submission_updated', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', status: 'consumed', summary: 'Submission consumed.', payload: { submissionId, delegateId: row?.delegate_id ?? null, windowId: row?.opportunity_id ?? null, status: 'consumed' } });
    }
  }

  /** §remediation 7.2-7.4: the human/assisted delegate branch of a planned
   * activity — no provider invocation for a human controller; an assisted
   * controller produces a private nonauthoritative suggestion, and only a
   * validated human submission can commit. Returns a deferred marker when
   * no submission has landed yet. */
  async humanControlledOutcome(ctx: AttemptContext, run: RunView, delegate: DelegateView, activity: PlannedActivity, reason: InvocationReason, opportunityId: string): Promise<ActivityOutcome | DeferredAnswer> {
    if (!this.delegateControl) return { deferred: true, blockingReason: 'awaiting_delegate_input' };
    this.activities.startActivity(ctx, activity);
    const windowKind = windowKindForReason(reason);
    if (!windowKind) {
      // No durable opportunity for this action kind — the controller has
      // nothing to act on; the step cannot commit.
      return { deferred: true, blockingReason: 'awaiting_delegate_input' };
    }
    this.openParticipationWindow(ctx, run, windowKind, opportunityId);
    const submission = this.delegateControl.validatedSubmissionFor(run.id, delegate.id, `win_${run.id}_${windowKind}_${ctx.intendedStepSeq}`);
    if (submission) {
      this.consumeSubmissionForAttempt(ctx, submission.submissionId);
      const call = terminalToolCallFor(reason, submission.payload);
      this.activities.completeActivity(ctx, activity, { type: 'terminal_action', ref: `human_${submission.commandId}`, summary: `${reason} completed by human submission.` });
      return {
        activityId: activity.id,
        actorId: delegate.id,
        status: 'completed' as const,
        terminalAction: { id: `human_${submission.commandId}`, name: call.name, arguments: call.arguments },
        memoryWrites: [],
        sourceReads: 0,
        diagnostics: { safeOutcome: true, source: 'human' },
      };
    }
    if (this.delegateControl.controllerTypeOf(run.id, delegate.id) === 'assisted') {
      // Private nonauthoritative suggestion — provider work is staged but
      // never committed; the human submission remains the sole authority.
      const suggestion = await this.toolLoop.runToolLoop(ctx, run, delegate, reason, opportunityId, 0, 0, 0, false);
      const call = suggestion.toolCalls[0];
      if (call) {
        this.delegateControl.recordSuggestion(run.id, delegate.id, reason, opportunityId, call.name, call.arguments);
        this.activities.completeActivity(ctx, activity, { type: 'suggestion', ref: call.id, summary: `${reason} suggestion produced; awaiting human submission.` });
      }
    }
    return { deferred: true, blockingReason: 'awaiting_delegate_input' };
  }

  /** §corrective S5: derive the AUTHORITATIVE typed execution context at the
   * exact procedural point the opportunity opens. All non-user-authored
   * terminal-tool values (ballot id, room id, document head, clause ids,
   * revisions) come from committed state — never from client free text. */
  private buildWindowContext(run: RunView, windowKind: ParticipationWindowKind, opportunityId: string, sessionId: string | null): ParticipationWindowContext {
    const state = this.store.state(run.id) as {
      selectedMotionId: string | null;
      activeSession: {
        id: string;
        kind?: string;
        cycle?: number;
        draftResolutionId?: string;
        approvedRevision?: number;
        activeQuestionId?: string | null;
      } | null;
    };
    switch (windowKind) {
      case 'motion_intent': {
        // §corrective S5: approved/FROZEN drafts are the only presentable
        // choices — the UI shows a selector, never free text. The eligible
        // set is the repository's canonical query (approved + frozen +
        // submitted + approved step recorded), not a loose status filter.
        const eligibleIds = new Set(this.documents.listApprovedDraftResolutionIds(run.id));
        const approvedDraftResolutions: Array<{ id: string; title: string; revision: number }> = [];
        for (const document of this.documents.listAll(run.id)) {
          if (!eligibleIds.has(document.id)) continue;
          let title = document.id;
          let revision = 0;
          try {
            const revisionRow = this.documents.currentRevision(run.id, document.id);
            revision = revisionRow.revision;
            title = revisionRow.content.title || document.id;
          } catch { revision = 0; }
          approvedDraftResolutions.push({ id: document.id, title, revision });
        }
        // §corrective S5: allowedMotionTypes derives from the SCENARIO's
        // procedural contract (never the global enum) — and
        // present_draft_resolution is only presentable while eligible
        // approved/frozen drafts exist.
        const scenario = this.store.scenario(run.id);
        const scenarioAllowed = scenario?.procedure.allowedMotionTypes ?? MOTION_TYPE_VALUES;
        const allowedMotionTypes = scenarioAllowed.filter((motionType) => motionType !== 'present_draft_resolution' || approvedDraftResolutions.length > 0);
        return {
          kind: 'motion_intent',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'raise_motion',
            allowNoAction: true,
          },
          allowedMotionTypes,
          approvedDraftResolutions,
        };
      }
      case 'procedural_vote': {
        // §corrective S5: the REAL ballot id (the reducer's canonical
        // derivation for the ballot opening at the next step) replaces the
        // 'ballot_current' placeholder everywhere.
        const ballotId = state.selectedMotionId !== null && run.phase === 'motion_ballot'
          ? `${run.id}_bal_${String(run.stepSeq + 1).padStart(6, '0')}`
          : '';
        return {
          kind: 'procedural_vote',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'cast_vote',
            allowNoAction: false,
          },
          ballotId,
          motionId: state.selectedMotionId ?? '',
        };
      }
      case 'floor_request': {
        // §corrective post-9afd2cc §9.3: COTW floor windows require the
        // COTW terminal tool — window.kind alone is not authority.
        const cotw = state.activeSession?.kind === 'consultation_of_whole';

        return {
          kind: 'floor_request',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: cotw ? 'request_cotw_floor' : 'request_floor',
            allowNoAction: true,
          },
          sessionId: state.activeSession?.id ?? sessionId ?? '',
        };
      }
      case 'recognized_speech': {
        // §corrective post-9afd2cc §9.4: COTW speech windows require
        // give_cotw_speech — the exact terminal tool travels with context.
        const cotw = state.activeSession?.kind === 'consultation_of_whole';

        return {
          kind: 'recognized_speech',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: cotw ? 'give_cotw_speech' : 'give_speech',
            allowNoAction: false,
          },
          sessionId: state.activeSession?.id ?? sessionId ?? '',
        };
      }
      case 'substream_room_turn': {
        const parsed = parseRoomOpportunityId(opportunityId);
        const roomId = parsed?.roomId ?? '';
        const shared = this.roomContext()?.context;
        const cycle = this.roomContext()?.session?.cycle ?? state.activeSession?.cycle ?? 0;
        const latestRoomSeq = shared !== undefined && roomId !== ''
          ? (shared.latestMessages.get(roomId)?.roomSeq ?? this.store.roomLatestSeq(run.id, roomId))
          : this.store.roomLatestSeq(run.id, roomId);
        let primaryDocument: { id: string; currentRevision: number; clauseIds: string[] } | null = null;
        if (shared !== undefined && roomId !== '') {
          const link = shared.workspaceLinks.find((item) => item.roomId === roomId && item.isPrimary);
          if (link !== undefined) {
            const document = shared.documents.get(link.documentId);

            if (document !== undefined) {
              const revision =
                shared.documentRevisions.get(document.id)
                ?? document.currentRevision
                ?? 0;

              let clauseIds: string[] = [];

              try {
                const content = this.documents.currentRevision(run.id, document.id).content;

                clauseIds = [
                  ...content.preambulatoryClauses,
                  ...content.operativeClauses,
                ].flatMap((clause) => [
                  clause.id,
                  ...(clause.subclauses ?? []).map((subclause) => subclause.id),
                ]);
              } catch {
                clauseIds = [];
              }

              primaryDocument = {
                id: document.id,
                currentRevision: revision,
                clauseIds,
              };
            }
          }
        }
        // §corrective post-9afd2cc §9.5: human participation supports only
        // message/yield/leave — hidden room-management operations are not
        // exposed until the context carries their full authority.
        const humanTerminalActions = ROOM_TURN_TERMINAL_VALUES.filter(
          (value) =>
            value === 'post_room_message'
            || value === 'yield_room_turn'
            || value === 'leave_room',
        );
        return {
          kind: 'substream_room_turn',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'submit_room_turn',
            allowNoAction: false,
          },
          roomId,
          parentSessionId: state.activeSession?.id ?? sessionId ?? '',
          cycle,
          latestRoomSeq,
          allowedTerminalActions: humanTerminalActions,
          primaryDocument,
        };
      }
      case 'presentation_question':
      case 'presentation_answer': {
        const draftResolutionId = state.activeSession?.draftResolutionId ?? '';
        let revision = state.activeSession?.approvedRevision ?? 0;
        const clauseOptions: Array<{ id: string; label: string }> = [];
        if (draftResolutionId !== '') {
          try {
            const content = this.documents.currentRevision(run.id, draftResolutionId).content;
            revision = this.documents.currentRevision(run.id, draftResolutionId).revision;
            for (const clause of [...content.preambulatoryClauses, ...content.operativeClauses]) {
              clauseOptions.push({ id: clause.id, label: String(clause.text).slice(0, 80) || clause.id });
            }
          } catch { /* a missing revision degrades to empty clause options */ }
        }
        if (windowKind === 'presentation_question') {
          return {
            kind: 'presentation_question',
            toolOpportunityId: opportunityId,
            terminalContract: {
              type: 'tool',
              primaryTool: 'ask_draft_resolution_question',
              allowNoAction: true,
            },
            draftResolutionId,
            revision,
            clauseOptions,
          };
        }
        return {
          kind: 'presentation_answer',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'tool',
            primaryTool: 'answer_draft_resolution_question',
            allowNoAction: false,
          },
          draftResolutionId,
          revision,
          questionId: state.activeSession?.activeQuestionId ?? '',
          clauseOptions,
        };
      }
      case 'document_action': {
        // §corrective S5: document_action windows are not opened by the
        // engine today; the shape is ready for the session path that will.
        const documentId = state.activeSession?.draftResolutionId ?? '';
        let currentRevision = 0;
        let clauses: Array<{ id: string; section: 'preambulatory' | 'operative'; revision: number; subclauses: Array<{ id: string; revision: number }> }> = [];
        if (documentId !== '') {
          try {
            const revision = this.documents.currentRevision(run.id, documentId);
            currentRevision = revision.revision;
            clauses = [...revision.content.preambulatoryClauses.map((clause) => ({ ...clause, section: 'preambulatory' as const })), ...revision.content.operativeClauses.map((clause) => ({ ...clause, section: 'operative' as const }))]
              .map((clause) => ({ id: clause.id, section: clause.section, revision: clause.revision, subclauses: (clause.subclauses ?? []).map((subclause) => ({ id: subclause.id, revision: subclause.revision })) }));
          } catch { /* degraded to empty clause list */ }
        }
        return {
          kind: 'document_action',
          toolOpportunityId: opportunityId,
          terminalContract: {
            type: 'document_operation_batch',
          },
          documentId,
          currentRevision,
          clauses,
        };
      }
    }
  }

  /** §Phase-7: open the durable participation window for a step-kind
   * opportunity (shared by parallel delegates; idempotent). Returns the
   * window id when this call created it (creator announces the public
   * opportunity event). §remediation 8.3: the window records the required
   * responder set (from the plan's activities for that kind, or the
   * explicit delegate list on engine-side paths). §corrective S5: the
   * window also persists the terminal-tool opportunity id and the
   * authoritative execution context. */
  openParticipationWindow(ctx: AttemptContext, run: RunView, windowKind: ParticipationWindowKind, opportunityId: string, requiredDelegateIds?: string[]): string | undefined {
    if (!this.delegateControl) return undefined;
    const sessionId = (this.store.state(run.id) as { activeSession: { id: string } | null }).activeSession?.id ?? null;
    const required = requiredDelegateIds ?? this.requiredDelegatesForWindow(windowKind);
    const context = this.buildWindowContext(run, windowKind, opportunityId, sessionId);
    const { window, created } = this.delegateControl.openWindow(run.id, windowKind, windowKind === 'motion_intent' || windowKind === 'procedural_vote' ? 'all_required' : 'deadline', sessionId, ctx.intendedStepSeq, required, opportunityId, context, ctx.attemptId);
    if (created) {
      // §Phase-7: durable opportunities are announced on the public
      // stream — no private data (the window is not delegate-scoped).
      this.spine.emit({ runId: run.id, eventType: 'delegate.opportunity_opened', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', stepAttemptId: ctx.attemptId, status: 'open', summary: `${windowKind} opportunity opened.`, payload: { windowId: window.id, kind: windowKind, opportunityId, intendedStepSeq: ctx.intendedStepSeq } });
    }
    return created ? window.id : undefined;
  }

  /** §remediation 8.3: the delegates whose activities map to a window kind
   * — the window's required responders (plan paths). */
  private requiredDelegatesForWindow(windowKind: ParticipationWindowKind): string[] {
    const ids = new Set<string>();
    for (const activity of this.activities.plannedActivities()) {
      const reason = this.activities.activityReason[activity.activityType];
      if (reason && windowKindForReason(reason) === windowKind && activity.actorId) ids.add(activity.actorId);
    }
    return [...ids];
  }

  /** §remediation 8.1: window settlements for the plan's step — applied
   * atomically WITH the committing step via CommitEffects. Only windows
   * keyed to this step (intendedStepSeq) are included. */
  planWindowSettlements(ctx: AttemptContext, run: RunView, status: 'settled' | 'cancelled'): NonNullable<CommitEffects['participationWindowSettlements']> {
    if (!this.delegateControl) return [];
    const kinds = new Set<string>();
    for (const activity of this.activities.plannedActivities()) {
      const reason = this.activities.activityReason[activity.activityType];
      if (!reason) continue;
      const kind = windowKindForReason(reason);
      if (kind) kinds.add(kind);
    }
    const settlements: NonNullable<CommitEffects['participationWindowSettlements']> = [];
    if (!run.activeBranchId) return settlements;
    for (const kind of kinds) {
      const id = `win_${run.id}_${run.activeBranchId}_${kind}_${ctx.intendedStepSeq}`;
      const window = this.delegateControl.window(run.id, id);
      if (window && window.status === 'open') settlements.push({ id, status });
    }
    return settlements;
  }

  /** §remediation 8.1: cancel a step's windows directly (no commit on the
   * error/cancel path — the attempt is being torn down). */
  settlePlanWindowsDirect(ctx: AttemptContext, run: RunView, status: 'settled' | 'cancelled'): void {
    for (const settlement of this.planWindowSettlements(ctx, run, status)) {
      this.delegateControl?.settleWindow(run.id, settlement.id, status);
    }
  }

  /** Window settlements for an explicit kind set (engine-side motion/ballot
   * paths that do not flow through a plan's activity map). */
  windowSettlementsForKinds(ctx: AttemptContext, run: RunView, kinds: readonly ParticipationWindowKind[], status: 'settled' | 'cancelled'): NonNullable<CommitEffects['participationWindowSettlements']> {
    if (!this.delegateControl) return [];
    const settlements: NonNullable<CommitEffects['participationWindowSettlements']> = [];
    if (!run.activeBranchId) return settlements;
    for (const kind of kinds) {
      const id = `win_${run.id}_${run.activeBranchId}_${kind}_${ctx.intendedStepSeq}`;
      const window = this.delegateControl.window(run.id, id);
      if (window && window.status === 'open') settlements.push({ id, status });
    }
    return settlements;
  }

  /** Direct, non-transactional window settlement (error/cancel paths where
   * no commit follows). */
  settleWindowDirect(runId: string, windowId: string, status: 'settled' | 'cancelled'): void {
    this.delegateControl?.settleWindow(runId, windowId, status);
    // §remediation S4: live participation state — the UI must see the
    // settlement the moment it happens, not on the next step commit.
    this.announceWindowSettlements(runId, [{ id: windowId, status }]);
  }

  /** §remediation S4: announce windows settled ATOMICALLY with a committing
   * step (the commit-path settlements are applied inside the store
   * transaction, so they never flow through settleWindowDirect). */
  announceCommittedWindowSettlements(runId: string, settlements: NonNullable<CommitEffects['participationWindowSettlements']>): void {
    this.announceWindowSettlements(runId, settlements);
  }

  private announceWindowSettlements(runId: string, settlements: Array<{ id: string; status: string }>): void {
    for (const settlement of settlements) {
      this.spine.emit({ runId, eventType: 'delegate.window_closed', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', status: settlement.status, summary: `Participation window ${settlement.status}.`, payload: { windowId: settlement.id, status: settlement.status } });
    }
  }

  /** §12.3: durable per-delegate pause for conference opportunities. A
   * delegate already durably paused skips the provider call and DEFERS
   * (the attempt abandons, the run parks at the boundary, windows stay
   * open); a NEWER pause revision mid-call aborts the provider invocation
   * and defers the same way — an operator pause is never a provider
   * incident. Mirrors the preparation watcher (§6): the revision is
   * captured at opportunity start, so a stale pause can never cancel a
   * later opportunity after Continue. */
  async delegateToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, pointsEnabled = false): Promise<ToolLoopResult | DeferredAnswer> {
    const observed = this.store.delegateExecutionControl.observe(run.id, delegate.id);
    if (observed.desiredState === 'paused') return { deferred: true, blockingReason: 'delegate_paused' };
    const pauseController = new AbortController();
    const watcher = setInterval(() => {
      const current = this.store.delegateExecutionControl.observe(run.id, delegate.id);
      if (current.controlRevision > observed.controlRevision && current.desiredState === 'paused') pauseController.abort(DELEGATE_PAUSE_ABORT);
    }, 200);
    try {
      const result = await this.toolLoop.runToolLoop(ctx, run, delegate, reason, opportunityId, 0, 0, 0, pointsEnabled, pauseController.signal);
      const beforeCommit = this.store.delegateExecutionControl.observe(run.id, delegate.id);
      if (beforeCommit.controlRevision > observed.controlRevision && beforeCommit.desiredState === 'paused') return { deferred: true, blockingReason: 'delegate_paused' };
      return result;
    } catch (error) {
      if (pauseController.signal.reason === DELEGATE_PAUSE_ABORT) return { deferred: true, blockingReason: 'delegate_paused' };
      throw error;
    } finally {
      clearInterval(watcher);
    }
  }

  /** §remediation 7.2: the engine-side (non-plan) delegate answer — a
   * human/assisted controller submits through the durable window, an agent
   * controller runs the provider loop. Returns the tool-loop-shaped result
   * or a deferred marker. */
  async delegateAnswer(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, requiredDelegateIds?: string[]): Promise<ToolLoopResult | DeferredAnswer> {
    const windowKind = windowKindForReason(reason);
    if (!this.delegateControl || windowKind === null || this.delegateControl.controllerAtStep(run.id, delegate.id, ctx.intendedStepSeq) === 'agent') {
      return this.delegateToolLoop(ctx, run, delegate, reason, opportunityId);
    }
    this.openParticipationWindow(ctx, run, windowKind, opportunityId, requiredDelegateIds);
    const submission = this.delegateControl.validatedSubmissionFor(run.id, delegate.id, `win_${run.id}_${windowKind}_${ctx.intendedStepSeq}`);
    if (submission) {
      this.consumeSubmissionForAttempt(ctx, submission.submissionId);
      // The planned activity must reach a terminal state — the commit
      // fencing gate rejects any attempt with open activities.
      const activity = this.activities.activityFor(delegate.id, reason);
      this.activities.startActivity(ctx, activity);
      this.activities.completeActivity(ctx, activity, { type: 'terminal_action', ref: `human_${submission.commandId}`, summary: `${reason} completed by human submission.` });
      const call = terminalToolCallFor(reason, submission.payload);
      return {
        content: '',
        toolCalls: [{ id: `human_${submission.commandId}`, name: call.name, arguments: call.arguments }],
        rawRequest: { source: 'human' },
        rawResponse: { source: 'human', safeOutcome: true },
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        finishReason: 'tool_calls',
        modelContinuations: 0,
        sourceReads: 0,
        memoryWrites: [],
      };
    }
    if (this.delegateControl.controllerTypeOf(run.id, delegate.id) === 'assisted') {
      const suggestion = await this.delegateToolLoop(ctx, run, delegate, reason, opportunityId);
      if (isDeferredAnswer(suggestion)) return suggestion;
      const call = suggestion.toolCalls[0];
      if (call) this.delegateControl.recordSuggestion(run.id, delegate.id, reason, opportunityId, call.name, call.arguments);
    }
    return { deferred: true, blockingReason: 'awaiting_delegate_input' };
  }
}
