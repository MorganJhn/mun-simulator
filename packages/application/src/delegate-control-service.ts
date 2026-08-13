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
import { ToolSchemas, DocumentOperationBatchSchema, type ToolName, type DelegateControllerType, type DelegateActionSubmission, type DelegateControlAssignment, type ParticipationTerminalContract, type ParticipationWindowContext, type ParticipationWindowKind, type ParticipationWindowSettlementPolicy, type ParticipationWindowStatus } from '../../contracts/src/index.js';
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

export interface OperatorGuidanceView {
  id: string;
  delegateId: string;
  text: string;
  createdAt: string;
}

export interface DelegateControlServiceContext {
  /** resolve the currently committed step id (the anchor for notes/windows) */
  currentStepId(runId: string): string | null;
}

/** Windows are per-opportunity: the step key (intended step seq) keeps the
 * id deterministic and shared by every delegate loop of the same step. */
function windowId(runId: string, branchId: string, kind: string, stepKey: string | number): string {
  return `win_${runId}_${branchId}_${kind}_${stepKey}`;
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
      // v2 Task 8 (§10.3): durable ordinal from the delegate_control_assignment
      // namespace — never controlAssignmentRows().length + 1 (retries and
      // cross-branch transitions must not reuse or collide).
      const ordinal = this.store.identities.reserve(input.runId, 'delegate_control_assignment');
      const id = `asg_${input.runId}_${input.delegateId}_${run.stepSeq}_t${ordinal}`;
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
  openWindow(runId: string, kind: ParticipationWindowKind, settlementPolicy: ParticipationWindowSettlementPolicy, sessionId: string | null = null, stepKey?: string | number, requiredDelegateIds: string[] = [], toolOpportunityId?: string, context?: ParticipationWindowContext, openedAttemptId?: string): { window: ParticipationWindowView; created: boolean } {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    // v2 Task 8 (§10.2): the step key is REQUIRED — a deterministic
    // immutable opportunity identity (branch-qualified intended step seq).
    // The old rows.filter(...).length + 1 fallback derived durable window
    // ids from mutable collection size and could replay an abandoned
    // branch's window after rollback.
    if (stepKey === undefined) throw new Error(`Participation window ${kind} requires a step key.`);
    const rows = this.store.participationWindowRows(runId);
    const key = stepKey;
    if (!run.activeBranchId) throw new Error(`Participation window ${kind} requires an active branch.`);
    const id = windowId(runId, run.activeBranchId, kind, key);
    const existing = rows.find((row) => row.id === id);
    if (existing) return { window: this.windowView(existing, this.store.submissionResponderSets(runId)), created: false };
    this.store.insertParticipationWindow({ id, runId, kind, phase: run.phase, sessionId, settlementPolicy, status: 'open', branchId: run.activeBranchId, openedAttemptId: openedAttemptId ?? null, openedStepId: this.ctx.currentStepId(runId), requiredDelegateIds: JSON.stringify([...new Set(requiredDelegateIds)]), toolOpportunityId: toolOpportunityId ?? null, contextVersion: 1, contextJson: context === undefined ? '{}' : JSON.stringify(context) });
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

  /**
   * §corrective post-9afd2cc §11.1: parse the window's persisted
   * authoritative context. A malformed/legacy blob returns null — the
   * caller falls back to the conservative legacy contract.
   */
  private windowContext(
    window: Record<string, unknown>,
  ): ParticipationWindowContext | null {
    try {
      const parsed = JSON.parse(String(window.context_json ?? '{}')) as unknown;

      if (
        typeof parsed !== 'object'
        || parsed === null
        || !('kind' in parsed)
        || !('toolOpportunityId' in parsed)
      ) {
        return null;
      }

      return parsed as ParticipationWindowContext;
    } catch {
      return null;
    }
  }

  /**
   * §corrective post-9afd2cc §11.2: conservative legacy fallback for old
   * persisted rows without a terminalContract. It cannot infer COTW.
   */
  private legacyTerminalContract(
    windowKind: ParticipationWindowKind,
  ): ParticipationTerminalContract | null {
    switch (windowKind) {
      case 'motion_intent':
        return { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true };
      case 'procedural_vote':
        return { type: 'tool', primaryTool: 'cast_vote', allowNoAction: false };
      case 'floor_request':
        return { type: 'tool', primaryTool: 'request_floor', allowNoAction: true };
      case 'recognized_speech':
        return { type: 'tool', primaryTool: 'give_speech', allowNoAction: false };
      case 'substream_room_turn':
        return { type: 'tool', primaryTool: 'submit_room_turn', allowNoAction: false };
      case 'presentation_question':
        return { type: 'tool', primaryTool: 'ask_draft_resolution_question', allowNoAction: true };
      case 'presentation_answer':
        return { type: 'tool', primaryTool: 'answer_draft_resolution_question', allowNoAction: false };
      case 'document_action':
        return { type: 'document_operation_batch' };
    }
  }

  /**
   * §corrective post-9afd2cc §11.3: server-authoritative payload
   * normalization + validation. Returns the CANONICAL payload that is
   * actually persisted and consumed (never raw {action:'no_action'}).
   * Every backend-owned identity (opportunity id, ballot, room, document,
   * question, clause, revision) must come from the persisted window
   * context — never from client free text — and the payload must satisfy
   * the window's exact terminal contract. Invalid payloads never become
   * `validated`; the engine consumes only validated submissions.
   */
  private normalizeAndValidateTerminalPayload(
    window: Record<string, unknown>,
    submission: { actionType: string; payload: unknown },
    errors: string[],
  ): unknown {
    const windowKind = String(window.kind) as ParticipationWindowKind;

    if (submission.actionType !== windowKind) {
      errors.push(
        `Action type ${submission.actionType} does not match the window kind ${windowKind}.`,
      );
    }

    const context = this.windowContext(window);
    const contract = context?.terminalContract ?? this.legacyTerminalContract(windowKind);

    if (contract === null) {
      errors.push(`No terminal contract is defined for window kind ${windowKind}.`);
      return submission.payload;
    }

    const raw =
      typeof submission.payload === 'object' && submission.payload !== null
        ? submission.payload as Record<string, unknown>
        : {};

    if (contract.type === 'document_operation_batch') {
      if (!Value.Check(DocumentOperationBatchSchema, raw)) {
        errors.push('The submission payload is not a valid document operation batch.');
      }

      if (raw.opportunity_id !== String(window.tool_opportunity_id ?? '')) {
        errors.push('The payload opportunity_id does not match the open window opportunity.');
      }

      this.validateContextIds(window, raw, errors);
      return raw;
    }

    let toolName: ToolName;
    let args: Record<string, unknown>;

    /** Backward-compatible input; never persist raw {action:no_action}. */
    if (raw.action === 'no_action') {
      if (!contract.allowNoAction) {
        errors.push('This participation opportunity cannot be declined.');
      }

      toolName = 'end_turn';
      args = {
        opportunity_id: String(window.tool_opportunity_id ?? ''),
        outcome: 'no_action',
      };
    } else if (typeof raw.name === 'string' && 'arguments' in raw) {
      toolName = raw.name as ToolName;
      args =
        typeof raw.arguments === 'object' && raw.arguments !== null
          ? raw.arguments as Record<string, unknown>
          : {};
    } else {
      toolName = contract.primaryTool;
      args = raw;
    }

    const toolAllowed =
      toolName === contract.primaryTool
      || (contract.allowNoAction && toolName === 'end_turn');

    if (!toolAllowed) {
      errors.push(
        `The submission names tool ${toolName}, but this window allows ${contract.primaryTool}`
        + (contract.allowNoAction ? ' or canonical end_turn/no_action.' : '.'),
      );
    }

    if (
      toolName === 'end_turn'
      && (args.outcome !== 'no_action' || !contract.allowNoAction)
    ) {
      errors.push('Only end_turn with outcome no_action is permitted as a human decline.');
    }

    const schema = ToolSchemas[toolName];
    // Capture before the schema guard narrows `args` to the tool union.
    const payloadOpportunityId = args.opportunity_id;
    if (schema === undefined || !Value.Check(schema, args)) {
      errors.push('The submission payload does not conform to its canonical terminal tool schema.');
    }

    if (payloadOpportunityId !== String(window.tool_opportunity_id ?? '')) {
      errors.push('The payload opportunity_id does not match the open window opportunity.');
    }

    if (toolName !== 'end_turn') {
      this.validateContextIds(window, args, errors);
    }

    return {
      name: toolName,
      arguments: args,
    };
  }

  /** §corrective post-9afd2cc §12: cross-check backend-owned ids/revisions
   * in the payload against the window's persisted authoritative
   * context_json — operation-aware per window kind. A legacy window without
   * context still passes (schema + opportunity checks apply). */
  private validateContextIds(
    window: Record<string, unknown>,
    args: Record<string, unknown>,
    errors: string[],
  ): void {
    const context = this.windowContext(window);
    if (context === null) return;

    switch (context.kind) {
      case 'motion_intent': {
        const allowed = new Set(context.allowedMotionTypes);
        if (typeof args.motion_type === 'string' && !allowed.has(args.motion_type)) {
          errors.push('The motion type is not permitted for this window.');
        }

        if (args.motion_type === 'present_draft_resolution') {
          const eligible = new Set(
            context.approvedDraftResolutions.map((document) => document.id),
          );
          if (
            typeof args.draft_resolution_id !== 'string'
            || !eligible.has(args.draft_resolution_id)
          ) {
            errors.push('The draft resolution is not an approved presentation choice for this window.');
          }
        }
        break;
      }

      case 'procedural_vote': {
        if (args.ballot_id !== context.ballotId) {
          errors.push('The ballot does not match the window context.');
        }
        break;
      }

      case 'floor_request':
      case 'recognized_speech':
        break;

      case 'substream_room_turn': {
        if (args.room_id !== context.roomId) {
          errors.push('The room does not match the window context.');
        }

        const terminalAction =
          typeof args.terminal_action === 'string' ? args.terminal_action : '';

        if (!context.allowedTerminalActions.includes(terminalAction)) {
          errors.push('The room terminal action is not allowed by this window.');
        }

        const message =
          typeof args.message === 'object' && args.message !== null
            ? args.message as Record<string, unknown>
            : null;

        if (
          terminalAction === 'post_room_message'
          && (
            message === null
            || typeof message.text !== 'string'
            || message.text.trim() === ''
          )
        ) {
          errors.push('post_room_message requires a non-empty message.');
        }

        // Participation UI does not expose room administration yet.
        if (Array.isArray(args.room_actions) && args.room_actions.length > 0) {
          errors.push('Human participation room_actions are not enabled for this window contract.');
        }

        if (args.document_operation_batch !== undefined) {
          errors.push('Human participation document operation batches are not enabled for this room-turn window contract.');
        }

        const primary = context.primaryDocument;
        const allowedDocumentIds = new Set(primary === null ? [] : [primary.id]);
        const allowedClauseIds = new Set(primary?.clauseIds ?? []);

        if (message !== null) {
          const referencedDocuments = Array.isArray(message.referenced_document_ids)
            ? message.referenced_document_ids
            : [];

          for (const id of referencedDocuments) {
            if (typeof id !== 'string' || !allowedDocumentIds.has(id)) {
              errors.push('The message references a document outside the authoritative room context.');
            }
          }

          const referencedClauses = Array.isArray(message.referenced_clause_ids)
            ? message.referenced_clause_ids
            : [];

          for (const id of referencedClauses) {
            if (typeof id !== 'string' || !allowedClauseIds.has(id)) {
              errors.push('The message references a clause outside the authoritative room context.');
            }
          }
        }
        break;
      }

      case 'presentation_question': {
        if (args.draft_resolution_id !== context.draftResolutionId) {
          errors.push('The draft resolution does not match the window context.');
        }

        if (typeof args.clause_id === 'string') {
          const allowed = new Set(context.clauseOptions.map((clause) => clause.id));
          if (!allowed.has(args.clause_id)) {
            errors.push('The cited clause is not part of the presented draft resolution.');
          }
        }
        break;
      }

      case 'presentation_answer': {
        if (args.draft_resolution_id !== context.draftResolutionId) {
          errors.push('The draft resolution does not match the window context.');
        }
        if (args.question_id !== context.questionId) {
          errors.push('The question does not match the window context.');
        }

        const allowedClauses = new Set(context.clauseOptions.map((clause) => clause.id));
        const cited = Array.isArray(args.cited_clause_ids) ? args.cited_clause_ids : [];

        for (const id of cited) {
          if (typeof id !== 'string' || !allowedClauses.has(id)) {
            errors.push('The answer cites a clause outside the presented draft resolution.');
          }
        }
        break;
      }

      case 'document_action':
        this.validateDocumentOperationContext(context, args, errors);
        break;
    }
  }

  /** §corrective post-9afd2cc §12: document-operation authority checks.
   * Creation IDs in add_clause/add_subclause MUST be new; mutation target
   * IDs MUST already exist; every revision must match the window context. */
  private validateDocumentOperationContext(
    context: Extract<ParticipationWindowContext, { kind: 'document_action' }>,
    args: Record<string, unknown>,
    errors: string[],
  ): void {
    if (args.document_id !== context.documentId) {
      errors.push('The document does not match the window context.');
    }

    if (args.expected_document_revision !== context.currentRevision) {
      errors.push('The document revision does not match the window context.');
    }

    const clauses = new Map(
      context.clauses.map((clause) => [clause.id, clause] as const),
    );

    const allSubclauses = new Map<
      string,
      { parentId: string; revision: number }
    >();

    for (const clause of context.clauses) {
      for (const subclause of clause.subclauses) {
        allSubclauses.set(subclause.id, {
          parentId: clause.id,
          revision: subclause.revision,
        });
      }
    }

    const operations = Array.isArray(args.operations)
      ? args.operations as Array<Record<string, unknown>>
      : [];

    const existingIdentity = (id: unknown): boolean =>
      typeof id === 'string' && (clauses.has(id) || allSubclauses.has(id));

    for (const operation of operations) {
      const type = String(operation.type ?? '');

      switch (type) {
        case 'set_title':
        case 'set_topic': {
          if (operation.expected_document_revision !== context.currentRevision) {
            errors.push(`${type} carries a stale document revision.`);
          }
          break;
        }

        case 'add_clause': {
          const newId = operation.clause_id;
          if (typeof newId !== 'string' || newId === '') {
            errors.push('add_clause requires a new clause id.');
            break;
          }
          if (existingIdentity(newId)) {
            errors.push(`add_clause id ${newId} already exists.`);
          }

          const after = operation.after_clause_id;
          if (after !== null) {
            const anchor = typeof after === 'string' ? clauses.get(after) : undefined;
            if (anchor === undefined) {
              errors.push('add_clause after_clause_id is not an existing clause.');
            } else if (anchor.section !== operation.section) {
              errors.push('add_clause anchor must be in the same clause section.');
            }
          }
          break;
        }

        case 'edit_clause':
        case 'delete_clause': {
          const id = typeof operation.clause_id === 'string' ? operation.clause_id : '';
          const clause = clauses.get(id);
          if (clause === undefined) {
            errors.push(`${type} references an unknown clause.`);
            break;
          }
          if (operation.expected_clause_revision !== clause.revision) {
            errors.push(`${type} carries a stale clause revision.`);
          }
          break;
        }

        case 'move_clause': {
          const id = typeof operation.clause_id === 'string' ? operation.clause_id : '';
          const clause = clauses.get(id);
          if (clause === undefined) {
            errors.push('move_clause references an unknown clause.');
            break;
          }

          const after = operation.after_clause_id;
          if (after === id) {
            errors.push('move_clause cannot anchor a clause after itself.');
            break;
          }

          if (after !== null) {
            const anchor = typeof after === 'string' ? clauses.get(after) : undefined;
            if (anchor === undefined) {
              errors.push('move_clause anchor is not an existing clause.');
            } else if (anchor.section !== clause.section) {
              errors.push('move_clause anchor must be in the same section.');
            }
          }
          break;
        }

        case 'add_subclause': {
          const parentId = typeof operation.clause_id === 'string' ? operation.clause_id : '';
          const parent = clauses.get(parentId);
          if (parent === undefined) {
            errors.push('add_subclause references an unknown parent clause.');
            break;
          }

          const newId = operation.subclause_id;
          if (typeof newId !== 'string' || newId === '') {
            errors.push('add_subclause requires a new subclause id.');
          } else if (existingIdentity(newId)) {
            errors.push(`add_subclause id ${newId} already exists.`);
          }

          const after = operation.after_subclause_id;
          if (after !== null) {
            const anchor = typeof after === 'string' ? allSubclauses.get(after) : undefined;
            if (anchor === undefined || anchor.parentId !== parentId) {
              errors.push('add_subclause anchor must be an existing subclause of the selected parent.');
            }
          }
          break;
        }

        case 'edit_subclause':
        case 'delete_subclause': {
          const parentId = typeof operation.clause_id === 'string' ? operation.clause_id : '';
          const subId = typeof operation.subclause_id === 'string' ? operation.subclause_id : '';
          const parent = clauses.get(parentId);
          const sub = allSubclauses.get(subId);

          if (parent === undefined || sub === undefined || sub.parentId !== parentId) {
            errors.push(`${type} references an unknown subclause or wrong parent clause.`);
            break;
          }

          if (operation.expected_subclause_revision !== sub.revision) {
            errors.push(`${type} carries a stale subclause revision.`);
          }
          break;
        }

        case 'comment': {
          if (!existingIdentity(operation.target_id)) {
            errors.push('comment target is not an existing clause or subclause.');
          }
          break;
        }
      }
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
    let normalizedPayload: unknown = submission.payload;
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
      // §corrective post-9afd2cc §13: the canonical terminal payload is
      // derived from the window's authoritative terminalContract and then
      // validated — the persisted form is what the engine consumes (COTW
      // submissions already name give_cotw_speech; no_action is normalized
      // to end_turn {opportunity_id, outcome:no_action}).
      normalizedPayload = this.normalizeAndValidateTerminalPayload(
        window,
        submission,
        errors,
      );
    }
    if (submission.expectedStepSeq !== run.stepSeq) errors.push(`Expected step ${submission.expectedStepSeq}; committed step is ${run.stepSeq}.`);
    if (submission.expectedPhase !== run.phase) errors.push(`Expected phase ${submission.expectedPhase}; committed phase is ${run.phase}.`);
    if (submission.expectedSessionId !== (state.activeSession?.id ?? null)) errors.push('The expected session does not match the active session.');
    const duplicate = this.store.submissionRows(runId, submission.delegateId).find((row) => row.command_id === submission.commandId);
    if (duplicate) {
      if (duplicate.payload_hash === sha256Canonical(normalizedPayload)) return duplicate as unknown as DelegateActionSubmission;
      throw new ConflictError('The command id was already used for a different submission.', 'idempotency_conflict');
    }
    const status = errors.length === 0 ? 'validated' : 'rejected';
    this.store.insertDelegateActionSubmission({
      id: `sub_${runId}_${submission.commandId}`,
      runId,
      opportunityId: submission.opportunityId,
      delegateId: submission.delegateId,
      actionType: submission.actionType,
      payloadJson: JSON.stringify(normalizedPayload),
      payloadHash: sha256Canonical(normalizedPayload),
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

  /** A direct note is branch-owned at the next branch position. It remains
   * distinct from deliberation-room messages and never enters public state. */
  sendDirectNote(runId: string, input: DelegateMessageInput): Record<string, unknown> {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const delegate = this.store.delegates(runId).find((item) => item.id === input.senderDelegateId);
    if (!delegate) throw Object.assign(new Error('The sender is not on the roster.'), { code: 'invalid_request' });
    const stepId = this.ctx.currentStepId(runId);
    if (!stepId) throw Object.assign(new Error('No committed step anchors the note yet.'), { code: 'invalid_request' });
    if (!run.activeBranchId) throw Object.assign(new Error('No active branch owns the note.'), { code: 'invalid_request' });
    const text = input.text.trim();
    if (!text || [...text].length > 4000) throw Object.assign(new Error('A note must contain between 1 and 4000 characters.'), { code: 'invalid_request' });
    if (input.subject !== undefined && [...input.subject].length > 160) throw Object.assign(new Error('A note subject cannot exceed 160 characters.'), { code: 'invalid_request' });
    let recipientDelegateIds: string[] = [];
    try {
      const parsed = JSON.parse(input.recipientJson) as unknown;
      if (Array.isArray(parsed)) recipientDelegateIds = parsed.filter((item): item is string => typeof item === 'string');
      else if (parsed && typeof parsed === 'object' && typeof (parsed as { delegateId?: unknown }).delegateId === 'string') recipientDelegateIds = [(parsed as { delegateId: string }).delegateId];
    } catch { /* The validation below reports an invalid recipient. */ }
    if (input.recipientKind === 'all') recipientDelegateIds = this.store.delegates(runId).map((item) => item.id).filter((id) => id !== input.senderDelegateId);
    recipientDelegateIds = [...new Set(recipientDelegateIds)];
    if ((input.recipientKind === 'delegate' || input.recipientKind === 'group') && recipientDelegateIds.length === 0) throw Object.assign(new Error('Select at least one delegate recipient.'), { code: 'invalid_request' });
    const rosterIds = new Set(this.store.delegates(runId).map((item) => item.id));
    if (recipientDelegateIds.some((id) => !rosterIds.has(id))) throw Object.assign(new Error('A note recipient is not on the roster.'), { code: 'invalid_request' });
    const branchStepSeq = run.stepSeq + 1;
    const id = `note_${sha256Canonical({ runId, branchId: run.activeBranchId, branchStepSeq, input: { ...input, text } }).slice(0, 24)}`;
    this.store.insertDelegateMessage({
      id,
      runId,
      contextKind: input.contextKind ?? 'direct_note',
      contextId: input.contextId ?? null,
      senderDelegateId: input.senderDelegateId,
      recipientKind: input.recipientKind,
      recipientJson: input.recipientJson,
      subject: input.subject ?? null,
      text,
      textHash: sha256Canonical({ text }),
      authorControllerType: this.controllerTypeOf(runId, input.senderDelegateId),
      authorPrincipalId: null,
      authorInvocationId: null,
      authorCommandId: null,
      branchId: run.activeBranchId,
      branchStepSeq,
      committedStepId: stepId,
    });
    // One durable delivery row per delegate recipient. Chair-only notes keep
    // one null-recipient audit row.
    if (recipientDelegateIds.length === 0) this.store.insertDelegateMessageDelivery({ id: `dly_${id}`, runId, messageId: id, recipientDelegateId: null, recipientKind: input.recipientKind, deliveredStepId: stepId });
    else for (const recipientDelegateId of recipientDelegateIds) this.store.insertDelegateMessageDelivery({ id: `dly_${id}_${recipientDelegateId}`, runId, messageId: id, recipientDelegateId, recipientKind: input.recipientKind, deliveredStepId: stepId });
    return this.store.delegateMessageRows(runId, input.senderDelegateId).find((row) => row.id === id)!;
  }

  notes(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return this.store.delegateMessageRows(runId, delegateId);
  }

  // ---------------------------------------------------------------------------
  // Operator guidance
  // ---------------------------------------------------------------------------

  /** Add a durable operator message to one active preparation session. The
   * next provider invocation receives it through the normal session history.
   * The dedicated id prefix keeps this intervention distinct from model and
   * delegate messages in the private audit record. */
  sendOperatorGuidance(runId: string, delegateId: string, text: string, commandId: string): OperatorGuidanceView {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    if (run.phase !== 'preparation') throw Object.assign(new Error('Operator guidance is only available during preparation.'), { code: 'invalid_request' });
    if (!this.store.delegates(runId).some((delegate) => delegate.id === delegateId)) {
      throw Object.assign(new Error('The delegate is not on the roster.'), { code: 'not_found' });
    }
    const message = text.trim();
    if (!message) throw Object.assign(new Error('Guidance text is required.'), { code: 'invalid_request' });
    const session = this.store.activeSessionInfo(runId, delegateId, 'preparation');
    if (!session) throw Object.assign(new Error('The delegate has no active preparation session.'), { code: 'invalid_request' });
    const createdAt = new Date().toISOString();
    const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
    const id = `pmsg_guidance_${runHash}_${createHash('sha256').update(`${delegateId}:${commandId}`).digest('hex').slice(0, 16)}`;
    const content = `OPERATOR_GUIDANCE\n${message}`;

    this.store.saveProviderMessage(
      id,
      runId,
      session.id,
      null,
      0,
      'user',
      content,
      JSON.stringify({ role: 'user', content }),
      null,
      null,
      null,
      null,
      'committed',
      createdAt,
    );
    return { id, delegateId, text: message, createdAt };
  }

  operatorGuidance(runId: string): OperatorGuidanceView[] {
    const sessionOwners = new Map<string, string>();
    for (const delegate of this.store.delegates(runId)) {
      const session = this.store.activeSessionInfo(runId, delegate.id, 'preparation');
      if (session) sessionOwners.set(session.id, delegate.id);
    }
    return (this.store.listProviderMessages(runId) as Array<Record<string, unknown>>)
      .filter((row) => String(row.id).startsWith('pmsg_guidance_') && row.record_state === 'committed')
      .flatMap((row) => {
        const delegateId = sessionOwners.get(String(row.session_id));
        if (!delegateId) return [];
        const content = String(row.normalized_content ?? '');
        return [{
          id: String(row.id),
          delegateId,
          text: content.replace(/^OPERATOR_GUIDANCE\n/, ''),
          createdAt: String(row.created_at),
        }];
      });
  }
}
