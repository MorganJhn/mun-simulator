/**
 * ParticipationRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: participation-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { now } from './database.js';
import type { Statement } from 'better-sqlite3';
import type { Sqlite } from './repositories.js';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';

export class ParticipationRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
    this.submissionResponderSetsStmt = this.db.prepare("SELECT opportunity_id, delegate_id FROM delegate_action_submissions WHERE run_id=? AND status IN ('validated','consumed','received') ORDER BY created_at,id");
  }
  /** §13.4: prepared once — hot query submissionResponderSets. */
  private readonly submissionResponderSetsStmt: Statement;
  /** §13.4: prepared-statement cache — hot effect writers never re-parse
   * SQL per commit (statements keyed by SQL text, matching the original
   * HarnessDatabase.stmt). */
  private readonly stmtCache = new Map<string, Statement>();
  private stmt(sql: string): Statement {
    let statement = this.stmtCache.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.stmtCache.set(sql, statement); }
    return statement;
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  insertParticipationWindow(record: { id: string; runId: string; kind: string; phase: string; sessionId: string | null; settlementPolicy: string; status: 'open' | 'ready_to_settle' | 'settling' | 'settled' | 'cancelled' | 'expired'; branchId: string; openedAttemptId?: string | null; openedStepId: string | null; revision?: number; requiredDelegateIds?: string; toolOpportunityId?: string | null; contextVersion?: number; contextJson?: string }): void {
    const timestamp = now();
    const revision = record.revision ?? 1;
    this.db.prepare('INSERT INTO participation_windows(id,run_id,kind,phase,session_id,settlement_policy,status,branch_id,opened_attempt_id,opened_step_id,revision,required_delegate_ids,tool_opportunity_id,context_version,context_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.kind, record.phase, record.sessionId, record.settlementPolicy, record.status, record.branchId, record.openedAttemptId ?? null, record.openedStepId, revision, record.requiredDelegateIds ?? '[]', record.toolOpportunityId ?? null, record.contextVersion ?? 1, record.contextJson ?? '{}', timestamp, timestamp);
  }

  /** §timeline-062 (§6.6): participation-window reads are ACTIVE-lineage
   * scoped — windows opened only in abandoned future never surface to
   * prompts; rows are preserved for audit. */
  participationWindowRows(runId: string, status?: string): Array<Record<string, unknown>> {
    const lineage = visibleLineageOf(this.db, runId);
    const base = status === undefined
      ? 'SELECT w.* FROM participation_windows w WHERE w.run_id=?'
      : 'SELECT w.* FROM participation_windows w WHERE w.run_id=? AND w.status=?';
    const params = status === undefined ? [runId] : [runId, status];
    if (lineage.length === 0) return this.db.prepare(base + ' ORDER BY w.created_at,w.id').all(...params) as Array<Record<string, unknown>>;
    const stepPredicate = visibleLineagePredicate('s', lineage);
    const attemptPredicate = lineage.map(() => '(a.branch_id=? AND a.intended_step_seq<=?)').join(' OR ') || '0=1';
    const attemptParams = lineage.flatMap((entry) => [entry.branchId, entry.throughStepSeq]);
    const activeBranchId = lineage[0]?.branchId;
    // Windows on the active branch are live. Ancestor windows need a durable
    // attempt position (or, for historical committed rows, opening step) at
    // or before that branch's fork cutoff. NULL ownership fails closed.
    return this.db.prepare(`${base} AND (
      w.branch_id=? OR
      (w.opened_attempt_id IS NOT NULL AND EXISTS (SELECT 1 FROM step_attempts a WHERE a.id=w.opened_attempt_id AND a.run_id=w.run_id AND (${attemptPredicate}))) OR
      (w.opened_attempt_id IS NULL AND w.opened_step_id IS NOT NULL AND EXISTS (SELECT 1 FROM resolution_steps s WHERE s.id=w.opened_step_id AND (${stepPredicate.sql})))
    ) ORDER BY w.created_at,w.id`).all(...params, activeBranchId, ...attemptParams, ...stepPredicate.params) as Array<Record<string, unknown>>;
  }

  settleParticipationWindow(windowId: string, status: string, closedStepId: string | null): void {
    this.db.prepare("UPDATE participation_windows SET status=?,closed_step_id=?,updated_at=? WHERE id=?").run(status, closedStepId, now(), windowId);
  }

  insertDelegateActionSubmission(record: { id: string; runId: string; opportunityId: string; delegateId: string; actionType: string; payloadJson: string; payloadHash: string; expectedStepSeq: number; expectedPhase: string; expectedSessionId: string | null; expectedOpportunityRevision: number; expectedContextVersion: number; principalId: string; commandId: string; status: 'received' | 'validated' | 'rejected' | 'consumed' }): void {
    this.db.prepare('INSERT INTO delegate_action_submissions(id,run_id,opportunity_id,delegate_id,action_type,payload_json,payload_hash,expected_step_seq,expected_phase,expected_session_id,expected_opportunity_revision,expected_context_version,principal_id,command_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.opportunityId, record.delegateId, record.actionType, record.payloadJson, record.payloadHash, record.expectedStepSeq, record.expectedPhase, record.expectedSessionId, record.expectedOpportunityRevision, record.expectedContextVersion, record.principalId, record.commandId, record.status, now());
  }

  updateSubmissionStatus(submissionId: string, status: 'validated' | 'rejected' | 'consumed', committedStepId: string | null): void {
    this.db.prepare('UPDATE delegate_action_submissions SET status=?,committed_step_id=? WHERE id=?').run(status, committedStepId, submissionId);
  }

  submissionRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_action_submissions WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_action_submissions WHERE run_id=? AND delegate_id=? ORDER BY created_at,id').all(runId, delegateId) as Array<Record<string, unknown>>;
  }

  /**
   * §audit PERF-02: responder sets grouped by opportunity in ONE query —
   * the participation-window projection's real lookup shape. Indexed by
   * (run_id, opportunity_id, status, delegate_id).
   */
  submissionResponderSets(runId: string): Map<string, string[]> {
    const rows = this.submissionResponderSetsStmt.all(runId) as Array<{ opportunity_id: string; delegate_id: string }>;
    const byWindow = new Map<string, string[]>();
    for (const row of rows) {
      const list = byWindow.get(row.opportunity_id) ?? [];
      if (!list.includes(row.delegate_id)) list.push(row.delegate_id);
      byWindow.set(row.opportunity_id, list);
    }
    return byWindow;
  }

  /** §corrective S9 (§11.3): ONLY consumed responses for the GIVEN windows —
   * the blocking predicate is consumed-specific, never a generic responder
   * query whose status set would include validated/received rows. */
  consumedResponderSets(runId: string, windowIds: string[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (windowIds.length === 0) return result;
    const placeholders = windowIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT opportunity_id, delegate_id FROM delegate_action_submissions WHERE run_id=? AND opportunity_id IN (${placeholders}) AND status='consumed'`).all(runId, ...windowIds) as Array<{ opportunity_id: string; delegate_id: string }>;
    for (const row of rows) {
      let set = result.get(row.opportunity_id);
      if (!set) { set = new Set(); result.set(row.opportunity_id, set); }
      set.add(row.delegate_id);
    }
    return result;
  }

  /** Phase E (§31): VALIDATED submissions grouped by their participation
   * window — a validated submission counts as an in-flight response for the
   * deferred-wake predicate (the next attempt consumes it). Non-room
   * windows use the window id AS the opportunity id; room opportunities
   * resolve to their window via delegate_action_opportunities.window_id. */
  validatedSubmissionResponderSets(runId: string, windowIds: string[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (windowIds.length === 0) return result;
    const placeholders = windowIds.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT COALESCE(o.window_id, s.opportunity_id) AS window_id, s.delegate_id
      FROM delegate_action_submissions s
      LEFT JOIN delegate_action_opportunities o ON o.id = s.opportunity_id
      WHERE s.run_id=? AND s.status='validated'
        AND COALESCE(o.window_id, s.opportunity_id) IN (${placeholders})
    `).all(runId, ...windowIds) as Array<{ window_id: string; delegate_id: string }>;
    for (const row of rows) {
      let set = result.get(row.window_id);
      if (!set) { set = new Set(); result.set(row.window_id, set); }
      set.add(row.delegate_id);
    }
    return result;
  }

  /** §corrective S9 (§11.2): open room opportunities (turn/question
   * responders) scoped to the given windows only. */
  openRoomOpportunityResponders(runId: string, windowIds: string[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (windowIds.length === 0) return result;
    const placeholders = windowIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT window_id, delegate_id FROM delegate_action_opportunities WHERE run_id=? AND window_id IN (${placeholders}) AND status='open'`).all(runId, ...windowIds) as Array<{ window_id: string; delegate_id: string }>;
    for (const row of rows) {
      let set = result.get(row.window_id);
      if (!set) { set = new Set(); result.set(row.window_id, set); }
      set.add(row.delegate_id);
    }
    return result;
  }

  /** §corrective S9 (§11.4): the controller type per delegate for the given
   * ids in ONE query — active-only, matching `controllerTypeOf` semantics
   * (a scheduled row is not yet effective). */
  effectiveControllers(runId: string, delegateIds: string[]): Map<string, string> {
    const result = new Map<string, string>();
    if (delegateIds.length === 0) return result;
    const placeholders = delegateIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT delegate_id, controller_type FROM delegate_control_assignments WHERE run_id=? AND delegate_id IN (${placeholders}) AND status='active'`).all(runId, ...delegateIds) as Array<{ delegate_id: string; controller_type: string }>;
    for (const row of rows) result.set(row.delegate_id, row.controller_type);
    return result;
  }

  insertDelegateMessageDelivery(record: { id: string; runId: string; messageId: string; recipientDelegateId: string | null; recipientKind: string; deliveredStepId: string }): void {
    this.db.prepare('INSERT INTO delegate_message_deliveries(id,run_id,message_id,recipient_delegate_id,recipient_kind,delivered_step_id,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.messageId, record.recipientDelegateId, record.recipientKind, record.deliveredStepId, now());
  }

  delegateMessageDeliveryRows(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM delegate_message_deliveries WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>;
  }

  insertDelegateMessage(record: { id: string; runId: string; contextKind: string; contextId: string | null; senderDelegateId: string; recipientKind: string; recipientJson: string; subject: string | null; text: string; textHash: string; authorControllerType: string; authorPrincipalId: string | null; authorInvocationId: string | null; authorCommandId: string | null; branchId: string; branchStepSeq: number; committedStepId: string }): void {
    this.db.prepare('INSERT INTO delegate_messages(id,run_id,context_kind,context_id,sender_delegate_id,recipient_kind,recipient_json,subject,text,text_hash,author_controller_type,author_principal_id,author_invocation_id,author_command_id,branch_id,branch_step_seq,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.contextKind, record.contextId, record.senderDelegateId, record.recipientKind, record.recipientJson, record.subject, record.text, record.textHash, record.authorControllerType, record.authorPrincipalId, record.authorInvocationId, record.authorCommandId, record.branchId, record.branchStepSeq, record.committedStepId, now());
  }

  /** §timeline-062 (§6.6): delegate-message reads are ACTIVE-lineage scoped —
   * messages committed on abandoned future branches are excluded from
   * prompts; their rows are preserved for audit. */
  delegateMessageRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    const lineage = visibleLineageOf(this.db, runId);
    const scope = delegateId === undefined
      ? ''
      : 'AND (m.sender_delegate_id=? OR m.recipient_json LIKE ?)';
    const params = delegateId === undefined ? [runId] : [runId, delegateId, '%"' + delegateId + '"%'];
    const rows = lineage.length === 0
      ? this.db.prepare(`SELECT m.* FROM delegate_messages m WHERE m.run_id=? ${scope} ORDER BY m.created_at,m.id`).all(...params) as Array<Record<string, unknown>>
      : (() => {
        const activeBranchId = lineage[0]?.branchId;
        const ancestorParams = lineage.slice(1).flatMap((entry) => [entry.branchId, entry.throughStepSeq]);
        const scopedAncestorPredicate = lineage.slice(1).map(() => '(m.branch_id=? AND m.branch_step_seq<=?)').join(' OR ') || '0=1';
        return this.db.prepare(`SELECT m.* FROM delegate_messages m WHERE m.run_id=? ${scope} AND (m.branch_id=? OR (${scopedAncestorPredicate})) ORDER BY m.created_at,m.id`).all(...params, activeBranchId, ...ancestorParams) as Array<Record<string, unknown>>;
      })();
    return rows;
  }

  insertDelegateControlAssignment(record: { id: string; runId: string; delegateId: string; controllerType: string; principalId: string | null; agentProfileId: string | null; activeFromStepSeq: number; activeThroughStepSeq: number | null; status: 'scheduled' | 'active' | 'ended' }): void {
    this.db.prepare('INSERT INTO delegate_control_assignments(id,run_id,delegate_id,controller_type,principal_id,agent_profile_id,active_from_step_seq,active_through_step_seq,status) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.delegateId, record.controllerType, record.principalId, record.agentProfileId, record.activeFromStepSeq, record.activeThroughStepSeq, record.status);
  }

  controlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_control_assignments WHERE run_id=? ORDER BY active_from_step_seq,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? ORDER BY active_from_step_seq,id').all(runId, delegateId) as Array<Record<string, unknown>>;
  }

  /** §corrective S7 (§9.5): only the CURRENT effective assignment per
   * delegate (status active/scheduled) — the unique index
   * uq_delegate_control_effective guarantees at most one row. History
   * (ended rows) is queried via `controlAssignmentRows` for audit only. */
  effectiveControlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare("SELECT * FROM delegate_control_assignments WHERE run_id=? AND status IN ('active','scheduled') ORDER BY active_from_step_seq,id").all(runId) as Array<Record<string, unknown>>
      : this.db.prepare("SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? AND status IN ('active','scheduled') ORDER BY active_from_step_seq,id").all(runId, delegateId) as Array<Record<string, unknown>>;
  }

  setControlAssignmentEnded(assignmentId: string, activeThroughStepSeq: number): void {
    this.db.prepare("UPDATE delegate_control_assignments SET status='ended',active_through_step_seq=? WHERE id=? AND status!='ended'").run(activeThroughStepSeq, assignmentId);
  }

  /** §remediation: the authoritative grant source for a principal — every
   * ACTIVE human/assisted assignment. A header can never create a grant;
   * grants are always derived from these committed rows. */
  principalGrantRows(principalId: string): Array<{ run_id: string; delegate_id: string; controller_type: string }> {
    return this.db.prepare("SELECT run_id,delegate_id,controller_type FROM delegate_control_assignments WHERE principal_id=? AND status='active' AND controller_type IN ('human','assisted') ORDER BY run_id,delegate_id").all(principalId) as Array<{ run_id: string; delegate_id: string; controller_type: string }>;
  }

  insertDelegateSuggestion(record: { id: string; runId: string; delegateId: string; actionType: string; windowId: string; toolName: string; argumentsJson: string; createdAt: string }): void {
    this.db.prepare('INSERT OR IGNORE INTO delegate_suggestions(id,run_id,delegate_id,action_type,window_id,tool_name,arguments_json,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.delegateId, record.actionType, record.windowId, record.toolName, record.argumentsJson, record.createdAt);
  }

  suggestionRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_suggestions WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_suggestions WHERE run_id=? AND delegate_id=? ORDER BY created_at,id').all(runId, delegateId) as Array<Record<string, unknown>>;
  }

  opportunityRow(runId: string, opportunityId: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE id=? AND run_id=?').get(opportunityId, runId) as Record<string, unknown> | undefined;
  }

  roomOpportunities(runId: string, statuses?: string[]): Array<Record<string, unknown>> {
    if (!statuses?.length) return this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE run_id=? ORDER BY window_id,delegate_id,id').all(runId) as Array<Record<string, unknown>>;
    const placeholders = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM delegate_action_opportunities WHERE run_id=? AND status IN (${placeholders}) ORDER BY window_id,delegate_id,id`).all(runId, ...statuses) as Array<Record<string, unknown>>;
  }

  /** §corrective S10 (§12.7): a SINGLE delegate's opportunities for a
   * SINGLE room (plus the roomless gate) in the given statuses — scoped
   * SQL instead of loading the run-wide history and filtering in JS. */
  roomOpportunitiesForDelegate(runId: string, delegateId: string, roomId: string, statuses: string[]): Array<Record<string, unknown>> {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM delegate_action_opportunities WHERE run_id=? AND delegate_id=? AND (room_id=? OR room_id IS NULL) AND status IN (${placeholders}) ORDER BY created_at,id`).all(runId, delegateId, roomId, ...statuses) as Array<Record<string, unknown>>;
  }
}
