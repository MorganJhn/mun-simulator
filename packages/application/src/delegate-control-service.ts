import { ConflictError, StaleExpectationError } from './errors.js';
/**
 * §Phase-7 controller-neutral delegate architecture.
 *
 * Delegates are controlled by an agent (default), a human principal, or an
 * assisted mix. The committee NEVER waits on a human: participation windows
 * are durable opportunities opened around agent worker loops; a human action
 * submission lands in the table and is consumed without blocking any worker.
 * Direct notes (delegate_messages) stay distinct from deliberation-room
 * messages. Every public event identifies the delegation, never the principal.
 */
import { createHash } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { DelegateControllerType, DelegateActionSubmission, DelegateControlAssignment, ParticipationWindowContext, ParticipationWindowKind, ParticipationWindowSettlementPolicy, ParticipationWindowStatus } from '../../contracts/src/index.js';
import { ToolSchemas, DocumentOperationBatchSchema, type ToolName } from '../../contracts/src/index.js';
import { Value } from '@sinclair/typebox/value';
import { permissionsForControllerType, type DelegateGrant } from './visibility.js';

export interface ParticipationWindowView {
  id: string;
  runId: string;
  kind: ParticipationWindowKind;
  phase: string;
  sessionId: string | null;
  settlementPolicy: ParticipationWindowSettlementPolicy;
  status: ParticipationWindowStatus;
  /** §remediation 8.4: authoritative window revision — submissions must
   * echo it; a stale echo is rejected. */
  revision: number;
  /** §remediation 8.3: the delegates whose response this window needs
   * (per the settlement policy), for the authorized UI. */
  requiredDelegateIds: string[];
  /** §remediation 8.3: delegates with a validated/consumed submission for
   * this window — derived from the authoritative submission rows. */
  receivedDelegateIds: string[];
  openedStepId: string;
  /** §remediation S4: opening step sequence resolved server-side (the
   * participation UI must not fetch run-wide step records to label a
   * window). */
  openedStepSeq: number | null;
  closedStepId: string | null;
  createdAt: string;
  updatedAt: string;
  /** §corrective S5: the TERMINAL TOOL's opportunity_id — distinct from the
   * durable window id. Null on legacy windows. */
  toolOpportunityId: string | null;
  /** §corrective S5: context version; a stale client submission carrying an
   * older version is rejected. */
  contextVersion: number;
  /** §corrective S5: the authoritative typed execution context (operator
   * surfaces only; never exported publicly). Null on legacy windows. */
  context: ParticipationWindowContext | null;
}

/** §remediation 6.2: the trusted authorization context for a human/assisted
 * submission. Resolved from the principal and the ACTIVE controller
 * assignment — never invented by request bodies. */
export interface AuthorizedDelegateActor {
  principalId: string;
  delegateId: string;
  controllerType: 'human' | 'assisted';
  assignmentId: string;
}

export interface DelegateMessageInput {
  runId: string;
  senderDelegateId: string;
  recipientKind: 'delegate' | 'group' | 'chair' | 'all';
  recipientJson: string;
  subject?: string;
  text: string;
  contextKind?: string;
  contextId?: string | null;
}

export interface DelegateControlServiceContext {
  /** resolve the currently committed step id (the anchor for notes/windows) */
  currentStepId(runId: string): string | null;
}

/** Windows are per-opportunity: the step key (intended step seq) keeps the
 * id deterministic and shared by every delegate loop of the same step. */
function windowId(runId: string, kind: string, stepKey: string | number): string {
  return `win_${runId}_${kind}_${stepKey}`;
}

export class DelegateControlService {
  constructor(private readonly store: HarnessDatabase, private readonly ctx: DelegateControlServiceContext) {}

  // ---------------------------------------------------------------------------
  // Controller assignments
  // ---------------------------------------------------------------------------

