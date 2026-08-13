/**
 * SubstreamRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: substream-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { SqliteRuntimeEventStore, type Sqlite } from './repositories.js';
import { now } from './database.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';
import type { NewRuntimeEvent } from '../../domain/src/runtime-event.js';
import type { Statement } from 'better-sqlite3';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';

export class SubstreamRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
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


  commitRoomEffects(runId: string, stepId: string | null, effects: CommitEffects, roomRuntimeInputs: NewRuntimeEvent[], timestamp = now()): void {
  const committedStepId = stepId ?? undefined;
    const branchId = committedStepId === undefined
      ? (this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId
      : (this.db.prepare('SELECT branch_id AS branchId FROM resolution_steps WHERE id=?').get(committedStepId) as { branchId: string }).branchId;
    for (const create of effects.roomCreates ?? []) {
      // The working paper must exist BEFORE the room row: the room's
      // primary_document_id has a foreign key to committee_documents.
      if (create.workingPaper) {
        const paper = create.workingPaper;
        // v2 Task 3: every document write carries branch ownership. The
        // head row is created with the same branch the identity row is
        // attributed to: the committing step's branch, or the run's ACTIVE
        // branch for human-action room effects (no resolution step).
        const docBranch = committedStepId === undefined
          ? (this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId
          : (this.db.prepare('SELECT branch_id AS branchId FROM resolution_steps WHERE id=?').get(committedStepId) as { branchId: string }).branchId;
        this.stmt('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?)')
          .run(paper.id, runId, 'working_paper', 'draft', 'editable', paper.title, paper.topic, create.hostDelegateId, create.id, create.createdByDelegateId, stepId, 'committee', 'standard', timestamp, timestamp);
        this.stmt('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,0,NULL,?,?,NULL,?,?)')
          .run(`${paper.id}_r${String(0).padStart(8, '0')}`, paper.id, JSON.stringify(paper.content), sha256Canonical(paper.content), stepId, timestamp);
        this.stmt('INSERT INTO committee_document_branch_heads(run_id,branch_id,document_id,status,edit_mode,title,topic,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,assigned_symbol,updated_at) VALUES(?,?,?,?,?,?,?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?)')
          .run(runId, docBranch, paper.id, 'draft', 'editable', paper.title, paper.topic, timestamp);
      }
      this.stmt("INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)")
        .run(create.id, runId, create.kind, create.title, create.purpose, create.access, create.persistence, create.status, create.createdByDelegateId, create.hostDelegateId, create.parentSessionId, create.primaryDocumentId, create.maxMembers, create.totalTurnLimit, create.createdStepSeq, timestamp);
      this.stmt('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(runId, branchId, create.id, create.status, 0, 0, 0, null, stepId);
      const members = [create.hostDelegateId, ...create.members.filter((delegateId) => delegateId !== create.hostDelegateId)];
      const memberInsert = this.stmt("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)");
      for (const [index, delegateId] of members.entries()) {
        memberInsert.run(`rmem_${create.id}_${delegateId}`, create.id, delegateId, index === 0 ? 'host' : 'member', 'active', null, create.createdStepSeq, timestamp);
        this.stmt('INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,NULL,?,?,?)')
          .run(runId, branchId, create.id, delegateId, index === 0 ? 'host' : 'member', 'active', create.createdStepSeq, null, stepId);
        this.stmt("INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,0,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq")
          .run(runId, delegateId, create.id, create.createdStepSeq);
        this.stmt('INSERT INTO delegate_room_presence_branch_heads(run_id,branch_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?)')
          .run(runId, branchId, delegateId, create.id, 0, create.createdStepSeq, stepId);
      }
      this.stmt("INSERT INTO deliberation_room_cycle_budgets(id,run_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq) VALUES(?,?,?,1,?,0,0,?) ON CONFLICT(room_id,cycle) DO NOTHING")
        .run(`rcyc_${create.id}_${String(1).padStart(6, '0')}`, runId, create.id, create.totalTurnLimit, create.createdStepSeq);
      this.stmt('INSERT INTO deliberation_room_cycle_budget_branch_heads(run_id,branch_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(runId, branchId, create.id, 1, create.totalTurnLimit, 0, 0, create.createdStepSeq, stepId);
      if (create.workingPaper) {
        const paper = create.workingPaper;
        this.stmt('INSERT INTO document_workspace_links(id,run_id,document_id,room_id,is_primary,linked_at_step_seq,unlinked_at_step_seq,created_at) VALUES(?,?,?,?,1,?,NULL,?)')
          .run(`wlink_${runId}_${paper.id}_${create.id}`, runId, paper.id, create.id, create.createdStepSeq, timestamp);
        this.stmt("UPDATE committee_documents SET primary_room_id=? WHERE id=?").run(create.id, paper.id);
      }
      roomRuntimeInputs.push({ runId, eventType: 'substream.room_opened', authority: 'authoritative', visibility: create.access === 'invite_only' ? 'delegate_private' : 'system', channel: 'proceeding', scope: 'substream', scopeId: create.id, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: `Room ${create.title} opened.`, payload: { roomId: create.id, kind: create.kind, access: create.access, persistence: create.persistence, parentSessionId: create.parentSessionId, members } });
    }
    for (const message of effects.roomMessages ?? []) {
      // Serialized append: the sequence guard runs inside the outer
      // commit transaction; a concurrent append cannot duplicate a
      // sequence number (unique index backstops it).
      const room = this.stmt("SELECT latest_room_seq FROM deliberation_room_branch_heads WHERE room_id=? AND run_id=? AND branch_id=? AND status IN ('forming','active')").get(message.roomId, runId, branchId) as { latest_room_seq: number } | undefined;
      if (!room) throw new Error(`Active room ${message.roomId} not found for message append.`);
      if (message.roomSeq !== room.latest_room_seq + 1) throw new Error(`Room sequence conflict: expected ${room.latest_room_seq + 1}, got ${message.roomSeq}.`);
      this.stmt("INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,text,text_hash,controller_type,invocation_id,user_command_id,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'committed',?)")
        .run(message.id, runId, branchId, message.roomId, message.roomSeq, message.senderDelegateId, message.basedOnRoomSeq, message.replyToMessageId, JSON.stringify(message.addressedDelegateIds), JSON.stringify(message.referencedDocumentIds), JSON.stringify(message.referencedClauseIds), message.responseRequested ? 1 : 0, message.text, message.textHash, message.controllerType, message.invocationId, message.userCommandId, stepId, timestamp);
      const updated = this.stmt('UPDATE deliberation_room_branch_heads SET latest_room_seq=?,updated_step_id=? WHERE run_id=? AND branch_id=? AND room_id=? AND latest_room_seq=?').run(message.roomSeq, stepId, runId, branchId, message.roomId, room.latest_room_seq);
      if (updated.changes !== 1) throw new Error('Room sequence changed during append.');
      roomRuntimeInputs.push({ runId, eventType: 'substream.message_committed', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: message.roomId, roomSeq: message.roomSeq, ...(committedStepId === undefined ? {} : { committedStepId }), actorId: message.senderDelegateId, status: 'committed', summary: 'A room message was committed.', payload: { roomId: message.roomId, roomSeq: message.roomSeq, senderDelegateId: message.senderDelegateId, textHash: message.textHash, responseRequested: message.responseRequested, addressedDelegateIds: message.addressedDelegateIds, referencedDocumentIds: message.referencedDocumentIds } });
    }
    for (const change of effects.roomMembershipChanges ?? []) {
      switch (change.action) {
        case 'activate': {
          // §Phase-4 human path: responding to a pending invitation.
          // `accept === false` declines (status 'declined'); true (or
          // absent) activates the membership and promotes an 'invited'
          // role to 'member'. The CAS guard (the row must exist) is
          // unchanged; the service verifies role/status before building
          // the effect.
          if (change.accept === false) {
            const changed = this.stmt("UPDATE deliberation_room_membership_branch_heads SET status='declined',updated_step_id=? WHERE run_id=? AND branch_id=? AND room_id=? AND delegate_id=? AND role='invited' AND status='pending'").run(stepId, runId, branchId, change.roomId, change.delegateId);
            if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} is not a pending invitation.`);
          } else {
            const changed = this.stmt("UPDATE deliberation_room_membership_branch_heads SET role=CASE WHEN role='invited' THEN 'member' ELSE role END,status='active',joined_step_seq=COALESCE(joined_step_seq,?),left_step_seq=NULL,updated_step_id=? WHERE run_id=? AND branch_id=? AND room_id=? AND delegate_id=?").run(change.stepSeq, stepId, runId, branchId, change.roomId, change.delegateId);
            if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} does not exist to activate.`);
          }
          break;
        }
        case 'invite':
          this.stmt("INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,'pending',?,NULL,NULL,?) ON CONFLICT(run_id,branch_id,room_id,delegate_id) DO UPDATE SET role='invited',status='pending',invited_by_delegate_id=excluded.invited_by_delegate_id,joined_step_seq=NULL,left_step_seq=NULL,updated_step_id=excluded.updated_step_id")
            .run(runId, branchId, change.roomId, change.delegateId, 'invited', change.invitedByDelegateId ?? null, stepId);
          break;
        case 'join_request':
          this.stmt("INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,'pending',NULL,NULL,NULL,?) ON CONFLICT(run_id,branch_id,room_id,delegate_id) DO UPDATE SET role='join_requested',status='pending',invited_by_delegate_id=NULL,joined_step_seq=NULL,left_step_seq=NULL,updated_step_id=excluded.updated_step_id")
            .run(runId, branchId, change.roomId, change.delegateId, 'join_requested', stepId);
          break;
        case 'respond_join_request': {
          const changed = this.stmt("UPDATE deliberation_room_membership_branch_heads SET status=?,joined_step_seq=COALESCE(?,joined_step_seq),updated_step_id=? WHERE run_id=? AND branch_id=? AND room_id=? AND delegate_id=? AND role='join_requested'").run(change.accept ? 'active' : 'declined', change.accept ? change.stepSeq : null, stepId, runId, branchId, change.roomId, change.delegateId);
          if (changed.changes !== 1) throw new Error(`No pending join request for ${change.delegateId} in room ${change.roomId}.`);
          break;
        }
        case 'leave': {
          const changed = this.stmt("UPDATE deliberation_room_membership_branch_heads SET status='left',left_step_seq=?,updated_step_id=? WHERE run_id=? AND branch_id=? AND room_id=? AND delegate_id=? AND status IN ('active','pending')").run(change.stepSeq, stepId, runId, branchId, change.roomId, change.delegateId);
          if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} is not active; cannot leave.`);
          break;
        }
        case 'remove': {
          const changed = this.stmt("UPDATE deliberation_room_membership_branch_heads SET status='removed',left_step_seq=?,updated_step_id=? WHERE run_id=? AND branch_id=? AND room_id=? AND delegate_id=?").run(change.stepSeq, stepId, runId, branchId, change.roomId, change.delegateId);
          if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} does not exist; cannot remove.`);
          break;
        }
      }
      roomRuntimeInputs.push({ runId, eventType: 'substream.membership_changed', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: change.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), actorId: change.delegateId, status: 'committed', summary: 'Room membership changed.', payload: { roomId: change.roomId, delegateId: change.delegateId, action: change.action, accept: change.accept ?? null } });
    }
    for (const presence of effects.roomPresenceChanges ?? []) {
      this.stmt("INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq")
        .run(presence.runId, presence.delegateId, presence.activeRoomId, presence.enteredAtRoomSeq, presence.stepSeq);
      this.stmt('INSERT INTO delegate_room_presence_branch_heads(run_id,branch_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?) ON CONFLICT(run_id,branch_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq,updated_step_id=excluded.updated_step_id')
        .run(presence.runId, branchId, presence.delegateId, presence.activeRoomId, presence.enteredAtRoomSeq, presence.stepSeq, stepId);
      roomRuntimeInputs.push({ runId, eventType: 'substream.presence_changed', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: presence.activeRoomId ?? 'none', ...(committedStepId === undefined ? {} : { committedStepId }), actorId: presence.delegateId, status: 'committed', summary: 'Room presence changed.', payload: { delegateId: presence.delegateId, activeRoomId: presence.activeRoomId } });
    }
    for (const runtime of effects.roomRuntimeUpdates ?? []) {
      this.stmt("INSERT INTO room_participant_runtime(id,run_id,room_id,delegate_id,last_seen_room_seq,last_spoke_room_seq,next_eligible_at,cooldown_until,consecutive_turns,turns_used,wake_reasons_json,status,updated_step_seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(room_id,delegate_id) DO UPDATE SET last_seen_room_seq=excluded.last_seen_room_seq,last_spoke_room_seq=excluded.last_spoke_room_seq,next_eligible_at=excluded.next_eligible_at,cooldown_until=excluded.cooldown_until,consecutive_turns=excluded.consecutive_turns,turns_used=excluded.turns_used,wake_reasons_json=excluded.wake_reasons_json,status=excluded.status,updated_step_seq=excluded.updated_step_seq")
        .run(`rrt_${runId}_${runtime.delegateId}`, runId, runtime.roomId, runtime.delegateId, runtime.lastSeenRoomSeq, runtime.lastSpokeRoomSeq, runtime.nextEligibleAt, runtime.cooldownUntil, runtime.consecutiveTurns, runtime.turnsUsed, JSON.stringify(runtime.wakeReasons), runtime.status, runtime.stepSeq);
      this.stmt('INSERT INTO room_participant_runtime_branch_heads(run_id,branch_id,room_id,delegate_id,last_seen_room_seq,last_spoke_room_seq,next_eligible_at,cooldown_until,consecutive_turns,turns_used,wake_reasons_json,status,updated_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,branch_id,room_id,delegate_id) DO UPDATE SET last_seen_room_seq=excluded.last_seen_room_seq,last_spoke_room_seq=excluded.last_spoke_room_seq,next_eligible_at=excluded.next_eligible_at,cooldown_until=excluded.cooldown_until,consecutive_turns=excluded.consecutive_turns,turns_used=excluded.turns_used,wake_reasons_json=excluded.wake_reasons_json,status=excluded.status,updated_step_seq=excluded.updated_step_seq,updated_step_id=excluded.updated_step_id')
        .run(runId, branchId, runtime.roomId, runtime.delegateId, runtime.lastSeenRoomSeq, runtime.lastSpokeRoomSeq, runtime.nextEligibleAt, runtime.cooldownUntil, runtime.consecutiveTurns, runtime.turnsUsed, JSON.stringify(runtime.wakeReasons), runtime.status, runtime.stepSeq, stepId);
    }
    for (const decision of effects.roomSchedulerDecisions ?? []) {
      this.stmt("INSERT INTO room_scheduler_decisions(id,run_id,parent_session_id,cycle,step_seq,decision_ordinal,room_id,delegate_id,score,reason,wake_ref,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'committed',?) ON CONFLICT(parent_session_id,cycle,decision_ordinal) DO NOTHING")
        .run(decision.id, decision.runId, decision.parentSessionId, decision.cycle, decision.stepSeq, decision.decisionOrdinal, decision.roomId, decision.delegateId, decision.score, decision.reason, decision.wakeRef, timestamp);
      roomRuntimeInputs.push({ runId, eventType: 'substream.scheduler_dispatch', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: decision.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'The room scheduler dispatched a turn.', payload: { roomId: decision.roomId, delegateId: decision.delegateId, cycle: decision.cycle, decisionOrdinal: decision.decisionOrdinal, score: decision.score, reason: decision.reason, wakeRef: decision.wakeRef } });
    }
    for (const wake of effects.roomWakes ?? []) {
      this.stmt("INSERT INTO room_wakes(id,run_id,room_id,delegate_id,cycle,wake_ordinal,reason,due_at,disposition,step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'committed',?) ON CONFLICT(room_id,delegate_id,cycle,wake_ordinal) DO NOTHING")
        .run(wake.id, wake.runId, wake.roomId, wake.delegateId, wake.cycle, wake.wakeOrdinal, wake.reason, wake.dueAt, wake.disposition, wake.stepSeq, timestamp);
      roomRuntimeInputs.push({ runId, eventType: 'substream.wake_created', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: wake.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'A room wake was scheduled.', payload: { roomId: wake.roomId, delegateId: wake.delegateId, cycle: wake.cycle, wakeOrdinal: wake.wakeOrdinal, reason: wake.reason, dueAt: wake.dueAt, disposition: wake.disposition } });
    }
    for (const budget of effects.roomCycleBudgets ?? []) {
      this.stmt("INSERT INTO deliberation_room_cycle_budgets(id,run_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(room_id,cycle) DO UPDATE SET turns_consumed=excluded.turns_consumed,stale_retries_used=excluded.stale_retries_used")
        .run(budget.id, budget.runId, budget.roomId, budget.cycle, budget.turnBudget, budget.turnsConsumed, budget.staleRetriesUsed, budget.createdStepSeq);
      this.stmt('INSERT INTO deliberation_room_cycle_budget_branch_heads(run_id,branch_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,branch_id,room_id,cycle) DO UPDATE SET turn_budget=excluded.turn_budget,turns_consumed=excluded.turns_consumed,stale_retries_used=excluded.stale_retries_used,updated_step_id=excluded.updated_step_id')
        .run(budget.runId, branchId, budget.roomId, budget.cycle, budget.turnBudget, budget.turnsConsumed, budget.staleRetriesUsed, budget.createdStepSeq, stepId);
    }
    for (const change of effects.roomStatusChanges ?? []) {
      const changed = this.stmt("UPDATE deliberation_room_branch_heads SET status=?,closed_step_seq=COALESCE(?,closed_step_seq),idle_cycles=COALESCE(?,idle_cycles),updated_step_id=? WHERE room_id=? AND run_id=? AND branch_id=?").run(change.status, change.closedStepSeq, change.idleCycles ?? null, stepId, change.roomId, runId, branchId);
      if (changed.changes !== 1) throw new Error(`Room ${change.roomId} does not exist; cannot change status.`);
      roomRuntimeInputs.push({ runId, eventType: 'substream.room_status_changed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', scope: 'substream', scopeId: change.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: `Room status changed to ${change.status}.`, payload: { roomId: change.roomId, status: change.status, closedStepSeq: change.closedStepSeq } });
    }
    for (const link of effects.documentWorkspaceLinks ?? []) {
      if (link.unlinkedAtStepSeq === null) {
        this.stmt("INSERT INTO document_workspace_links(id,run_id,document_id,room_id,is_primary,linked_at_step_seq,unlinked_at_step_seq,created_at) VALUES(?,?,?,?,?,?,NULL,?) ON CONFLICT(document_id,room_id) DO NOTHING")
          .run(link.id, link.runId, link.documentId, link.roomId, link.isPrimary ? 1 : 0, link.linkedAtStepSeq, timestamp);
      } else {
        this.stmt("UPDATE document_workspace_links SET unlinked_at_step_seq=? WHERE document_id=? AND room_id=? AND unlinked_at_step_seq IS NULL").run(link.unlinkedAtStepSeq, link.documentId, link.roomId);
      }
      roomRuntimeInputs.push({ runId, eventType: 'substream.workspace_linked', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: link.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'A document workspace link changed.', payload: { documentId: link.documentId, roomId: link.roomId, isPrimary: link.isPrimary, unlinkedAtStepSeq: link.unlinkedAtStepSeq } });
    }
    for (const create of effects.opportunityCreates ?? []) {
      this.stmt('INSERT INTO delegate_action_opportunities(id,run_id,window_id,delegate_id,action_kind,context_snapshot_id,context_hash,status,cycle,room_id,created_step_seq,updated_step_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,?) ON CONFLICT(id) DO NOTHING')
        .run(create.id, create.runId, create.windowId, create.delegateId, create.actionKind, create.contextSnapshotId, create.contextHash, create.status, create.cycle, create.roomId, create.createdStepSeq, timestamp, timestamp);
    }
    for (const update of effects.opportunityUpdates ?? []) {
      const changed = this.stmt("UPDATE delegate_action_opportunities SET status=?,submission_json=COALESCE(?,submission_json),updated_step_seq=?,updated_at=? WHERE id=? AND run_id=?").run(update.status, update.submissionJson ?? null, update.stepSeq, timestamp, update.id, update.runId);
      if (changed.changes !== 1) throw new Error(`Opportunity ${update.id} does not exist; cannot update.`);
      roomRuntimeInputs.push({ runId, eventType: 'substream.opportunity_updated', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: update.runId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'A delegate action opportunity changed.', payload: { opportunityId: update.id, status: update.status } });
    }
    for (const question of effects.draftQuestions ?? []) {
      this.stmt('INSERT INTO draft_resolution_questions(id,run_id,session_id,document_id,requester_delegate_id,question_text,question_hash,clause_id,status,selected_step_id,answered_step_id,answer_delegate_id,answer_text,answer_hash,created_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,?,?) ON CONFLICT(id) DO NOTHING')
        .run(question.id, question.runId, question.sessionId, question.documentId, question.requesterDelegateId, question.questionText, question.questionHash, question.clauseId, question.status, committedStepId, timestamp);
    }
    for (const update of effects.draftQuestionUpdates ?? []) {
      const changed = this.stmt("UPDATE draft_resolution_questions SET status=?,selected_step_id=COALESCE(?,selected_step_id),answered_step_id=COALESCE(?,answered_step_id),answer_delegate_id=COALESCE(?,answer_delegate_id),answer_text=COALESCE(?,answer_text),answer_hash=COALESCE(?,answer_hash) WHERE id=? AND run_id=?").run(update.status, update.selectedStepId ?? null, update.answeredStepId ?? null, update.answerDelegateId ?? null, update.answerText ?? null, update.answerHash ?? null, update.id, update.runId);
      if (changed.changes !== 1) throw new Error(`Draft question ${update.id} does not exist; cannot update.`);
    }
  }


  /** §Phase-4/§C: apply human room-action effects (membership/presence)
   * through the SAME commitRoomEffects machinery commitStep uses, in ONE
   * transaction with the resulting runtime events. Human actions create no
   * resolution step (committed_step_id stays NULL on their events). */
  applyRoomEffects(runId: string, effects: CommitEffects): void {
    this.transaction(() => {
      const roomRuntimeInputs: NewRuntimeEvent[] = [];
      this.commitRoomEffects(runId, null, effects, roomRuntimeInputs);
      if (roomRuntimeInputs.length) new SqliteRuntimeEventStore(this.db).appendMany(roomRuntimeInputs);
    });
  }


  /** §Phase-4/§C: flip an open delegate-action opportunity to 'submitted'
   * with the canonical submission JSON. The CAS guard (id, run, status
   * 'open') makes concurrent double-submission safe — a second writer sees
   * changes !== 1 and fails with code 'opportunity_conflict'. The
   * substream.opportunity_updated runtime event (system visibility, never
   * carries submission content) commits in the same transaction. */
  submitOpportunity(runId: string, opportunityId: string, submissionJson: string, stepSeq: number): void {
    this.transaction(() => {
      const changed = this.db.prepare("UPDATE delegate_action_opportunities SET status='submitted',submission_json=?,updated_step_seq=?,updated_at=? WHERE id=? AND run_id=? AND status='open'").run(submissionJson, stepSeq, now(), opportunityId, runId);
      if (changed.changes !== 1) throw Object.assign(new Error('Opportunity is not open for submission.'), { code: 'opportunity_conflict' });
      const row = this.db.prepare('SELECT room_id FROM delegate_action_opportunities WHERE id=?').get(opportunityId) as { room_id: string | null } | undefined;
      const scopeId = row?.room_id ?? null;
      if (scopeId !== null) {
        new SqliteRuntimeEventStore(this.db).appendMany([{ runId, eventType: 'substream.opportunity_updated', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId, status: 'committed', summary: 'A delegate action opportunity changed.', payload: { opportunityId, status: 'submitted' } }]);
      }
    });
  }

  // -------------------------------------------------------------------------
  // §Phase-4: deliberation-room reads (all run-scoped, deterministic order)
  // -------------------------------------------------------------------------

  /** §timeline-062 (§6.6): room reads are active-lineage scoped — rooms
   * created only in abandoned future are excluded; their rows are preserved
   * for audit. */
  private roomLineage(runId: string): { pred: { sql: string; params: Array<string | number> } } {
    const lineage = visibleLineageOf(this.db, runId);
    return { pred: visibleLineagePredicate('s', lineage) };
  }

  roomRow(runId: string, roomId: string): Record<string, unknown> | undefined {
    const { pred } = this.roomLineage(runId);
    return this.db.prepare(`SELECT r.*,h.status AS status,h.latest_room_seq AS latest_room_seq,h.turns_used AS turns_used,h.idle_cycles AS idle_cycles,h.closed_step_seq AS closed_step_seq
      FROM deliberation_rooms r
      JOIN deliberation_room_branch_heads h ON h.run_id=r.run_id AND h.room_id=r.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=r.run_id)
      JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq
      WHERE r.run_id=? AND r.id=? AND (r.created_step_seq IS NULL OR ${pred.sql})`).get(runId, roomId, ...pred.params) as Record<string, unknown> | undefined;
  }

  roomRows(runId: string): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return this.db.prepare(`SELECT r.*,h.status AS status,h.latest_room_seq AS latest_room_seq,h.turns_used AS turns_used,h.idle_cycles AS idle_cycles,h.closed_step_seq AS closed_step_seq
      FROM deliberation_rooms r
      JOIN deliberation_room_branch_heads h ON h.run_id=r.run_id AND h.room_id=r.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=r.run_id)
      JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq
      WHERE r.run_id=? AND (r.created_step_seq IS NULL OR ${pred.sql}) ORDER BY r.created_step_seq,r.id`).all(runId, ...pred.params) as Array<Record<string, unknown>>;
  }

  /**
   * §audit PERF-03: session-scoped unmoderated-caucus snapshot. Room state is
   * the largest reconstruction hotspot in the engine; this loads only the
   * rooms the current planning step can act on (forming/active/idle_for_cycle)
   * plus their memberships, runtime, budgets and messages — never the whole
  /**
   * §corrective S11 (§13.5/§13.6): the planning snapshot for ONE active
   * unmoderated-caucus session cycle. Every array is bounded by the
   * session/cycle scope:
   *   - rooms: parent session + active statuses only;
   *   - budgets: ONE cycle;
   *   - latestMessages: ONE latest message per room (window function), never
   *     the full thread;
   *   - opportunities: current-cycle rows only (the roomless gate and the
   *     planner consume cycle-scoped participation);
   *   - schedulerDecisions: the current-cycle COUNT, not the rows;
   *   - wakes: grouped counts by (room, delegate) for the current cycle;
   *   - documents: the head rows plus the CURRENT revision rows in one
   *     batch — no N+1 reads.
   */
  loadUnmoderatedCycleSnapshot(runId: string, parentSessionId: string, cycle: number): {
    rooms: Array<Record<string, unknown>>;
    memberships: Array<Record<string, unknown>>;
    presence: Array<Record<string, unknown>>;
    runtime: Array<Record<string, unknown>>;
    budgets: Array<Record<string, unknown>>;
    latestMessages: Array<Record<string, unknown>>;
    opportunities: Array<Record<string, unknown>>;
    schedulerDecisionCount: number;
    wakes: Array<{ room_id: string; delegate_id: string; count: number }>;
    workspaceLinks: Array<Record<string, unknown>>;
    documents: Array<Record<string, unknown>>;
    documentRevisions: Array<Record<string, unknown>>;
    documentCount: number;
  } {
    const activeStatuses = new Set(['forming', 'active', 'idle_for_cycle']);
    const { pred } = this.roomLineage(runId);
    const rooms = this.roomRows(runId).filter((room) => room.parent_session_id === parentSessionId && activeStatuses.has(String(room.status)));
    const roomIds = rooms.map((row) => String(row.id));
    if (roomIds.length === 0) {
      // The roomless-turn gate reads COMMITTED opportunities even while no
      // room exists yet (the first rounds of a session are roomless): an
      // empty list here would re-dispatch delegates that already took a
      // roomless turn and starve the rest.
      const opportunities = this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE run_id=? AND cycle=? ORDER BY window_id,delegate_id,id').all(runId, cycle) as Array<Record<string, unknown>>;
      return {
        rooms,
        memberships: [], presence: this.roomPresence(runId),
        runtime: [], budgets: [], latestMessages: [], opportunities, schedulerDecisionCount: 0, wakes: [],
        workspaceLinks: [], documents: [], documentRevisions: [], documentCount: (this.db.prepare(`SELECT COUNT(*) AS n FROM committee_documents d JOIN resolution_steps s ON s.id=d.created_step_id WHERE d.run_id=? AND (d.created_step_id IS NULL OR ${pred.sql})`).get(runId, ...pred.params) as { n: number }).n,
      };
    }
    const placeholders = roomIds.map(() => '?').join(',');
    const roomScope = `room_id IN (${placeholders})`;
    const memberships = this.roomMemberships(runId).filter((row) => roomIds.includes(String(row.room_id)));
    const runtime = this.roomRuntimeRows(runId).filter((row) => roomIds.includes(String(row.room_id)));
    const budgets = this.roomCycleBudgets(runId).filter((row) => roomIds.includes(String(row.room_id)) && Number(row.cycle) === cycle);
    // One latest message per room — a windowed rank, never the full thread.
    const latestMessages = this.db.prepare(`SELECT m.* FROM (
      SELECT mm.*, ROW_NUMBER() OVER (PARTITION BY mm.room_id ORDER BY mm.room_seq DESC, mm.id DESC) AS rn
      FROM deliberation_room_messages mm JOIN resolution_steps s ON s.id=mm.committed_step_id
      WHERE mm.run_id=? AND mm.${roomScope} AND (mm.committed_step_id IS NULL OR ${pred.sql})
    ) m WHERE m.rn = 1`).all(runId, ...roomIds, ...pred.params) as Array<Record<string, unknown>>;
    const workspaceLinks = this.db.prepare(`SELECT w.* FROM document_workspace_links w JOIN resolution_steps s ON s.run_id=w.run_id AND s.step_seq=w.linked_at_step_seq WHERE w.${roomScope} AND (w.linked_at_step_seq IS NULL OR ${pred.sql}) ORDER BY w.document_id,w.room_id,w.id`).all(...roomIds, ...pred.params) as Array<Record<string, unknown>>;
    const opportunities = this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE run_id=? AND cycle=? ORDER BY window_id,delegate_id,id').all(runId, cycle) as Array<Record<string, unknown>>;
    
    const schedulerDecisionCount = (this.db.prepare(`SELECT COUNT(*) AS n FROM room_scheduler_decisions d JOIN resolution_steps s ON s.run_id=d.run_id AND s.step_seq=d.step_seq WHERE d.run_id=? AND d.parent_session_id=? AND d.${roomScope} AND ${pred.sql}`).get(runId, parentSessionId, ...roomIds, ...pred.params) as { n: number }).n;
    const wakes = this.db.prepare(`SELECT w.room_id, w.delegate_id, COUNT(*) AS count FROM room_wakes w JOIN resolution_steps s ON s.run_id=w.run_id AND s.step_seq=w.step_seq WHERE w.run_id=? AND w.${roomScope} AND w.cycle=? AND ${pred.sql} GROUP BY w.room_id, w.delegate_id ORDER BY w.room_id, w.delegate_id`).all(runId, ...roomIds, cycle, ...pred.params) as Array<{ room_id: string; delegate_id: string; count: number }>;
    const documentIds = [...new Set([
      ...workspaceLinks.map((row) => String(row.document_id)).filter(Boolean),
      ...rooms.map((row) => String(row.primary_document_id ?? '')).filter(Boolean),
    ])];
    const documents = documentIds.length === 0
      ? []
      : this.db.prepare(`SELECT d.*, s.step_seq AS created_step_seq FROM committee_documents d LEFT JOIN resolution_steps s ON s.id = d.created_step_id WHERE d.run_id=? AND d.id IN (${documentIds.map(() => '?').join(',')})`).all(runId, ...documentIds) as Array<Record<string, unknown>>;
    // Head revisions in ONE batch (join on the documents.current_revision
    // column) — the per-document N+1 reads are gone.
    const documentRevisions = documentIds.length === 0
      ? []
      : this.db.prepare(`SELECT r.* FROM committee_document_revisions r JOIN committee_documents d ON d.id = r.document_id AND d.run_id = ? AND r.document_id IN (${documentIds.map(() => '?').join(',')}) AND r.revision = (SELECT h.current_revision FROM committee_document_branch_heads h WHERE h.run_id = d.run_id AND h.document_id = d.id AND h.branch_id = (SELECT active_branch_id FROM runs WHERE id = d.run_id))`).all(runId, ...documentIds) as Array<Record<string, unknown>>;
    const documentCount = (this.db.prepare('SELECT COUNT(*) AS n FROM committee_documents WHERE run_id=?').get(runId) as { n: number }).n;
    return {
      rooms,
      memberships,
      presence: this.roomPresence(runId),
      workspaceLinks,
      runtime,
      budgets,
      latestMessages,
      opportunities,
      schedulerDecisionCount,
      wakes,
      documents,
      documentRevisions,
      documentCount,
    };
  }

  /** §corrective S11 (§13.8): ONE repository read for the fallback
   * ROOM_CONTEXT prompt — room, membership/presence/runtime, the LATEST
   * message, the primary document revision, and discoverable active rooms.
   * Never the full message thread or the run-wide room history. */
  loadRoomPromptContext(runId: string, roomId: string, delegateId: string): {
    room: Record<string, unknown> | undefined;
    membership: Record<string, unknown> | undefined;
    presence: Record<string, unknown> | undefined;
    runtime: Record<string, unknown> | undefined;
    latestMessage: Record<string, unknown> | undefined;
    primaryDocumentRevision: number | null;
    discoverableRooms: Array<{ id: string; title: string; access: string }>;
  } {
    const { pred } = this.roomLineage(runId);
    const room = this.roomRow(runId, roomId);
    const membership = room ? this.roomMemberships(runId, roomId).find((row) => row.delegate_id === delegateId) : undefined;
    const presence = this.roomPresence(runId).find((row) => row.delegate_id === delegateId);
    const runtime = room ? this.roomRuntimeRows(runId, roomId).find((row) => row.delegate_id === delegateId) : undefined;
    const latestMessage = room ? this.db.prepare(`SELECT m.* FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND m.room_id=? AND (m.committed_step_id IS NULL OR ${pred.sql}) ORDER BY m.room_seq DESC, m.id DESC LIMIT 1`).get(runId, roomId, ...pred.params) as Record<string, unknown> | undefined : undefined;
    let primaryDocumentRevision: number | null = null;
    if (room && room.primary_document_id !== null && room.primary_document_id !== undefined) {
      const revision = this.db.prepare(`SELECT r.revision FROM committee_document_revisions r JOIN resolution_steps s ON s.id = r.committed_step_id WHERE r.document_id=? AND (r.committed_step_id IS NULL OR ${pred.sql}) ORDER BY r.revision DESC LIMIT 1`).get(String(room.primary_document_id), ...pred.params) as { revision: number } | undefined;
      primaryDocumentRevision = revision ? revision.revision : null;
    }
    const discoverableRooms = this.roomRows(runId)
      .filter((candidate) => candidate.status === 'active' && candidate.access !== 'invite_only' && candidate.id !== roomId)
      .filter((candidate) => !this.roomMemberships(runId, String(candidate.id)).some((member) => member.delegate_id === delegateId))
      .slice(0, 50)
      .map((candidate) => ({ id: String(candidate.id), title: String(candidate.title), access: String(candidate.access) }));
    return { room, membership, presence, runtime, latestMessage, primaryDocumentRevision, discoverableRooms };
  }

  roomMessages(runId: string, roomId?: string): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return roomId === undefined
      ? this.db.prepare(`SELECT m.* FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND (m.committed_step_id IS NULL OR ${pred.sql}) ORDER BY m.room_id,m.room_seq,m.id`).all(runId, ...pred.params) as Array<Record<string, unknown>>
      : this.db.prepare(`SELECT m.* FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND m.room_id=? AND (m.committed_step_id IS NULL OR ${pred.sql}) ORDER BY m.room_seq,m.id`).all(runId, roomId, ...pred.params) as Array<Record<string, unknown>>;
  }


  /** §audit SUB-01: bounded room-message page — never loads the full thread
   * before slicing. Returns at most `limit` rows with room_seq > after. */
  roomMessagesAfter(runId: string, roomId: string, afterRoomSeq: number, limit: number): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return this.db.prepare(`SELECT m.* FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND m.room_id=? AND m.room_seq>? AND (m.committed_step_id IS NULL OR ${pred.sql}) ORDER BY m.room_seq,m.id LIMIT ?`).all(runId, roomId, afterRoomSeq, ...pred.params, limit) as Array<Record<string, unknown>>;
  }

  /** §corrective S10 (§12.4): the LATEST `limit` messages, ascending — a
   * DESC LIMIT scan reversed in memory, so an old room never materializes
   * its full thread. */
  roomMessagesTail(runId: string, roomId: string, limit: number): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return (this.db.prepare(`SELECT m.* FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND m.room_id=? AND (m.committed_step_id IS NULL OR ${pred.sql}) ORDER BY m.room_seq DESC,m.id DESC LIMIT ?`).all(runId, roomId, ...pred.params, limit) as Array<Record<string, unknown>>).reverse();
  }

  /** §corrective S10 (§12.4): the latest `limit` messages strictly BELOW
   * `beforeRoomSeq`, ascending. */
  roomMessagesBefore(runId: string, roomId: string, beforeRoomSeq: number, limit: number): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return (this.db.prepare(`SELECT m.* FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND m.room_id=? AND m.room_seq<? AND (m.committed_step_id IS NULL OR ${pred.sql}) ORDER BY m.room_seq DESC,m.id DESC LIMIT ?`).all(runId, roomId, beforeRoomSeq, ...pred.params, limit) as Array<Record<string, unknown>>).reverse();
  }

  /** §corrective S5: the latest committed message sequence of a room —
   * used to build the authoritative room-turn window context. */
  roomLatestSeq(runId: string, roomId: string): number {
    const { pred } = this.roomLineage(runId);
    const row = this.db.prepare(`SELECT MAX(m.room_seq) AS n FROM deliberation_room_messages m JOIN resolution_steps s ON s.id=m.committed_step_id WHERE m.run_id=? AND m.room_id=? AND (m.committed_step_id IS NULL OR ${pred.sql})`).get(runId, roomId, ...pred.params) as { n: number | null } | undefined;
    return row?.n ?? 0;
  }

  roomMemberships(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT h.*,NULL AS id,NULL AS created_at FROM deliberation_room_membership_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) ORDER BY h.room_id,h.delegate_id').all(runId, runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT h.*,NULL AS id,NULL AS created_at FROM deliberation_room_membership_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND h.room_id=? ORDER BY h.delegate_id').all(runId, runId, roomId) as Array<Record<string, unknown>>;
  }

  roomPresence(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM delegate_room_presence_branch_heads WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?) ORDER BY delegate_id').all(runId, runId) as Array<Record<string, unknown>>;
  }

  roomRuntimeRows(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT h.*,NULL AS id FROM room_participant_runtime_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) ORDER BY h.room_id,h.delegate_id').all(runId, runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT h.*,NULL AS id FROM room_participant_runtime_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND h.room_id=? ORDER BY h.delegate_id').all(runId, runId, roomId) as Array<Record<string, unknown>>;
  }

  roomCycleBudgets(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT h.*,NULL AS id FROM deliberation_room_cycle_budget_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) ORDER BY h.room_id,h.cycle').all(runId, runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT h.*,NULL AS id FROM deliberation_room_cycle_budget_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND h.room_id=? ORDER BY h.cycle').all(runId, runId, roomId) as Array<Record<string, unknown>>;
  }

  /** §corrective S10 (§12.7): one room's budgets for ONE cycle — the UI
   * only needs the current cycle, never the run's full budget history. */
  roomCycleBudgetsFor(runId: string, roomId: string, cycle: number): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT h.*,NULL AS id FROM deliberation_room_cycle_budget_branch_heads h WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND h.room_id=? AND h.cycle=?').all(runId, runId, roomId, cycle) as Array<Record<string, unknown>>;
  }

  roomSchedulerDecisions(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM room_scheduler_decisions WHERE run_id=? ORDER BY cycle,decision_ordinal,id').all(runId) as Array<Record<string, unknown>>;
  }

  roomWakes(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM room_wakes WHERE run_id=? ORDER BY room_id,delegate_id,cycle,wake_ordinal,id').all(runId) as Array<Record<string, unknown>>;
  }

  workspaceLinks(runId: string, roomId?: string): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return roomId === undefined
      ? this.db.prepare(`SELECT w.* FROM document_workspace_links w JOIN resolution_steps s ON s.run_id=w.run_id AND s.step_seq=w.linked_at_step_seq WHERE w.run_id=? AND (w.linked_at_step_seq IS NULL OR ${pred.sql}) ORDER BY w.document_id,w.room_id,w.id`).all(runId, ...pred.params) as Array<Record<string, unknown>>
      : this.db.prepare(`SELECT w.* FROM document_workspace_links w JOIN resolution_steps s ON s.run_id=w.run_id AND s.step_seq=w.linked_at_step_seq WHERE w.run_id=? AND w.room_id=? AND (w.linked_at_step_seq IS NULL OR ${pred.sql}) ORDER BY w.document_id,w.id`).all(runId, roomId, ...pred.params) as Array<Record<string, unknown>>;
  }

  /** Active (not closed/dormant) rooms of the run — cap enforcement reads
   * this at creation time; the reducer enforces it again pre-commit. */
  countActiveRooms(runId: string, sessionId: string | null): number {
    const { pred } = this.roomLineage(runId);
    const row = sessionId === null
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM deliberation_room_branch_heads h JOIN deliberation_rooms r ON r.id=h.room_id JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND (r.created_step_seq IS NULL OR ${pred.sql}) AND h.status IN ('forming','active','idle_for_cycle')`).get(runId, runId, ...pred.params) as { n: number }
      : this.db.prepare(`SELECT COUNT(*) AS n FROM deliberation_room_branch_heads h JOIN deliberation_rooms r ON r.id=h.room_id JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq WHERE h.run_id=? AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND r.parent_session_id=? AND (r.created_step_seq IS NULL OR ${pred.sql}) AND h.status IN ('forming','active','idle_for_cycle')`).get(runId, runId, sessionId, ...pred.params) as { n: number };
    return row.n;
  }

  countRoomsCreatedByDelegate(runId: string, delegateId: string, sessionId: string | null): number {
    const { pred } = this.roomLineage(runId);
    const row = sessionId === null
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM deliberation_rooms r JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq WHERE r.run_id=? AND (r.created_step_seq IS NULL OR ${pred.sql}) AND r.created_by_delegate_id=?`).get(runId, ...pred.params, delegateId) as { n: number }
      : this.db.prepare(`SELECT COUNT(*) AS n FROM deliberation_rooms r JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq WHERE r.run_id=? AND (r.created_step_seq IS NULL OR ${pred.sql}) AND r.created_by_delegate_id=? AND r.parent_session_id=?`).get(runId, ...pred.params, delegateId, sessionId) as { n: number };
    return row.n;
  }

  countActiveRoomMembers(runId: string, roomId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM deliberation_room_membership_branch_heads WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND room_id=? AND status='active'").get(runId, runId, roomId) as { n: number }).n;
  }

  activeMembersByRoom(runId: string): Array<{ roomId: string; n: number }> {
    return this.db.prepare("SELECT room_id AS roomId, COUNT(*) AS n FROM deliberation_room_membership_branch_heads WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND status='active' GROUP BY room_id").all(runId, runId) as Array<{ roomId: string; n: number }>;
  }

  documentHead(runId: string, documentId: string): Record<string, unknown> | undefined {
    const { pred } = this.roomLineage(runId);
    // §timeline-064 Task 3: head revision from the ACTIVE branch's head row
    // (fail closed — no mirror fallback; every document has a head after
    // migration 068).
    return this.db.prepare(`SELECT d.id,d.title,d.topic,h.current_revision,d.primary_room_id
      FROM committee_documents d JOIN resolution_steps s ON s.id=d.created_step_id
      LEFT JOIN committee_document_branch_heads h ON h.run_id=d.run_id AND h.document_id=d.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id)
      WHERE d.id=? AND d.run_id=? AND (d.created_step_id IS NULL OR ${pred.sql})`).get(documentId, runId, ...pred.params) as Record<string, unknown> | undefined;
  }

  documentsForRun(runId: string): Array<Record<string, unknown>> {
    const { pred } = this.roomLineage(runId);
    return this.db.prepare(`SELECT d.*, h.current_revision AS h_current_revision FROM committee_documents d JOIN resolution_steps s ON s.id=d.created_step_id
      LEFT JOIN committee_document_branch_heads h ON h.run_id=d.run_id AND h.document_id=d.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id)
      WHERE d.run_id=? AND (d.created_step_id IS NULL OR ${pred.sql}) ORDER BY d.id`).all(runId, ...pred.params) as Array<Record<string, unknown>>;
  }

  /** Phase G (§47): verification reads — document revisions for a run,
   * deterministic order, no application-layer SQL. */
  committeeDocumentRevisionRows(runId: string): Array<{ document_id: string; revision: number }> {
    return this.db.prepare('SELECT document_id,revision FROM committee_document_revisions WHERE document_id IN (SELECT id FROM committee_documents WHERE run_id=?) ORDER BY document_id,revision').all(runId) as Array<{ document_id: string; revision: number }>;
  }

  /** Phase G (§47): committed authoritative substream runtime events,
   * replayed in stream_seq order for verification. */
  substreamCommittedRows(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare("SELECT * FROM runtime_events WHERE run_id=? AND status='committed' AND authority='authoritative' AND scope='substream' ORDER BY stream_seq").all(runId) as Array<Record<string, unknown>>;
  }
}
