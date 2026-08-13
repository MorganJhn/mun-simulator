/**
 * Phase D — conference-operations persistence boundary.
 *
 * All SQL for diplomatic channels, channel members, channel messages,
 * crisis updates, and crisis responses lives HERE (packages/persistence).
 * The application layer orchestrates through the interface and never
 * touches the connection directly.
 *
 * Every FK targeting a committed procedural step points at
 * `resolution_steps(id)` (repaired by migration 046).
 */
import type { Sqlite } from './repositories.js';
import { visibleLineageOf } from './visible-lineage.js';

export interface DiplomaticChannelRow {
  id: string;
  runId: string;
  title: string;
  purpose: string;
  status: 'open' | 'closed';
  createdByDelegateId: string | null;
  createdStepId: string | null;
  createdAt: string;
  closedAt: string | null;
}

export interface DiplomaticChannelMemberRow {
  channelId: string;
  delegateId: string;
  role: 'host' | 'member';
  joinedStepSeq: number;
  leftStepSeq: number | null;
}

export interface ChannelMessageRow {
  id: string;
  senderDelegateId: string;
  text: string;
  textHash: string;
  committedStepId: string | null;
  createdAt: string;
}

export interface CrisisUpdateRow {
  id: string;
  runId: string;
  title: string;
  summary: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'active' | 'response_complete' | 'resolved';
  affectedDelegateIdsJson: string;
  responseDeadlineTurns: number;
  issuedStepId: string | null;
  source: string;
  createdAt: string;
  completedStepId: string | null;
  resolvedAt: string | null;
}

export interface CrisisResponseRow {
  id: string;
  crisisId: string;
  delegateId: string;
  responseType: 'public_directive' | 'private_directive' | 'communique' | 'portfolio_action';
  visibility: 'public' | 'chair_private';
  text: string;
  targetDelegateIdsJson: string;
  authorInvocationId: string | null;
  authorActivityId: string | null;
  committedStepId: string | null;
  createdAt: string;
}

export interface InsertChannelInput {
  id: string;
  runId: string;
  title: string;
  purpose: string;
  createdByDelegateId: string | null;
  createdAt: string;
}

export interface InsertChannelMemberInput {
  channelId: string;
  delegateId: string;
  role: 'host' | 'member';
  joinedStepSeq: number;
}

export interface InsertChannelMessageInput {
  id: string;
  runId: string;
  channelId: string;
  senderDelegateId: string;
  recipientJson: string;
  text: string;
  textHash: string;
  authorControllerType: 'agent' | 'human' | 'assisted' | 'operator';
  authorPrincipalId: string | null;
  authorInvocationId: string | null;
  authorCommandId: string | null;
  branchId: string;
  branchStepSeq: number;
  committedStepId: string;
  createdAt: string;
}

export interface InsertDeliveryInput {
  id: string;
  runId: string;
  messageId: string;
  recipientDelegateId: string;
  deliveredStepId: string;
  createdAt: string;
}

export interface InsertCrisisInput {
  id: string;
  runId: string;
  title: string;
  summary: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  affectedDelegateIdsJson: string;
  responseDeadlineTurns: number;
  issuedStepId: string | null;
  source: string;
  createdAt: string;
}

export interface InsertCrisisResponseInput {
  id: string;
  runId: string;
  crisisId: string;
  delegateId: string;
  responseType: 'public_directive' | 'private_directive' | 'communique' | 'portfolio_action';
  visibility: 'public' | 'chair_private';
  text: string;
  targetDelegateIdsJson: string;
  authorInvocationId: string | null;
  authorActivityId: string | null;
  committedStepId: string | null;
  createdAt: string;
}

/** The persistence port for conference operations. The application layer
 * consumes this interface; SqliteConferenceOperationsRepository is the
 * SQLite implementation. */
export interface ConferenceOperationsRepository {
  listChannelRows(runId: string): DiplomaticChannelRow[];
  channelRow(channelId: string): DiplomaticChannelRow | undefined;
  insertChannel(input: InsertChannelInput): void;
  closeChannel(runId: string, channelId: string): boolean;
  insertChannelMember(input: InsertChannelMemberInput): void;
  channelMemberRows(channelId: string): DiplomaticChannelMemberRow[];
  channelMessageRows(channelId: string): ChannelMessageRow[];
  insertChannelMessage(input: InsertChannelMessageInput): void;
  insertDelivery(input: InsertDeliveryInput): void;
  listCrisisRows(runId: string): CrisisUpdateRow[];
  crisisRow(crisisId: string): CrisisUpdateRow | undefined;
  insertCrisis(input: InsertCrisisInput): void;
  insertCrisisResponse(input: InsertCrisisResponseInput): void;
  listCrisisResponseRows(crisisId: string): CrisisResponseRow[];
  resolveCrisis(runId: string, crisisId: string): boolean;
  /** The run's latest committed procedural step id (FK target for
   * operator-issued records), or null before any step has committed. */
  latestCommittedStepId(runId: string): string | null;
}