  /** §corrective S7 (§9.1): ALL controller writes flow through
   * changeDelegateController — this compatibility convenience resolves the
   * current step and performs the transition. */
  assignController(runId: string, delegateId: string, controllerType: DelegateControllerType, principalId: string | null = null, agentProfileId: string | null = null): DelegateControlAssignment {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    return this.changeDelegateController({ runId, delegateId, controllerType, principalId, agentProfileId, expectedStepSeq: run.stepSeq }) as DelegateControlAssignment;
  }

  /**
   * §audit CTRL-01 (§11): transition a delegate's controller in ONE atomic
   * transaction — the current active/scheduled assignment is ended at the
   * current step and the new one inserted, so exactly one effective
   * controller exists at any moment and the history is preserved. A change
   * to 'agent' with no existing effective assignment is a no-op (agent is
   * the default; a redundant scheduled agent row would never take effect).
   * `expectedStepSeq` rejects stale transitions (optimistic concurrency).
   */
  changeDelegateController(input: { runId: string; delegateId: string; controllerType: DelegateControllerType; principalId?: string | null; agentProfileId?: string | null; expectedStepSeq: number }): DelegateControlAssignment | null {
    return this.store.transaction(() => {
      const run = this.store.getRun(input.runId);
      if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
      const delegate = this.store.delegates(input.runId).find((item) => item.id === input.delegateId);
      if (!delegate) throw Object.assign(new Error('The delegate is not on the roster.'), { code: 'invalid_request' });
      if (input.expectedStepSeq !== run.stepSeq) {
        // §corrective S7 (§9.3): the typed stale error, never `invalid_request`
        // reinterpreted as 409 in a single route.
        throw new StaleExpectationError(`Stale controller transition: run is at step ${run.stepSeq}, expected ${input.expectedStepSeq}.`);
      }
      const existing = this.store.effectiveControlAssignmentRows(input.runId, input.delegateId).find((row) => (row.status as string) === 'active' || (row.status as string) === 'scheduled');
      if (!existing && input.controllerType === 'agent') {
        // Already agent-controlled; nothing to persist (agent is the default).
        return null;
      }
      if (existing) this.store.setControlAssignmentEnded(existing.id as string, run.stepSeq);
      const prior = this.controlAssignmentRows(input.runId, input.delegateId).length;
      const id = `asg_${input.runId}_${input.delegateId}_${run.stepSeq}_t${prior + 1}`;
      const status: 'scheduled' | 'active' = input.controllerType === 'agent' ? 'scheduled' : 'active';
      try {
        this.store.insertDelegateControlAssignment({ id, runId: input.runId, delegateId: input.delegateId, controllerType: input.controllerType, principalId: input.principalId ?? null, agentProfileId: input.agentProfileId ?? null, activeFromStepSeq: run.stepSeq, activeThroughStepSeq: null, status });
      } catch (error) {
        // §corrective S7 (§9.6): a racing transition (other process) violated
        // uq_delegate_control_effective — surface the typed conflict.
        if (error instanceof Error && (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw new ConflictError(`Concurrent controller transition for delegate ${input.delegateId} (another process won).`);
        }
        throw error;
      }
      return this.controlAssignmentRows(input.runId, input.delegateId).find((row) => row.id === id) as unknown as DelegateControlAssignment;
    });
  }

  /** End an active assignment (its delegate returns to agent control). */
  endAssignment(runId: string, assignmentId: string): DelegateControlAssignment {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const row = this.controlAssignmentRows(runId).find((item) => item.id === assignmentId);
    if (!row) throw Object.assign(new Error('Assignment not found'), { code: 'not_found' });
    this.store.setControlAssignmentEnded(assignmentId, run.stepSeq);
    return this.controlAssignmentRows(runId).find((item) => item.id === assignmentId) as unknown as DelegateControlAssignment;
  }

  controlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return this.store.controlAssignmentRows(runId, delegateId).map((row) => ({
      id: row.id, runId: row.run_id, delegateId: row.delegate_id,
      controllerType: row.controller_type, principalId: row.principal_id, agentProfileId: row.agent_profile_id,
      activeFromStepSeq: row.active_from_step_seq, activeThroughStepSeq: row.active_through_step_seq,
      status: row.status, createdAt: row.created_at,
    }));
  }

