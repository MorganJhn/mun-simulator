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
import type { DelegateControllerType, DelegateActionSubmission, DelegateControlAssignment, ParticipationWindowKind, ParticipationWindowSettlementPolicy, ParticipationWindowStatus } from '../../contracts/src/index.js';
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

  /** Assign a controller to a delegate. A scheduled assignment for a delegate
   * that has no active controller becomes active immediately; otherwise it
   * takes effect at the next opportunity. One active controller per delegate. */
  assignController(runId: string, delegateId: string, controllerType: DelegateControllerType, principalId: string | null = null, agentProfileId: string | null = null): DelegateControlAssignment {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const delegate = this.store.delegates(runId).find((item) => item.id === delegateId);
    if (!delegate) throw Object.assign(new Error('The delegate is not on the roster.'), { code: 'invalid_request' });
    const existing = this.controlAssignmentRows(runId, delegateId).find((row) => (row.status as string) === 'active' || (row.status as string) === 'scheduled');
    if (existing) {
      throw Object.assign(new Error(`Delegate ${delegateId} already has a ${existing.status as string} controller assignment.`), { code: 'invalid_request' });
    }
    const id = `asg_${runId}_${delegateId}_${run.stepSeq}`;
    const status: 'scheduled' | 'active' = controllerType === 'agent' ? 'scheduled' : 'active';
    this.store.insertDelegateControlAssignment({ id, runId, delegateId, controllerType, principalId, agentProfileId, activeFromStepSeq: run.stepSeq, activeThroughStepSeq: null, status });
    return this.controlAssignmentRows(runId, delegateId).find((row) => row.id === id) as unknown as DelegateControlAssignment;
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
        throw Object.assign(new Error(`Stale controller transition: run is at step ${run.stepSeq}, expected ${input.expectedStepSeq}.`), { code: 'invalid_request' });
      }
      const existing = this.controlAssignmentRows(input.runId, input.delegateId).find((row) => (row.status as string) === 'active' || (row.status as string) === 'scheduled');
      if (!existing && input.controllerType === 'agent') {
        // Already agent-controlled; nothing to persist (agent is the default).
        return null;
      }
      if (existing) this.store.setControlAssignmentEnded(existing.id as string, run.stepSeq);
      const prior = this.controlAssignmentRows(input.runId, input.delegateId).length;
      const id = `asg_${input.runId}_${input.delegateId}_${run.stepSeq}_t${prior + 1}`;
      const status: 'scheduled' | 'active' = input.controllerType === 'agent' ? 'scheduled' : 'active';
      this.store.insertDelegateControlAssignment({ id, runId: input.runId, delegateId: input.delegateId, controllerType: input.controllerType, principalId: input.principalId ?? null, agentProfileId: input.agentProfileId ?? null, activeFromStepSeq: run.stepSeq, activeThroughStepSeq: null, status });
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
    const row = this.controlAssignmentRows(runId, delegateId).find((item) => item.status === 'active');
    return (row?.controllerType as DelegateControllerType) ?? 'agent';
  }

  /** §remediation 7.4: the controller governing a delegate AT a specific
   * step — assignments have explicit effective step ranges and a change
   * takes effect only at the boundary. `activeThroughStepSeq` is inclusive;
   * an ended assignment returns control to the agent. */
  controllerAtStep(runId: string, delegateId: string, stepSeq: number): DelegateControllerType {
    const covering = this.controlAssignmentRows(runId, delegateId).find((row) => {
      if (row.status !== 'active' && row.status !== 'scheduled') return false;
      const from = Number(row.activeFromStepSeq);
      if (stepSeq < from) return false;
      const through = row.activeThroughStepSeq === null || row.activeThroughStepSeq === undefined ? Number.POSITIVE_INFINITY : Number(row.activeThroughStepSeq);
      return stepSeq <= through;
    });
    return (covering?.controllerType as DelegateControllerType) ?? 'agent';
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
   * this call created the window (only the creator settles it). */
  openWindow(runId: string, kind: ParticipationWindowKind, settlementPolicy: ParticipationWindowSettlementPolicy, sessionId: string | null = null, stepKey?: string | number, requiredDelegateIds: string[] = []): { window: ParticipationWindowView; created: boolean } {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'not_found' });
    const rows = this.store.participationWindowRows(runId);
    const key = stepKey ?? rows.filter((row) => row.kind === kind).length + 1;
    const id = windowId(runId, kind, key);
    const existing = rows.find((row) => row.id === id);
    if (existing) return { window: this.windowView(existing, this.store.submissionResponderSets(runId)), created: false };
    this.store.insertParticipationWindow({ id, runId, kind, phase: run.phase, sessionId, settlementPolicy, status: 'open', openedStepId: this.ctx.currentStepId(runId), requiredDelegateIds: JSON.stringify([...new Set(requiredDelegateIds)]) });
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
    else if (submission.expectedOpportunityRevision !== Number(window.revision ?? 1)) {
      errors.push(`Expected opportunity revision ${submission.expectedOpportunityRevision}; the window is at revision ${String(window.revision ?? 1)}.`);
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