export class SqliteConferenceOperationsRepository implements ConferenceOperationsRepository {
  constructor(private readonly db: Sqlite) {}

  listChannelRows(runId: string): DiplomaticChannelRow[] {
    const rows = this.db
      .prepare("SELECT id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at FROM diplomatic_channels WHERE run_id=? ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,created_at DESC")
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(channelRowFrom);
  }

  channelRow(channelId: string): DiplomaticChannelRow | undefined {
    const row = this.db.prepare('SELECT id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at FROM diplomatic_channels WHERE id=?').get(channelId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : channelRowFrom(row);
  }

  insertChannel(input: InsertChannelInput): void {
    this.db.prepare("INSERT INTO diplomatic_channels(id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at) VALUES(?,?,?,?, 'open',?,NULL,?,NULL)")
      .run(input.id, input.runId, input.title, input.purpose, input.createdByDelegateId, input.createdAt);
  }

  closeChannel(runId: string, channelId: string): boolean {
    const changed = this.db.prepare("UPDATE diplomatic_channels SET status='closed',closed_at=? WHERE id=? AND run_id=? AND status='open'").run(new Date().toISOString(), channelId, runId);
    return changed.changes === 1;
  }

  insertChannelMember(input: InsertChannelMemberInput): void {
    this.db.prepare('INSERT INTO diplomatic_channel_members(channel_id,delegate_id,role,joined_step_seq,left_step_seq) VALUES(?,?,?,?,NULL)')
      .run(input.channelId, input.delegateId, input.role, input.joinedStepSeq);
  }

  channelMemberRows(channelId: string): DiplomaticChannelMemberRow[] {
    const rows = this.db.prepare('SELECT channel_id,delegate_id,role,joined_step_seq,left_step_seq FROM diplomatic_channel_members WHERE channel_id=? AND left_step_seq IS NULL ORDER BY role DESC,delegate_id').all(channelId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      channelId: String(row.channel_id),
      delegateId: String(row.delegate_id),
      role: String(row.role) as 'host' | 'member',
      joinedStepSeq: Number(row.joined_step_seq),
      leftStepSeq: row.left_step_seq === null ? null : Number(row.left_step_seq),
    }));
  }

  channelMessageRows(channelId: string): ChannelMessageRow[] {
    const channel = this.channelRow(channelId);
    if (channel === undefined) return [];
    const lineage = visibleLineageOf(this.db, channel.runId);
    const activeBranchId = lineage[0]?.branchId;
    if (activeBranchId === undefined) return [];
    const ancestorPredicate = lineage.slice(1).map(() => '(branch_id=? AND branch_step_seq<=?)').join(' OR ') || '0=1';
    const ancestorParams = lineage.slice(1).flatMap((entry) => [entry.branchId, entry.throughStepSeq]);
    const rows = this.db.prepare(`SELECT id,sender_delegate_id,text,text_hash,committed_step_id,created_at
      FROM delegate_messages
      WHERE context_kind=? AND context_id=?
        AND (branch_id=? OR (${ancestorPredicate}))
      ORDER BY created_at,id`).all('diplomatic_channel', channelId, activeBranchId, ...ancestorParams) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      senderDelegateId: String(row.sender_delegate_id),
      text: String(row.text),
      textHash: String(row.text_hash),
      committedStepId: row.committed_step_id === null ? null : String(row.committed_step_id),
      createdAt: String(row.created_at),
    }));
  }

  insertChannelMessage(input: InsertChannelMessageInput): void {
    this.db.prepare('INSERT INTO delegate_messages(id,run_id,context_kind,context_id,sender_delegate_id,recipient_kind,recipient_json,subject,text,text_hash,author_controller_type,author_principal_id,author_invocation_id,author_command_id,branch_id,branch_step_seq,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        input.id,
        input.runId,
        'diplomatic_channel',
        input.channelId,
        input.senderDelegateId,
        'group',
        input.recipientJson,
        null,
        input.text,
        input.textHash,
        input.authorControllerType,
        input.authorPrincipalId,
        input.authorInvocationId,
        input.authorCommandId,
        input.branchId,
        input.branchStepSeq,
        input.committedStepId,
        input.createdAt,
      );
  }

  insertDelivery(input: InsertDeliveryInput): void {
    this.db.prepare("INSERT INTO delegate_message_deliveries(id,run_id,message_id,recipient_delegate_id,recipient_kind,delivered_step_id,created_at) VALUES(?,?,?,?, 'delegate',?,?)")
      .run(input.id, input.runId, input.messageId, input.recipientDelegateId, input.deliveredStepId, input.createdAt);
  }

  listCrisisRows(runId: string): CrisisUpdateRow[] {
    const rows = this.db
      .prepare("SELECT id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at FROM crisis_updates WHERE run_id=? ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'response_complete' THEN 1 ELSE 2 END,created_at DESC")
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(crisisRowFrom);
  }

  crisisRow(crisisId: string): CrisisUpdateRow | undefined {
    const row = this.db.prepare('SELECT id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at FROM crisis_updates WHERE id=?').get(crisisId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : crisisRowFrom(row);
  }

  insertCrisis(input: InsertCrisisInput): void {
    this.db.prepare("INSERT INTO crisis_updates(id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at) VALUES(?,?,?,?,?,'active',?,?,?,?,?,NULL,NULL)")
      .run(input.id, input.runId, input.title, input.summary, input.severity, input.affectedDelegateIdsJson, input.responseDeadlineTurns, input.issuedStepId, input.source, input.createdAt);
  }

  insertCrisisResponse(input: InsertCrisisResponseInput): void {
    this.db.prepare('INSERT INTO crisis_responses(id,run_id,crisis_id,delegate_id,response_type,visibility,text,target_delegate_ids_json,author_invocation_id,author_activity_id,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        input.id,
        input.runId,
        input.crisisId,
        input.delegateId,
        input.responseType,
        input.visibility,
        input.text,
        input.targetDelegateIdsJson,
        input.authorInvocationId,
        input.authorActivityId,
        input.committedStepId,
        input.createdAt,
      );
  }

  listCrisisResponseRows(crisisId: string): CrisisResponseRow[] {
    const rows = this.db.prepare('SELECT id,crisis_id,delegate_id,response_type,visibility,text,target_delegate_ids_json,author_invocation_id,author_activity_id,committed_step_id,created_at FROM crisis_responses WHERE crisis_id=? ORDER BY created_at,id').all(crisisId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      crisisId: String(row.crisis_id),
      delegateId: String(row.delegate_id),
      responseType: String(row.response_type) as CrisisResponseRow['responseType'],
      visibility: String(row.visibility) as CrisisResponseRow['visibility'],
      text: String(row.text),
      targetDelegateIdsJson: String(row.target_delegate_ids_json),
      authorInvocationId: row.author_invocation_id === null ? null : String(row.author_invocation_id),
      authorActivityId: row.author_activity_id === null ? null : String(row.author_activity_id),
      committedStepId: row.committed_step_id === null ? null : String(row.committed_step_id),
      createdAt: String(row.created_at),
    }));
  }

  resolveCrisis(runId: string, crisisId: string): boolean {
    const changed = this.db.prepare("UPDATE crisis_updates SET status='resolved',resolved_at=? WHERE id=? AND run_id=? AND status!='resolved'").run(new Date().toISOString(), crisisId, runId);
    return changed.changes === 1;
  }

  latestCommittedStepId(runId: string): string | null {
    const row = this.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { id: string } | undefined;
    return row?.id ?? null;
  }
}

function channelRowFrom(row: Record<string, unknown>): DiplomaticChannelRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    title: String(row.title),
    purpose: String(row.purpose),
    status: String(row.status) as 'open' | 'closed',
    createdByDelegateId: row.created_by_delegate_id === null ? null : String(row.created_by_delegate_id),
    createdStepId: row.created_step_id === null ? null : String(row.created_step_id),
    createdAt: String(row.created_at),
    closedAt: row.closed_at === null ? null : String(row.closed_at),
  };
}

function crisisRowFrom(row: Record<string, unknown>): CrisisUpdateRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    title: String(row.title),
    summary: String(row.summary),
    severity: String(row.severity) as CrisisUpdateRow['severity'],
    status: String(row.status) as CrisisUpdateRow['status'],
    affectedDelegateIdsJson: String(row.affected_delegate_ids_json),
    responseDeadlineTurns: Number(row.response_deadline_turns),
    issuedStepId: row.issued_step_id === null ? null : String(row.issued_step_id),
    source: String(row.source),
    createdAt: String(row.created_at),
    completedStepId: row.completed_step_id === null ? null : String(row.completed_step_id),
    resolvedAt: row.resolved_at === null ? null : String(row.resolved_at),
  };
}