  /** The controller type currently governing a delegate (agent default). */
  controllerTypeOf(runId: string, delegateId: string): DelegateControllerType {
    const row = this.store.effectiveControlAssignmentRows(runId, delegateId).find((item) => item.status === 'active');
    return (row?.controller_type as DelegateControllerType) ?? 'agent';
  }

  /** §remediation 7.4: the controller governing a delegate AT a specific
   * step — assignments have explicit effective step ranges and a change
   * takes effect only at the boundary. `activeThroughStepSeq` is inclusive;
   * an ended assignment returns control to the agent. */
  controllerAtStep(runId: string, delegateId: string, stepSeq: number): DelegateControllerType {
    const covering = this.store.effectiveControlAssignmentRows(runId, delegateId).find((row) => {
      if (row.status !== 'active' && row.status !== 'scheduled') return false;
      const from = Number(row.active_from_step_seq);
      if (stepSeq < from) return false;
      const through = row.active_through_step_seq === null || row.active_through_step_seq === undefined ? Number.POSITIVE_INFINITY : Number(row.active_through_step_seq);
      return stepSeq <= through;
    });
    return (covering?.controller_type as DelegateControllerType) ?? 'agent';
  }

  /**
   * §remediation: the authoritative delegate grants for a principal. A human
   * or assisted controller assignment grants the principal the full
   * permission set for its (run, delegate). Ended or scheduled assignments
   * grant nothing (a scheduled controller has not yet taken effect; an ended
   * one has surrendered authority).
   */
  delegateGrantsFor(principalId: string): DelegateGrant[] {
    const rows = this.store.principalGrantRows(principalId);
    return rows.map((row) => ({
      runId: row.run_id,
      delegateId: row.delegate_id,
      permissions: permissionsForControllerType(row.controller_type as 'human' | 'assisted'),
    }));
  }

  // ---------------------------------------------------------------------------
  // Participation windows
  // ---------------------------------------------------------------------------

  /** Open a durable opportunity. Never blocks; the agent loop continues.
   * `stepKey` scopes the window to one opportunity (the intended step seq);
   * without it the window is keyed by its creation ordinal. Returns whether
   * this call created the window (only the creator settles it).
   * §corrective S5: `toolOpportunityId` is the TERMINAL TOOL's
   * `opportunity_id` — the durable window id and the tool opportunity id
   * are distinct identities; `context` is the authoritative typed
   * execution context the client needs to build the terminal tool call. */
  openWindow(runId: string, kind: ParticipationWindowKind, settlementPolicy: ParticipationWindowSettlementPolicy, sessionId: string | null = null, stepKey?: string | number, requiredDelegateIds: string[] = [], toolOpportunityId?: string, context?: ParticipationWindowContext): { window: ParticipationWindowView; created: boolean } {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const rows = this.store.participationWindowRows(runId);
    const key = stepKey ?? rows.filter((row) => row.kind === kind).length + 1;
    const id = windowId(runId, kind, key);
    const existing = rows.find((row) => row.id === id);
    if (existing) return { window: this.windowView(existing, this.store.submissionResponderSets(runId)), created: false };
    this.store.insertParticipationWindow({ id, runId, kind, phase: run.phase, sessionId, settlementPolicy, status: 'open', openedStepId: this.ctx.currentStepId(runId), requiredDelegateIds: JSON.stringify([...new Set(requiredDelegateIds)]), toolOpportunityId: toolOpportunityId ?? null, contextVersion: 1, contextJson: context === undefined ? '{}' : JSON.stringify(context) });
    const row = this.store.participationWindowRows(runId).find((item) => item.id === id);
    if (!row) throw new Error(`Participation window ${id} not found`);
    return { window: this.windowView(row, this.store.submissionResponderSets(runId)), created: true };
  }

  settleWindow(runId: string, windowId: string, status: 'settled' | 'cancelled' | 'ready_to_settle' | 'settling' | 'expired'): ParticipationWindowView {
    this.store.settleParticipationWindow(windowId, status, this.ctx.currentStepId(runId));
    return this.windowView(this.store.participationWindowRows(runId).find((row) => row.id === windowId)!, this.store.submissionResponderSets(runId));
  }

