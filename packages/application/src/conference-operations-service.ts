import { randomUUID } from 'node:crypto';
import type { CreateCrisis, CreateDiplomaticChannel, CrisisView, DiplomaticChannelView, SendDiplomaticMessage } from '../../contracts/src/index.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import { NotFoundError, ValidationError } from './errors.js';

const parseIds = (value: unknown): string[] => {
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
};

export class ConferenceOperationsService {
  constructor(private readonly store: HarnessDatabase) {}

  listChannels(runId: string, delegateId?: string): DiplomaticChannelView[] {
    const rows = this.store.db.prepare("SELECT * FROM diplomatic_channels WHERE run_id=? ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,created_at DESC").all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.channel(String(row.id))).filter((channel): channel is DiplomaticChannelView => Boolean(channel && (!delegateId || channel.memberDelegateIds.includes(delegateId))));
  }

  channel(channelId: string): DiplomaticChannelView | undefined {
    const row = this.store.db.prepare('SELECT * FROM diplomatic_channels WHERE id=?').get(channelId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const members = this.store.db.prepare('SELECT delegate_id FROM diplomatic_channel_members WHERE channel_id=? AND left_step_seq IS NULL ORDER BY role DESC,delegate_id').all(channelId) as Array<{delegate_id:string}>;
    const messages = this.store.db.prepare("SELECT id,sender_delegate_id,text,committed_step_id,created_at FROM delegate_messages WHERE context_kind='diplomatic_channel' AND context_id=? ORDER BY created_at,id").all(channelId) as Array<Record<string, unknown>>;
    return {
      id: String(row.id), runId: String(row.run_id), title: String(row.title), purpose: String(row.purpose), status: String(row.status) as 'open'|'closed',
      memberDelegateIds: members.map((item) => item.delegate_id),
      messages: messages.map((message) => ({ id:String(message.id), channelId, senderDelegateId:String(message.sender_delegate_id), text:String(message.text), committedStepId:message.committed_step_id===null?null:String(message.committed_step_id), createdAt:String(message.created_at) })),
      createdAt: String(row.created_at), closedAt: row.closed_at===null?null:String(row.closed_at),
    };
  }

  createChannel(runId: string, input: CreateDiplomaticChannel): DiplomaticChannelView {
    const roster = new Set(this.store.delegates(runId).map((delegate) => delegate.id));
    const members = [...new Set(input.memberDelegateIds)];
    if (members.length < 2 || members.some((id) => !roster.has(id))) throw new ValidationError('Select at least two roster delegates.', 'invalid_request');
    const id = `dip_${randomUUID().replaceAll('-','')}`;
    const createdAt = new Date().toISOString();
    const stepSeq = this.store.getRun(runId)?.stepSeq ?? 0;
    this.store.transaction(() => {
      this.store.db.prepare("INSERT INTO diplomatic_channels(id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at) VALUES(?,?,?,?, 'open',NULL,NULL,?,NULL)").run(id,runId,input.title.trim(),input.purpose.trim(),createdAt);
      const insert = this.store.db.prepare("INSERT INTO diplomatic_channel_members(channel_id,delegate_id,role,joined_step_seq,left_step_seq) VALUES(?,?,?,?,NULL)");
      members.forEach((delegateId,index)=>insert.run(id,delegateId,index===0?'host':'member',stepSeq));
    });
    return this.channel(id)!;
  }

  closeChannel(runId: string, channelId: string): DiplomaticChannelView {
    const changed = this.store.db.prepare("UPDATE diplomatic_channels SET status='closed',closed_at=? WHERE id=? AND run_id=? AND status='open'").run(new Date().toISOString(),channelId,runId);
    if (changed.changes !== 1) throw new NotFoundError('Open diplomatic channel not found.', 'not_found');
    return this.channel(channelId)!;
  }

  sendMessage(runId: string, channelId: string, input: SendDiplomaticMessage): DiplomaticChannelView {
    const channel = this.channel(channelId);
    if (!channel || channel.runId !== runId || channel.status !== 'open') throw new NotFoundError('Open diplomatic channel not found.', 'not_found');
    if (!channel.memberDelegateIds.includes(input.senderDelegateId)) throw new ValidationError('The sender is not a channel member.', 'invalid_request');
    const id=`dmsg_${randomUUID().replaceAll('-','')}`;
    const createdAt=new Date().toISOString();
    const recipients=channel.memberDelegateIds.filter((item)=>item!==input.senderDelegateId);
    this.store.transaction(()=>{
      this.store.db.prepare("INSERT INTO delegate_messages(id,run_id,context_kind,context_id,sender_delegate_id,recipient_kind,recipient_json,subject,text,text_hash,author_controller_type,author_principal_id,author_invocation_id,author_command_id,committed_step_id,created_at) VALUES(?,?,?,?,?,'group',?,NULL,?,'operator','human',NULL,NULL,NULL,NULL,?)").run(id,runId,'diplomatic_channel',channelId,input.senderDelegateId,JSON.stringify(recipients),input.text.trim(),createdAt);
      const insert=this.store.db.prepare("INSERT INTO delegate_message_deliveries(id,run_id,message_id,recipient_delegate_id,recipient_kind,delivered_step_id,created_at) VALUES(?,?,?,?, 'delegate',NULL,?)");
      recipients.forEach((recipientId)=>insert.run(`dly_${id}_${recipientId}`,runId,id,recipientId,createdAt));
    });
    return this.channel(channelId)!;
  }

  listCrises(runId: string): CrisisView[] {
    const rows=this.store.db.prepare("SELECT * FROM crisis_updates WHERE run_id=? ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'response_complete' THEN 1 ELSE 2 END,created_at DESC").all(runId) as Array<Record<string,unknown>>;
    return rows.map((row)=>{
      const crisisId=String(row.id);
      const responses=this.store.db.prepare('SELECT * FROM crisis_responses WHERE crisis_id=? ORDER BY created_at,id').all(crisisId) as Array<Record<string,unknown>>;
      return { id:crisisId,runId:String(row.run_id),title:String(row.title),summary:String(row.summary),severity:String(row.severity) as CrisisView['severity'],status:String(row.status) as CrisisView['status'],affectedDelegateIds:parseIds(row.affected_delegate_ids_json),responseDeadlineTurns:Number(row.response_deadline_turns),source:String(row.source),issuedStepId:row.issued_step_id===null?null:String(row.issued_step_id),responses:responses.map((response)=>({id:String(response.id),crisisId,delegateId:String(response.delegate_id),responseType:String(response.response_type) as CrisisView['responses'][number]['responseType'],visibility:String(response.visibility) as CrisisView['responses'][number]['visibility'],text:String(response.text),targetDelegateIds:parseIds(response.target_delegate_ids_json),committedStepId:response.committed_step_id===null?null:String(response.committed_step_id),createdAt:String(response.created_at)})),createdAt:String(row.created_at),resolvedAt:row.resolved_at===null?null:String(row.resolved_at) };
    });
  }

  insertCrisis(runId: string, crisisId: string, input: CreateCrisis, issuedStepId: string | null): void {
    this.store.db.prepare("INSERT INTO crisis_updates(id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at) VALUES(?,?,?,?,?,'active',?,?,?,?,?,NULL,NULL)").run(crisisId,runId,input.title,input.summary,input.severity,JSON.stringify(input.affectedDelegateIds),input.responseDeadlineTurns,issuedStepId,input.source,new Date().toISOString());
  }

  resolveCrisis(runId: string, crisisId: string): CrisisView {
    const changed=this.store.db.prepare("UPDATE crisis_updates SET status='resolved',resolved_at=? WHERE id=? AND run_id=? AND status!='resolved'").run(new Date().toISOString(),crisisId,runId);
    if(changed.changes!==1)throw new NotFoundError('Active crisis not found.','not_found');
    return this.listCrises(runId).find((item)=>item.id===crisisId)!;
  }
}
