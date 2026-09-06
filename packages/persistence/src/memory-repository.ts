/**
 * MemoryRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: memory-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { createHash } from 'node:crypto';
import type { Statement } from 'better-sqlite3';
import type { Sqlite } from './repositories.js';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';

function now(): string { return new Date().toISOString(); }

export class MemoryRepository {
  /** §audit PERF-03: hot prepared-statement cache — better-sqlite3 parses +
   * plans per prepare(); the per-prompt memory/session reads re-prepare the
   * same SQL every continuation. Bounded: lineage predicates vary by depth.
   * ponytail: clear-on-full instead of LRU. */
  private readonly stmts = new Map<string, Statement>();
  private stmt(sql: string): Statement {
    const cached = this.stmts.get(sql);
    if (cached) return cached;
    if (this.stmts.size > 96) this.stmts.clear();
    const fresh = this.db.prepare(sql);
    this.stmts.set(sql, fresh);
    return fresh;
  }
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  /** §timeline-064 Task 2 (§4.2/§4.5): a memory write reserves a fresh
   * immutable revision from the per-(run,delegate,kind) allocator (atomic
   * UPDATE..RETURNING — never MAX(revision)+1, never reuse), inserts the
   * revision row, and advances the ACTIVE branch's head pointer. stepSeq is
   * the committing step (NULL → preparation/bootstrap write, which still
   * stamps explicit branch ownership through the head row, not null-global). */
  saveMemory(kind: 'research' | 'notebook', runId: string, delegateId: string, content: string, codePoints: number, stepSeq: number | null): number {
    const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions';
    // Seed from MAX(revision)+1 so runtime-inserted bootstrap revisions
    // (revision 0, NULL step) never collide with the allocator.
    this.stmt(`INSERT OR IGNORE INTO memory_revision_sequences(run_id,delegate_id,kind,next_revision)
      SELECT ?,?,?,COALESCE((SELECT MAX(revision) FROM ${table} WHERE run_id=? AND delegate_id=?),-1)+1`).run(runId, delegateId, kind, runId, delegateId);
    const revision = (this.stmt('UPDATE memory_revision_sequences SET next_revision=next_revision+1 WHERE run_id=? AND delegate_id=? AND kind=? RETURNING next_revision-1 AS revision').get(runId, delegateId, kind) as { revision: number }).revision;
    this.stmt(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId, delegateId, revision, content, codePoints, createHash('sha256').update(content).digest('hex'), revision - 1, stepSeq);
    const branchId = this.activeBranchId(runId);
    if (branchId) this.setMemoryBranchHead(runId, branchId, delegateId, kind, revision);
    return revision;
  }

  /** §timeline-064 Task 2 (§4.6): create/update ONLY the branch head
   * pointer. Never inserts a memory revision — rollback must not synthesize
   * revision rows. */
  setMemoryBranchHead(runId: string, branchId: string, delegateId: string, kind: 'research' | 'notebook', revision: number): void {
    this.stmt('INSERT INTO memory_branch_heads(run_id,branch_id,delegate_id,kind,revision,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,branch_id,delegate_id,kind) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at')
      .run(runId, branchId, delegateId, kind, revision, now());
  }

  /** The run's current branch, or null when none is active (unit contexts). */
  private activeBranchId(runId: string): string | null {
    const row = this.stmt('SELECT active_branch_id AS activeBranchId FROM runs WHERE id=?').get(runId) as { activeBranchId: string | null } | undefined;
    return row?.activeBranchId ?? null;
  }

  /** §timeline-064 Task 2 (§4.4): current memory is a HEAD-POINTER read —
   * resolve the active branch, read its head row, fetch that exact revision.
   * No ORDER BY revision DESC + lineage filtering on the active path. */
  readMemory(kind: 'research' | 'notebook', runId: string, delegateId: string): { revision:number; content:string; codePoints:number } {
    const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions';
    const branchId = this.activeBranchId(runId);
    if (!branchId) return this.readMemoryLegacy(table, runId, delegateId, null);
    const head = this.stmt('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get(runId, branchId, delegateId, kind) as { revision: number } | undefined;
    if (!head) return { revision: 0, content: '', codePoints: 0 };
    const row = this.stmt(`SELECT revision,content,code_points FROM ${table} WHERE run_id=? AND delegate_id=? AND revision=?`).get(runId, delegateId, head.revision) as { revision:number; content:string; code_points:number } | undefined;
    if (!row) return { revision: 0, content: '', codePoints: 0 };
    return { revision: row.revision, content: row.content, codePoints: row.code_points };
  }

  private readMemoryLegacy(table: string, runId: string, delegateId: string, stepSeq: number | null): { revision:number; content:string; codePoints:number } {
    const row = stepSeq === null
      ? this.stmt(`SELECT revision,content,code_points FROM ${table} WHERE run_id=? AND delegate_id=? ORDER BY revision DESC LIMIT 1`).get(runId,delegateId) as {revision:number;content:string;code_points:number}|undefined
      : this.stmt(`SELECT revision,content,code_points FROM ${table} WHERE run_id=? AND delegate_id=? AND (committed_step_seq IS NULL OR committed_step_seq<=?) ORDER BY revision DESC LIMIT 1`).get(runId,delegateId,stepSeq) as {revision:number;content:string;code_points:number}|undefined;
    if (!row) return { revision: 0, content: '', codePoints: 0 };
    return { revision:row.revision,content:row.content,codePoints:row.code_points };
  }

  /** §19.5: the memory revision committed at or before stepSeq (NULL
   * committed_step_seq is the bootstrap revision zero at step 0) — historical
   * inspection never leaks future private state. Branch-aware: the historical
   * view is the newest revision on the visible lineage committed by stepSeq.
   * §timeline-064 Task 2 (§4.8): LEFT JOIN — an inner join would discard
   * NULL-step (bootstrap) rows before the IS NULL disjunct could keep them. */
  readMemoryAtStep(kind: 'research' | 'notebook', runId: string, delegateId: string, stepSeq: number): { revision:number; content:string; codePoints:number } {
    const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions';
    const lineage = visibleLineageOf(this.db, runId);
    if (lineage.length === 0) return this.readMemoryLegacy(table, runId, delegateId, stepSeq);
    const pred = visibleLineagePredicate('s', lineage);
    // v2 Task 10 (§12): the NULL (bootstrap) disjunct must be OUTER —
    // `step<=? AND (step IS NULL OR lineage)` made NULL-step bootstrap
    // revisions invisible at every step, including the step-0 bootstrap read.
    const row = this.stmt(`SELECT r.revision,r.content,r.code_points FROM ${table} r
      LEFT JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.committed_step_seq
      WHERE r.run_id=? AND r.delegate_id=? AND (r.committed_step_seq IS NULL OR (r.committed_step_seq<=? AND ${pred.sql}))
      ORDER BY r.revision DESC LIMIT 1`).get(runId,delegateId,stepSeq,...pred.params) as {revision:number;content:string;code_points:number}|undefined;
    if (!row) return { revision: 0, content: '', codePoints: 0 };
    return { revision:row.revision,content:row.content,codePoints:row.code_points };
  }

  /** §10: a session belongs to a timeline branch. The id embeds the branch
   * so generations reused across branches never collide on the PK; the
   * (run_id, branch_id, delegate_id, phase, generation) unique key encodes
   * the real lineage semantics. */
  addSession(runId: string, delegateId: string, phase: 'preparation' | 'conference', generation: number, branchId: string): void { this.stmt('INSERT INTO agent_sessions(id,run_id,delegate_id,branch_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,?,0,?)').run(`ses_${branchId}_${delegateId}_${phase}_${generation}`,runId,delegateId,branchId,phase,generation,'active','v1','[]'); }

  // §audit PERF-08: session history materializes from the canonical
  // provider_messages rows (committed, session-scoped, ordered) — the
  // history_json blob is never parsed/appended/reserialized on the hot path.
  /** §10: session selection is ACTIVE-LINEAGE aware — the caller passes the
   * run's current branch; sessions preserved on other branches are history,
   * never the active prompt materialization. */
  activeSessionInfo(runId:string,delegateId:string,phase:'preparation'|'conference',branchId:string):{id:string;cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>;historyRepairs:number}|undefined{const row=this.stmt("SELECT id,event_cursor FROM agent_sessions WHERE run_id=? AND branch_id=? AND delegate_id=? AND phase=? AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,branchId,delegateId,phase) as {id:string;event_cursor:number}|undefined;if(!row)return undefined;const rows=this.stmt("SELECT id,role,normalized_content,normalized_payload_json FROM provider_messages WHERE session_id=? AND record_state='committed' ORDER BY created_at,message_order,id").all(row.id) as Array<{id:string;role:string;normalized_content:string;normalized_payload_json:string|null}>;const history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>=[];const historyMessageIds:string[]=[];for(const message of rows){if(!['system','user','assistant','tool'].includes(message.role))continue;const item=message.normalized_payload_json?JSON.parse(message.normalized_payload_json) as Record<string,unknown>:{role:message.role,content:message.normalized_content};history.push({role:item.role as 'system'|'user'|'assistant'|'tool',content:String(item.content??''),...(item.toolCalls?{toolCalls:item.toolCalls as Array<{id:string;name:string;arguments:Record<string,unknown>}>}:{}),...(item.toolCallId?{toolCallId:String(item.toolCallId)}:{})});historyMessageIds.push(message.id);}
    // §API-contract normalization: the provider gateway requires every
    // assistant tool_calls entry to be answered by a tool message, and
    // every tool message to pair with a preceding tool_calls entry.
    // Conversations interrupted mid-batch (or affected by the former
    // mixed-batch drop) may carry unpaired entries — replaying them would
    // make the next provider call fail deterministically with a 400. Drop
    // unpaired entries here so a resumed run always sends a balanced
    // request (an unanswered read call can simply be re-issued by the
    // model).
    const answeredIds=new Set(history.filter((message)=>message.role==='tool'&&message.toolCallId).map((message)=>message.toolCallId as string));
    const rebuilt:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>=[];
    let lastAssistantIds:Set<string>|null=null;
    let messageIndex=0;
    // §19: defensive normalization is NOT the primary mechanism — the batch
    // executor writes balanced assistant+tool pairs and commits them
    // atomically, so NEW committed history is balanced by construction.
    // Only staged rows are filtered before this loop; a repair against
    // COMMITTED rows is therefore legacy malformed history or an impossible
    // committed invariant violation, and each dropped entry is counted on
    // the session row (history_repairs) so the operator can see it.
    let repairs = 0;
    const repairedMessageIds: string[] = [];
    for(const message of history){
      const messageId=historyMessageIds[messageIndex]!;messageIndex+=1;
      if(message.role==='assistant'){
        const toolCalls=(message.toolCalls??[]).filter((call)=>answeredIds.has(call.id));
        const droppedCalls=(message.toolCalls?.length ?? 0) - toolCalls.length;
        if(droppedCalls>0){repairs += droppedCalls;repairedMessageIds.push(messageId);}
        lastAssistantIds=new Set(toolCalls.map((call)=>call.id));
        rebuilt.push(toolCalls.length?{role:'assistant',content:message.content,toolCalls}:{role:'assistant',content:message.content});
      }else if(message.role==='tool'){
        if(!lastAssistantIds||!message.toolCallId||!lastAssistantIds.has(message.toolCallId)){repairs += 1;repairedMessageIds.push(messageId);continue;}
        lastAssistantIds.delete(message.toolCallId);
        rebuilt.push(message);
      }else{
        lastAssistantIds=null;
        rebuilt.push(message);
      }
    }
    if(repairedMessageIds.length>0){
      // §19: ledger insert is idempotent — the same malformed row is never
      // double-counted by repeated materializations.
      const insert=this.stmt('INSERT OR IGNORE INTO agent_session_history_repairs(session_id,message_id,repaired_at) VALUES(?,?,?)');
      const stamp=new Date().toISOString();
      for(const messageId of repairedMessageIds)insert.run(row.id,messageId,stamp);
      repairs=(this.stmt('SELECT COUNT(*) AS n FROM agent_session_history_repairs WHERE session_id=?').get(row.id) as {n:number}).n;
    }
    return {id:row.id,cursor:row.event_cursor,history:rebuilt,historyRepairs:repairs};}

  activeSession(runId:string,delegateId:string,phase:'preparation'|'conference',branchId:string):{cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined{const session=this.activeSessionInfo(runId,delegateId,phase,branchId);return session&&{cursor:session.cursor,history:session.history};}

  // §audit PERF-08: appendSessionHistory removed — provider_messages rows are canonical.
  advanceSessionCursor(runId:string,delegateId:string,publicSeq:number):void{this.stmt("UPDATE agent_sessions SET event_cursor=MAX(event_cursor,?) WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active'").run(publicSeq,runId,delegateId);}

  traceSessions(runId: string): unknown[] { return this.stmt('SELECT id,phase FROM agent_sessions WHERE run_id=?').all(runId); }

  /** Earliest compaction candidate (committed record_state, active session, compact/hard_stop telemetry). */
  compactionCandidate(runId: string): string | undefined {
    // §prep-verify: compaction is a CONFERENCE-phase operation — the query
    // must only consider conference sessions. A preparation session at the
    // recall ceiling (handed to the review hold via context_exhausted) is
    // never compactable and must never select a compaction candidate while
    // the run still sits in preparation_review (observed: the engine then
    // crashed on "Conference session is unavailable for compaction").
    const row = this.stmt("SELECT context_telemetry.delegate_id FROM context_telemetry JOIN agent_sessions ON agent_sessions.id=context_telemetry.session_id WHERE context_telemetry.run_id=? AND context_telemetry.record_state='committed' AND agent_sessions.status='active' AND agent_sessions.phase='conference' AND context_telemetry.level IN ('compact','hard_stop') ORDER BY context_telemetry.created_at,context_telemetry.id LIMIT 1").get(runId) as { delegate_id: string } | undefined;
    return row?.delegate_id;
  }

  /** §Phase-1: one persisted committee session row with parsed JSON columns. */
  sessionState(sessionId: string): Record<string, unknown> | null {
    // §Phase-4: the active UnmoderatedCaucusSession JSON is persisted in
    // committee_sessions.config_json (migration 020) — there is no
    // state_json column.
    const row = this.stmt('SELECT config_json FROM committee_sessions WHERE id=?').get(sessionId) as { config_json: string } | undefined;
    return row ? (JSON.parse(row.config_json) as Record<string, unknown>) : null;
  }

  sessionRow(id: string): { id: string; runId: string; kind: string; status: string; stage: string; topic: string; totalSeconds: number; remainingSeconds: number; originType: string; originRefId: string | null; suspendedPhase: string; returnPhase: string; config: Record<string, unknown>; finalState: Record<string, unknown> | null; openedStepId: string | null; closedStepId: string | null; createdAt: string; completedAt: string | null } | undefined {
    const row = this.stmt('SELECT id,run_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,final_state_json,opened_step_id,closed_step_id,created_at,completed_at FROM committee_sessions WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { id: String(row.id), runId: String(row.run_id), kind: String(row.session_kind), status: String(row.status), stage: String(row.stage), topic: String(row.topic), totalSeconds: Number(row.total_seconds), remainingSeconds: Number(row.remaining_seconds), originType: String(row.origin_type), originRefId: row.origin_ref_id === null ? null : String(row.origin_ref_id), suspendedPhase: String(row.suspended_phase), returnPhase: String(row.return_phase), config: JSON.parse(String(row.config_json)) as Record<string, unknown>, finalState: row.final_state_json === null ? null : (JSON.parse(String(row.final_state_json)) as Record<string, unknown>), openedStepId: row.opened_step_id === null ? null : String(row.opened_step_id), closedStepId: row.closed_step_id === null ? null : String(row.closed_step_id), createdAt: String(row.created_at), completedAt: row.completed_at === null ? null : String(row.completed_at) };
  }

  /** §Phase-1: full session history for a run in open order (oldest first). */
  sessionHistory(runId: string): Array<{ id: string; kind: string; status: string; stage: string; topic: string; totalSeconds: number; remainingSeconds: number; originType: string; suspendedPhase: string; returnPhase: string; openedStepId: string | null; closedStepId: string | null; createdAt: string; completedAt: string | null }> {
    return (this.stmt('SELECT id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,opened_step_id,closed_step_id,created_at,completed_at FROM committee_sessions WHERE run_id=? ORDER BY id').all(runId) as Record<string, unknown>[]).map((row) => ({ id: String(row.id), kind: String(row.session_kind), status: String(row.status), stage: String(row.stage), topic: String(row.topic), totalSeconds: Number(row.total_seconds), remainingSeconds: Number(row.remaining_seconds), originType: String(row.origin_type), suspendedPhase: String(row.suspended_phase), returnPhase: String(row.return_phase), openedStepId: row.opened_step_id === null ? null : String(row.opened_step_id), closedStepId: row.closed_step_id === null ? null : String(row.closed_step_id), createdAt: String(row.created_at), completedAt: row.completed_at === null ? null : String(row.completed_at) }));
  }

  sessionsForRun(runId: string): Array<Record<string, unknown>> {
    return this.stmt('SELECT * FROM committee_sessions WHERE run_id=? ORDER BY id').all(runId) as Array<Record<string, unknown>>;
  }

  presentationSessionsForDocument(runId: string, documentId: string): Array<{ id: string; status: string; stage: string }> {
    return this.stmt("SELECT id, status, stage FROM committee_sessions WHERE run_id=? AND session_kind='draft_resolution_presentation' AND json_extract(config_json, '$.draftResolutionId')=? ORDER BY created_at,id").all(runId, documentId) as Array<{ id: string; status: string; stage: string }>;
  }
}