  windows(runId: string, status?: ParticipationWindowStatus): ParticipationWindowView[] {
    // §audit PERF-02: one grouped responder-set query for the whole projection.
    const responderSets = this.store.submissionResponderSets(runId);
    return this.store.participationWindowRows(runId, status).map((row) => this.windowView(row, responderSets));
  }

  window(runId: string, windowId: string): ParticipationWindowView | null {
    const row = this.store.participationWindowRows(runId).find((item) => item.id === windowId);
    return row ? this.windowView(row, this.store.submissionResponderSets(runId)) : null;
  }

  private windowView(row: Record<string, unknown>, responderSets?: Map<string, string[]>): ParticipationWindowView {
    let requiredDelegateIds: string[] = [];
    try { requiredDelegateIds = JSON.parse(String(row.required_delegate_ids ?? '[]')) as string[]; } catch { requiredDelegateIds = []; }
    // §audit PERF-02: responder sets come from ONE grouped query shared by
    // every window of the projection — never O(W × S) submission loads.
    const receivedDelegateIds = responderSets?.get(String(row.id)) ?? [];
    const openedStepId = String(row.opened_step_id);
    // §corrective S5: the typed execution context travels with the window.
    // A malformed legacy blob degrades to null, never to a fabricated shape.
    let context: ParticipationWindowContext | null = null;
    const rawContext = String(row.context_json ?? '{}');
    if (rawContext !== '' && rawContext !== '{}') {
      try {
        const parsed = JSON.parse(rawContext) as Partial<ParticipationWindowContext>;
        if (typeof parsed === 'object' && parsed !== null && typeof parsed.kind === 'string' && typeof parsed.toolOpportunityId === 'string') context = parsed as ParticipationWindowContext;
      } catch { context = null; }
    }
    return {
      id: String(row.id),
      runId: String(row.run_id),
      kind: row.kind as ParticipationWindowKind,
      phase: String(row.phase),
      sessionId: row.session_id as string | null,
      settlementPolicy: row.settlement_policy as ParticipationWindowSettlementPolicy,
      status: row.status as ParticipationWindowStatus,
      revision: Number(row.revision ?? 1),
      requiredDelegateIds,
      receivedDelegateIds,
      openedStepId,
      // §remediation S4: the displayable opening step sequence travels with
      // the window so the participation UI never fetches run-wide step
      // records just to label an open action.
      openedStepSeq: this.store.openedStepSeq(openedStepId) ?? null,
      closedStepId: row.closed_step_id as string | null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      toolOpportunityId: row.tool_opportunity_id === null || row.tool_opportunity_id === undefined ? null : String(row.tool_opportunity_id),
      contextVersion: Number(row.context_version ?? 1),
      context,
    };
  }

  // ---------------------------------------------------------------------------
  // Delegate action submissions (human / assisted)
  // ---------------------------------------------------------------------------

  /**
   * §remediation 6.2: resolve the trusted actor for a principal acting as
   * `delegateId`. The ACTIVE human/assisted controller assignment is the
   * only authority — no active assignment means the principal cannot act.
   * The operator resolves through the same assignment (recorded as the
   * authorizing principal). Throws delegate_control_forbidden (403).
   */
  resolveActor(runId: string, delegateId: string, principalId: string | null): AuthorizedDelegateActor {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const assignment = this.store.controlAssignmentRows(runId, delegateId).find(
      (row) => (row.controller_type === 'human' || row.controller_type === 'assisted') && row.status === 'active',
    );
    if (!assignment) {
      throw Object.assign(new Error('No active human/assisted controller assignment governs this delegate.'), { code: 'delegate_control_forbidden' });
    }
    return {
      principalId: principalId ?? 'operator',
      delegateId,
      controllerType: assignment.controller_type as 'human' | 'assisted',
      assignmentId: String(assignment.id),
    };
  }

  /** §corrective S4: the ONE terminal tool a submission may carry per window
   * kind. A payload in provider form ({name, arguments}) must name this tool;
   * a plain payload is validated as this tool's arguments. */
  private static readonly TERMINAL_TOOL_FOR_WINDOW_KIND: Partial<Record<ParticipationWindowKind, ToolName>> = {
    motion_intent: 'raise_motion',
    procedural_vote: 'cast_vote',
    floor_request: 'request_floor',
    recognized_speech: 'give_speech',
    substream_room_turn: 'submit_room_turn',
    presentation_question: 'ask_draft_resolution_question',
    presentation_answer: 'answer_draft_resolution_question',
  };

  /** §corrective S4: server-authoritative payload validation. Every
   * backend-owned identity (opportunity id, ballot, room, document,
   * question, clause, revision) must come from the persisted window
   * context — never from client free text — and the payload must be the
   * window kind's exact terminal tool schema. An explicit decline
   * ({action:'no_action'}, any kind except the vote) is the agent-side
   * end_turn no_action contract and carries nothing client-invented. */
  private validateTerminalPayload(window: Record<string, unknown>, submission: { actionType: string; payload: unknown }, errors: string[]): void {
    if (submission.actionType !== String(window.kind)) errors.push(`Action type ${submission.actionType} does not match the window kind ${String(window.kind)}.`);
    const raw = submission.payload as Record<string, unknown> | null;
    const decline = typeof raw === 'object' && raw !== null && raw.action === 'no_action' && String(window.kind) !== 'procedural_vote';
    if (decline) return;
    const expected = DelegateControlService.TERMINAL_TOOL_FOR_WINDOW_KIND[String(window.kind) as ParticipationWindowKind];
    if (!expected) {
      if (String(window.kind) === 'document_action') {
        // §corrective S4/§5: document-operation windows (not opened by the
        // engine today) carry a DocumentOperationBatchSchema value — every
        // operation (including set_topic) maps 1:1 to DocumentOperationSchema.
        if (!Value.Check(DocumentOperationBatchSchema, raw ?? {})) errors.push('The submission payload is not a valid document operation batch.');
      } else {
        errors.push(`No terminal tool contract is defined for window kind ${String(window.kind)}.`);
        return;
      }
    } else {
      let toolName: ToolName;
      let args: Record<string, unknown>;
      if (typeof raw === 'object' && raw !== null && typeof raw.name === 'string' && 'arguments' in raw) {
        toolName = raw.name as ToolName;
        args = (raw.arguments ?? {}) as Record<string, unknown>;
      } else {
        toolName = expected;
        args = (raw ?? {}) as Record<string, unknown>;
      }
      if (toolName !== expected) errors.push(`The submission names tool ${toolName}, but window kind ${String(window.kind)} requires ${expected}.`);
      // Capture before the schema guard narrows `args` to the tool union.
      const opportunityId = args.opportunity_id;
      if (!Value.Check(ToolSchemas[expected], args)) errors.push('The submission payload does not conform to the terminal tool schema for this window.');
      if (opportunityId !== String(window.tool_opportunity_id ?? '')) errors.push('The payload opportunity_id does not match the open window opportunity.');
      this.validateContextIds(window, args, errors);
    }
  }

  /** §corrective S4: cross-check backend-owned ids/revisions in the payload
   * against the window's persisted authoritative context_json. A legacy
   * window without context still passes (schema + opportunity checks apply). */
  private validateContextIds(window: Record<string, unknown>, args: Record<string, unknown>, errors: string[]): void {
    let ctx: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(String(window.context_json ?? '{}')) as unknown;
      ctx = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
    } catch { ctx = null; }
    if (!ctx || Object.keys(ctx).length === 0) return;
    switch (String(window.kind)) {
      case 'motion_intent': {
        const allowed = Array.isArray(ctx.allowedMotionTypes) ? (ctx.allowedMotionTypes as string[]) : [];
        if (typeof args.motion_type === 'string' && !allowed.includes(args.motion_type)) errors.push('The motion type is not permitted for this window.');
        if (args.motion_type === 'present_draft_resolution') {
          const approved = Array.isArray(ctx.approvedDraftResolutions) ? (ctx.approvedDraftResolutions as Array<{ id: string }>) : [];
          if (typeof args.draft_resolution_id !== 'string' || !approved.some((doc) => doc.id === args.draft_resolution_id)) errors.push('The draft resolution is not an approved presentation choice for this window.');
        }
        break;
      }
      case 'procedural_vote': {
        if (typeof ctx.ballotId === 'string' && args.ballot_id !== ctx.ballotId) errors.push('The ballot does not match the window context.');
        break;
      }
      case 'substream_room_turn': {
        if (typeof ctx.roomId === 'string' && args.room_id !== ctx.roomId) errors.push('The room does not match the window context.');
        break;
      }
      case 'presentation_question': {
        if (typeof ctx.draftResolutionId === 'string' && args.draft_resolution_id !== ctx.draftResolutionId) errors.push('The draft resolution does not match the window context.');
        if (typeof args.clause_id === 'string' && Array.isArray(ctx.clauseOptions) && !(ctx.clauseOptions as Array<{ id: string }>).some((clause) => clause.id === args.clause_id)) errors.push('The cited clause is not part of the presented draft resolution.');
        break;
      }
      case 'presentation_answer': {
        if (typeof ctx.draftResolutionId === 'string' && args.draft_resolution_id !== ctx.draftResolutionId) errors.push('The draft resolution does not match the window context.');
        if (typeof ctx.questionId === 'string' && args.question_id !== ctx.questionId) errors.push('The question does not match the window context.');
        break;
      }
      case 'document_action': {
        if (typeof ctx.documentId === 'string' && args.document_id !== undefined && args.document_id !== ctx.documentId) errors.push('The document does not match the window context.');
        if (typeof ctx.currentRevision === 'number' && typeof args.expected_document_revision === 'number' && args.expected_document_revision !== ctx.currentRevision) errors.push('The document revision does not match the window context.');
        // §corrective S5: every clause/subclause identity in the operations
        // must exist in the window context at the context's revision.
        const clauses = Array.isArray(ctx.clauses) ? (ctx.clauses as Array<{ id: string; revision: number; subclauses: Array<{ id: string; revision: number }> }>) : [];
        const operations = Array.isArray(args.operations) ? (args.operations as Array<Record<string, unknown>>) : [];
        for (const operation of operations) {
          const clauseId = typeof operation.clause_id === 'string' ? operation.clause_id : typeof operation.target_id === 'string' ? operation.target_id : null;
          if (clauseId !== null && !clauses.some((clause) => clause.id === clauseId)) errors.push(`The operation references clause ${clauseId}, which is not part of the window document.`);
          if (typeof operation.expected_clause_revision === 'number') {
            const clause = clauses.find((item) => item.id === clauseId);
            if (clause !== undefined && operation.expected_clause_revision !== clause.revision) errors.push('The operation clause revision does not match the window context.');
          }
          if (typeof operation.subclause_id === 'string') {
            const parent = clauses.find((item) => item.subclauses.some((sub) => sub.id === operation.subclause_id));
            if (parent === undefined) errors.push(`The operation references subclause ${String(operation.subclause_id)}, which is not part of the window document.`);
          }
          if (typeof operation.expected_subclause_revision === 'number' && typeof operation.subclause_id === 'string') {
            const sub = clauses.flatMap((item) => item.subclauses).find((item) => item.id === operation.subclause_id);
            if (sub !== undefined && operation.expected_subclause_revision !== sub.revision) errors.push('The operation subclause revision does not match the window context.');
          }
        }
        break;
      }
      // floor_request / recognized_speech carry no backend-owned id beyond
      // opportunity_id (checked in validateTerminalPayload).
    }
  }

  /** A human/assisted principal submits an action against an open opportunity.
   * Validated against committed state exactly; a rejected submission never
   * disturbs a running worker. Idempotent by command id. The actor is
   * re-validated against committed assignments — a fabricated actor, an
   * ended assignment, or a mismatched principal is rejected (403) before
   * anything is recorded. */
  submit(runId: string, actor: AuthorizedDelegateActor, submission: {
    opportunityId: string;
    delegateId: string;
    actionType: string;
    payload: unknown;
    expectedStepSeq: number;
    expectedPhase: string;
    expectedSessionId: string | null;
    expectedOpportunityRevision: number;
    /** §corrective S5: real OCC — the window context_version the client
     * echoed; a stale echo is rejected. */
    expectedContextVersion: number;
    commandId: string;
  }): DelegateActionSubmission {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    if (submission.delegateId !== actor.delegateId) {
      throw Object.assign(new Error('The submission delegate does not match the authorized actor.'), { code: 'delegate_control_forbidden' });
    }
    const assignment = this.store.controlAssignmentRows(runId, actor.delegateId).find((row) => row.id === actor.assignmentId);
    const operatorImpersonation = actor.principalId === 'operator';
    if (!assignment || assignment.status !== 'active' || (!operatorImpersonation && String(assignment.principal_id) !== actor.principalId) || !(assignment.controller_type === 'human' || assignment.controller_type === 'assisted')) {
      throw Object.assign(new Error('The actor assignment is no longer active or does not match the principal.'), { code: 'delegate_control_forbidden' });
    }
    const state = this.store.state(runId) as { activeSession: { id: string } | null };
    const window = this.store.participationWindowRows(runId, 'open').find((row) => row.id === submission.opportunityId);
    const errors: string[] = [];
    if (!window) errors.push('No open participation window matches the opportunity.');
    else {
      if (submission.expectedOpportunityRevision !== Number(window.revision ?? 1)) {
        errors.push(`Expected opportunity revision ${submission.expectedOpportunityRevision}; the window is at revision ${String(window.revision ?? 1)}.`);
      }
      // §corrective S5: real OCC — the echoed context version must equal the
      // window's current context version (a stale client context is
      // rejected; the backend stays authoritative).
      if (submission.expectedContextVersion !== Number(window.context_version ?? 1)) {
        errors.push(`Expected context version ${submission.expectedContextVersion}; the window context is at version ${String(window.context_version ?? 1)}.`);
      }
      // §corrective S4: exact terminal tool schema, exact opportunity id,
      // and backend-owned ids/revisions against the window context.
      this.validateTerminalPayload(window, submission, errors);
    }
    if (submission.expectedStepSeq !== run.stepSeq) errors.push(`Expected step ${submission.expectedStepSeq}; committed step is ${run.stepSeq}.`);
    if (submission.expectedPhase !== run.phase) errors.push(`Expected phase ${submission.expectedPhase}; committed phase is ${run.phase}.`);
    if (submission.expectedSessionId !== (state.activeSession?.id ?? null)) errors.push('The expected session does not match the active session.');
    const duplicate = this.store.submissionRows(runId, submission.delegateId).find((row) => row.command_id === submission.commandId);
    if (duplicate) {
      if (duplicate.payload_hash === sha256Canonical(submission.payload)) return duplicate as unknown as DelegateActionSubmission;
      throw new ConflictError('The command id was already used for a different submission.', 'idempotency_conflict');
    }
    const status = errors.length === 0 ? 'validated' : 'rejected';
    this.store.insertDelegateActionSubmission({
      id: `sub_${runId}_${submission.commandId}`,
      runId,
      opportunityId: submission.opportunityId,
      delegateId: submission.delegateId,
      actionType: submission.actionType,
      payloadJson: JSON.stringify(submission.payload),
      payloadHash: sha256Canonical(submission.payload),
      expectedStepSeq: submission.expectedStepSeq,
      expectedPhase: submission.expectedPhase,
      expectedSessionId: submission.expectedSessionId,
      expectedOpportunityRevision: submission.expectedOpportunityRevision,
      expectedContextVersion: submission.expectedContextVersion,
      principalId: actor.principalId,
      commandId: submission.commandId,
      status,
    });
    return this.store.submissionRows(runId, submission.delegateId).find((row) => row.command_id === submission.commandId) as unknown as DelegateActionSubmission;
  }

  consumeSubmission(runId: string, submissionId: string): DelegateActionSubmission {
    const row = this.store.submissionRows(runId).find((item) => item.id === submissionId);
    if (!row) throw Object.assign(new Error('Submission not found'), { code: 'not_found' });
    this.store.updateSubmissionStatus(submissionId, 'consumed', this.ctx.currentStepId(runId));
    return this.store.submissionRows(runId).find((item) => item.id === submissionId) as unknown as DelegateActionSubmission;
  }

  /** §remediation 7.2: the validated submission a delegate has landing on
   * the given window — the ONLY authority that lets a human/assisted step
   * commit. A rejected or consumed submission never counts. */
  validatedSubmissionFor(runId: string, delegateId: string, windowId: string): { submissionId: string; commandId: string; payload: unknown } | null {
    const row = this.store.submissionRows(runId, delegateId).find((item) => item.opportunity_id === windowId && item.status === 'validated');
    if (!row) return null;
    return { submissionId: String(row.id), commandId: String(row.command_id), payload: JSON.parse(String(row.payload_json)) as unknown };
  }

  /** §remediation 7.3: a private nonauthoritative suggestion from an
   * assisted controller's provider work — never a committable action. The
   * deterministic id makes repeated suggestion runs idempotent. */
  recordSuggestion(runId: string, delegateId: string, actionType: string, windowId: string, toolName: string, argumentsJson: Record<string, unknown>): void {
    const id = `sug_${runId}_${createHash('sha256').update(JSON.stringify({ delegateId, actionType, windowId, toolName, argumentsJson })).digest('hex').slice(0, 20)}`;
    this.store.insertDelegateSuggestion({ id, runId, delegateId, actionType, windowId, toolName, argumentsJson: JSON.stringify(argumentsJson), createdAt: new Date().toISOString() });
  }

  submissions(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return this.store.submissionRows(runId, delegateId);
  }

  // ---------------------------------------------------------------------------
  // Direct notes
  // ---------------------------------------------------------------------------

  /** A direct note is anchored to the latest committed step; it is distinct
   * from deliberation-room messages and never enters the public projection. */
  sendDirectNote(runId: string, input: DelegateMessageInput): Record<string, unknown> {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const delegate = this.store.delegates(runId).find((item) => item.id === input.senderDelegateId);
    if (!delegate) throw Object.assign(new Error('The sender is not on the roster.'), { code: 'invalid_request' });
    const stepId = this.ctx.currentStepId(runId);
    if (!stepId) throw Object.assign(new Error('No committed step anchors the note yet.'), { code: 'invalid_request' });
    const id = `note_${runId}_${sha256Canonical(input).slice(0, 16)}`;
    this.store.insertDelegateMessage({
      id,
      runId,
      contextKind: input.contextKind ?? 'direct_note',
      contextId: input.contextId ?? null,
      senderDelegateId: input.senderDelegateId,
      recipientKind: input.recipientKind,
      recipientJson: input.recipientJson,
      subject: input.subject ?? null,
      text: input.text,
      textHash: sha256Canonical({ text: input.text }),
      authorControllerType: this.controllerTypeOf(runId, input.senderDelegateId),
      authorPrincipalId: null,
      authorInvocationId: null,
      authorCommandId: null,
      committedStepId: stepId,
    });
    // Delivery log — one row per note, anchored to the same committed step.
    let recipientDelegateId: string | null = null;
    try { const parsed = JSON.parse(input.recipientJson) as { delegateId?: string }; if (typeof parsed.delegateId === 'string') recipientDelegateId = parsed.delegateId; } catch { /* recipient_json may be a bare label */ }
    this.store.insertDelegateMessageDelivery({ id: `dly_${id}`, runId, messageId: id, recipientDelegateId, recipientKind: input.recipientKind, deliveredStepId: stepId });
    return this.store.delegateMessageRows(runId, input.senderDelegateId).find((row) => row.id === id)!;
  }

  notes(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return this.store.delegateMessageRows(runId, delegateId);
  }
}
