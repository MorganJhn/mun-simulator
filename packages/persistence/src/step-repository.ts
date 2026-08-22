/**
 * StepRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: step-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { createHash } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { canTransitionStatus, type CommitteeDocumentStatus } from '../../domain/src/documents.js';
import { SqliteRuntimeEventStore, type Sqlite } from './repositories.js';
import { now } from './database.js';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';
import type { NewRuntimeEvent } from '../../domain/src/runtime-event.js';
import type { ProceduralPhase, RunStatus, TraceEvent } from '../../contracts/src/index.js';
import type { Statement } from 'better-sqlite3';
import type { RunRepository } from './run-repository.js';
import type { SubstreamRepository } from './substream-repository.js';
import type { MotionRepository } from './motion-repository.js';
import type { TimelineRepository } from './timeline-repository.js';

function operationTargetColumn(operation: { type: string; clauseId?: string; subclauseId?: string }): string | null {
  if (operation.type === 'set_title' || operation.type === 'set_topic') return operation.type === 'set_title' ? 'title' : 'topic';
  if (operation.type === 'comment') return null;
  return operation.clauseId ?? operation.subclauseId ?? null;
}

function expectedTargetRevisionColumn(operation: { type: string; expectedClauseRevision?: number; expectedSubclauseRevision?: number }): number | null {
  return operation.expectedClauseRevision ?? operation.expectedSubclauseRevision ?? null;
}

export class StepRepository {
  constructor(
    private readonly db: Sqlite,
    private readonly runs: RunRepository,
    private readonly substream: SubstreamRepository,
    private readonly motions: MotionRepository,
    private readonly timelines: TimelineRepository,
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

  preflightCommit(runId: string, attemptId: string, expectedPhase: string, expectedStepSeq: number, expectedStateBeforeHash: string): void {
    this.transaction(() => {
      const run = this.runs.getRun(runId);
      const attempt = this.db.prepare('SELECT status,intended_step_seq,phase_before,state_before_hash,worker_owner,worker_epoch FROM step_attempts WHERE id=? AND run_id=?').get(attemptId, runId) as { status: string; intended_step_seq: number; phase_before: string; state_before_hash: string | null; worker_owner: string; worker_epoch: number } | undefined;
      if (!run || !attempt || attempt.status !== 'running') throw Object.assign(new Error('Commit fencing gate rejected the attempt.'), { code: 'worker_fenced' });
      if (attempt.intended_step_seq !== expectedStepSeq || attempt.phase_before !== expectedPhase) throw Object.assign(new Error('Commit fencing gate rejected stale step or phase.'), { code: 'stale_execution' });
      if (!attempt.state_before_hash || attempt.state_before_hash !== expectedStateBeforeHash) throw Object.assign(new Error('Commit fencing gate rejected stale state.'), { code: 'stale_attempt_state' });
      const control = this.db.prepare('SELECT worker_owner,worker_epoch,lease_expires_at,active_attempt_id FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null; active_attempt_id: string | null } | undefined;
      if (!control || control.active_attempt_id !== attemptId || control.worker_owner !== attempt.worker_owner || control.worker_epoch !== attempt.worker_epoch || !control.lease_expires_at || control.lease_expires_at <= now()) throw Object.assign(new Error('Commit fencing gate rejected worker ownership.'), { code: 'worker_fenced' });
      // Phase B (§6): the DURABLE stop fence — a stop_now accepted in any
      // process before authoritative commit invalidates the commit, even if
      // this process never observed the local AbortController abort.
      const stopped = this.db.prepare('SELECT stop_requested FROM run_control WHERE run_id=?').get(runId) as { stop_requested: number } | undefined;
      if (stopped?.stop_requested === 1) throw Object.assign(new Error('Commit fencing gate rejected a stopped run.'), { code: 'stop_requested' });
      const openActivities = this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')").get(attemptId) as { n: number };
      if (openActivities.n > 0) throw Object.assign(new Error('Commit fencing gate found open activities.'), { code: 'stale_execution' });
      const openTrace = this.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE activity_id IN (SELECT id FROM activities WHERE step_attempt_id=?) AND status NOT IN ('completed','failed','cancelled','abandoned')").get(attemptId) as { n: number };
      if (openTrace.n > 0) throw Object.assign(new Error('Commit fencing gate found open trace nodes.'), { code: 'stale_execution' });
    });
  }


  commitStep(runId: string, type: string, summary: string, next: { status?: RunStatus; phase: ProceduralPhase; state: unknown; events: Array<Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>>; effects?: CommitEffects; attempt?: { id: string } }): { stepId: string; stepSeq: number } {
    return this.transaction(() => { const run = this.runs.getRun(runId); if (!run) throw new Error('Run not found'); // Phase B (§6): the DURABLE commit-time stop fence runs FIRST, inside
      // the commit transaction — a stop_now durably accepted by ANY process
      // before this point invalidates the commit. The throw aborts the whole
      // transaction (no resolution_step, no events, no state transition);
      // the engine classifies 'stop_requested' as cancelled and terminalizes
      // the attempt.
      const stopped = this.db.prepare('SELECT stop_requested FROM run_control WHERE run_id=?').get(runId) as { stop_requested: number } | undefined;
      if (stopped?.stop_requested === 1) throw Object.assign(new Error(`Commit rejected: stop_now accepted for run ${runId}.`), { code: 'stop_requested' });
      const stepSeq = run.stepSeq + 1; const stepId = `${runId}_step_${String(stepSeq).padStart(6, '0')}`; const timestamp = now(); const effects=next.effects??{}; const roomRuntimeInputs: NewRuntimeEvent[] = []; const ownership=this.timelines.stepOwnership(runId); this.stmt('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at,branch_id,branch_step_seq,scheduled_session_instance_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(stepId,runId,stepSeq,type,'committed',summary,timestamp,timestamp,ownership.branchId,ownership.branchStepSeq,ownership.scheduledSessionInstanceId); let eventSeq = (this.stmt('SELECT COALESCE(MAX(event_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n; let publicSeq = (this.stmt('SELECT COALESCE(MAX(public_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n; const insert = this.stmt('INSERT INTO trace_events VALUES(?,?,?,?,?,?,?,?,?,?,?)'); for (const event of next.events) { eventSeq += 1; const publicValue = event.visibility === 'public' ? ++publicSeq : null; insert.run(`${runId}_evt_${String(eventSeq).padStart(6,'0')}`,runId,stepId,eventSeq,publicValue,event.visibility,event.type,event.actorId,event.content,JSON.stringify(event.payload),timestamp); }
      this.writeDelegateSessionEffects(effects, runId, stepId, stepSeq, timestamp);
      if(effects.motions?.length)this.motions.insertMany(runId,stepSeq,effects.motions);
      this.writeBallotAndDrawEffects(effects, runId, stepId, stepSeq, timestamp);
      this.writeCommitteeSessionEffects(effects, runId, stepId, timestamp);
      this.writeTimelineEffects(effects, runId, stepId, stepSeq);
      this.writeChairCommandResults(effects, stepId, timestamp);
      this.writeParticipationSettlements(effects, stepId, timestamp);
      this.writeDocumentEffects(effects, runId, stepId, timestamp, roomRuntimeInputs);

      // §Phase-4: deliberation-room effects — shared with the human action
      // path (applyRoomEffects); every CAS guard lives in commitRoomEffects.
      this.substream.commitRoomEffects(runId, stepId, effects, roomRuntimeInputs, timestamp);
      // §6.3: every committed step has one owning attempt; session-history
      // folding is strictly attempt-scoped — never swept by run alone.
      if (!next.attempt) throw new Error('A committed step requires its owning step attempt.');
      const attemptRow=this.stmt('SELECT resolution_type,worker_epoch,intended_step_seq,phase_before,worker_owner,status,state_before_hash FROM step_attempts WHERE id=?').get(next.attempt.id) as {resolution_type:string;worker_epoch:number;intended_step_seq:number;phase_before:string;worker_owner:string;status:string;state_before_hash:string|null}|undefined;
      if (!attemptRow) throw new Error(`Step attempt ${next.attempt.id} does not exist.`);
      // §4.2: only a running attempt may commit.
      if (attemptRow.status !== 'running') {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} is ${attemptRow.status}; only a running attempt may commit.`), { code: 'worker_fenced' });
      }
      // §4.4: the attempt must target exactly the next step from the phase it planned against.
      if (attemptRow.intended_step_seq !== run.stepSeq + 1) {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} targets step ${attemptRow.intended_step_seq} but the run is at step ${run.stepSeq}.`), { code: 'stale_execution' });
      }
      if (attemptRow.phase_before !== run.phase) {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} planned for phase ${attemptRow.phase_before} but the run is in ${run.phase}.`), { code: 'stale_execution' });
      }
      const control = this.stmt('SELECT worker_owner,worker_epoch,lease_expires_at,active_attempt_id FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null; active_attempt_id: string | null } | undefined;
      if (!control || control.worker_owner !== attemptRow.worker_owner || control.worker_epoch !== attemptRow.worker_epoch) throw Object.assign(new Error(`Fencing: worker ${attemptRow.worker_owner} epoch ${attemptRow.worker_epoch} no longer holds the lease for run ${runId}.`), { code: 'worker_fenced' });
      if (control.lease_expires_at === null || control.lease_expires_at <= timestamp) throw Object.assign(new Error(`Fencing: the worker lease for run ${runId} expired before commit.`), { code: 'worker_fenced' });
      if (control.active_attempt_id !== next.attempt.id) throw Object.assign(new Error(`Fencing: run ${runId} active attempt is ${control.active_attempt_id ?? 'none'}, not ${next.attempt.id}.`), { code: 'worker_fenced' });
      // §7.1: a committed attempt contains no scheduled/running/waiting activity.
      const openActivities = this.stmt("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')").get(next.attempt.id) as { n: number };
      if (openActivities.n > 0) {
        throw new Error(`Step attempt ${next.attempt.id} commits with ${openActivities.n} non-terminal activities.`);
      }
      // §4.5: the attempt must have planned against the current authoritative state.
      const stateBeforeHash = sha256Canonical(this.runs.state(runId));
      if (attemptRow.state_before_hash !== null && attemptRow.state_before_hash !== stateBeforeHash) {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} planned against a different state than the run now holds.`), { code: 'stale_attempt_state' });
      }
      // §audit PERF-08: no history_json folding — provider_messages rows are the
      // canonical session history (materialized by activeSessionInfo).
      const hash = sha256Canonical(next.state);
      // §timeline-061: immutable branch-owned snapshot + head advance. The
      // branch_step_seq comes from stepOwnership (the same value written to
      // the resolution_steps row); the UNIQUE(branch_id, branch_step_seq)
      // constraint makes any divergence from the run step sequence fail
      // loud. Legacy procedural_snapshots is never written.
      const branchId = ownership.branchId ?? run.activeBranchId;
      if (!branchId) throw new Error('A committed step requires an active timeline branch.');
      const head = this.stmt('SELECT head_snapshot_id AS id FROM timeline_branch_heads WHERE run_id=? AND branch_id=?').get(runId, branchId) as { id: string } | undefined;
      const parentSnapshotId = head?.id ?? `${runId}_snap_root`;
      const snapshotId = `${stepId}_snap`;
      this.stmt('INSERT INTO timeline_snapshots(id,run_id,branch_id,branch_step_seq,committed_step_id,parent_snapshot_id,state_json,hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(snapshotId, runId, branchId, ownership.branchStepSeq ?? stepSeq, stepId, parentSnapshotId, JSON.stringify(next.state), hash, timestamp);
      this.stmt('INSERT INTO timeline_branch_heads(run_id,branch_id,head_step_id,head_snapshot_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,branch_id) DO UPDATE SET head_step_id=excluded.head_step_id,head_snapshot_id=excluded.head_snapshot_id,updated_at=excluded.updated_at').run(runId, branchId, stepId, snapshotId, timestamp); if(attemptRow){this.stmt("UPDATE invocations SET status='committed', step_seq=? WHERE run_id=? AND status='validated' AND step_attempt_id=?").run(stepSeq,runId,next.attempt.id);this.stmt("UPDATE provider_messages SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);this.stmt("UPDATE context_telemetry SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);this.stmt("UPDATE tool_calls SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);this.stmt("UPDATE source_accesses SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);}else{this.stmt("UPDATE invocations SET status='committed', step_seq=? WHERE run_id=? AND status='validated'").run(stepSeq,runId);this.stmt("UPDATE provider_messages SET record_state='committed' WHERE run_id=? AND record_state='staged'").run(runId);this.stmt("UPDATE context_telemetry SET record_state='committed' WHERE run_id=? AND record_state='staged'").run(runId);} this.stmt('UPDATE runs SET status=?,phase=?,step_seq=?,state_json=?,updated_at=? WHERE id=?').run(next.status ?? run.status,next.phase,stepSeq,JSON.stringify(next.state),timestamp,runId);
      // Authoritative runtime events, appended in the SAME transaction as the
      // committed step (revision directive §9.7, §4.8).
      const spine = new SqliteRuntimeEventStore(this.db);
      // §E2: the domain-event id embeds the trace event_seq of the batch just
      // inserted above (MAX(event_seq) includes this step's events).
      const firstEventSeq = (this.stmt('SELECT COALESCE(MAX(event_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n - next.events.length;
      const inputs: NewRuntimeEvent[] = [];
      next.events.forEach((item, index) => { if (item.visibility !== 'public' && item.visibility !== 'delegate_private') return; const domainEventId = `${runId}_evt_${String(firstEventSeq + index + 1).padStart(6, '0')}`; inputs.push({ runId, eventType: item.visibility === 'public' ? 'proceeding.public_event_committed' : 'proceeding.private_event_committed', authority: 'authoritative', visibility: item.visibility, channel: 'proceeding', committedStepId: stepId, ...(item.actorId ? { actorId: item.actorId } : {}), status: 'committed', summary: item.content, payload: { ...(item.visibility === 'public' ? item.payload : {}), domainEventId, type: item.type, content: item.content, actorId: item.actorId, committedStepId: stepId } }); });
      inputs.push({ runId, eventType: 'proceeding.phase_changed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', committedStepId: stepId, payload: { phaseBefore: run.phase, phaseAfter: next.phase, committedStepId: stepId, stepSeq } });
      if (attemptRow) inputs.push({ runId, eventType: 'step_attempt.committed', authority: 'authoritative', visibility: 'system', channel: 'technical', stepAttemptId: next.attempt.id, committedStepId: stepId, status: 'committed', summary: `Step attempt ${attemptRow.intended_step_seq} committed.`, payload: { attemptId: next.attempt.id, intendedStepSeq: attemptRow.intended_step_seq, phaseBefore: attemptRow.phase_before, resolutionType: attemptRow.resolution_type, workerEpoch: attemptRow.worker_epoch, committedStepId: stepId, stepSeq, phaseAfter: next.phase, stateAfterHash: hash, firstStreamSeq: 0, lastStreamSeq: 0 } });
      inputs.push({ runId, eventType: 'proceeding.step_committed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', committedStepId: stepId, status: 'committed', summary, payload: { committedStepId: stepId, stepSeq, type, phaseBefore: run.phase, phaseAfter: next.phase, stateAfterHash: hash, firstStreamSeq: 0, lastStreamSeq: 0 } });
      spine.appendMany([...inputs, ...roomRuntimeInputs]);
      // §E2: one contiguous authoritative range covers every event committed
      // by this step (artifact writes and commit events alike).
      const range = this.stmt('SELECT COALESCE(MIN(stream_seq),0) AS firstSeq, COALESCE(MAX(stream_seq),0) AS lastSeq FROM runtime_events WHERE run_id=? AND committed_step_id=?').get(runId, stepId) as { firstSeq: number; lastSeq: number };
      const firstSeq = range.firstSeq;
      const lastSeq = range.lastSeq;
        const evidence = this.stmt('SELECT lease_expires_at FROM run_control WHERE run_id=?').get(runId) as { lease_expires_at: string | null };
        this.stmt("UPDATE step_attempts SET status='committed',finished_at=?,last_stream_seq=?,commit_worker_owner=?,commit_worker_epoch=?,commit_lease_expires_at=?,committed_at=? WHERE id=?").run(timestamp, lastSeq, attemptRow.worker_owner, attemptRow.worker_epoch, evidence.lease_expires_at, timestamp, next.attempt.id);
        this.stmt("UPDATE activities SET committed_step_id=? WHERE step_attempt_id=? AND status IN ('completed','failed','skipped')").run(stepId, next.attempt.id);
        this.stmt('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, next.attempt.id);
      this.stmt('UPDATE resolution_steps SET first_stream_seq=?,last_stream_seq=?,phase_before=?,phase_after=?,state_before_hash=?,state_after_hash=?,state_before_snapshot_id=?,state_after_snapshot_id=?,effects_json=? WHERE id=?').run(firstSeq, lastSeq, run.phase, next.phase, stateBeforeHash, hash, parentSnapshotId, snapshotId, JSON.stringify(effects), stepId);
      if (next.status !== undefined && next.status !== run.status) {
        spine.append({ runId, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', status: next.status, summary: `Run status changed from ${run.status} to ${next.status}.`, payload: { from: run.status, to: next.status } });
      }
      return { stepId, stepSeq }; });
  }


  /**
   * §Phase-4: deliberation-room effects — applied atomically in the SAME
   * transaction as the committed step (never a nested transaction). The
   * serialized message append executes the CAS guard against
   * latest_room_seq inside this outer transaction.
   *
   * commitStep and the human-action path (applyRoomEffects) share this ONE
   * implementation so room rows are always written through the same effect
   * machinery with identical CAS guards. `stepId` is the owning resolution
   * step — null for human actions, which create no step. Effect runtime
   * events are pushed onto `roomRuntimeInputs`; the caller appends them to
   * the runtime spine inside the same transaction.
   */

  /** §audit PERF-07: writeDelegateSessionEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeDelegateSessionEffects(effects: CommitEffects, runId: string, stepId: string, stepSeq: number, timestamp: string): void {
for(const memory of effects.memoryWrites??[]){const table=memory.kind==='research'?'research_revisions':'notebook_revisions';this.stmt(`INSERT OR IGNORE INTO memory_revision_sequences(run_id,delegate_id,kind,next_revision) SELECT ?,?,?,COALESCE((SELECT MAX(revision) FROM ${table} WHERE run_id=? AND delegate_id=?),0)+1`).run(runId,memory.delegateId,memory.kind,runId,memory.delegateId);const revision=(this.stmt('UPDATE memory_revision_sequences SET next_revision=next_revision+1 WHERE run_id=? AND delegate_id=? AND kind=? RETURNING next_revision-1 AS revision').get(runId,memory.delegateId,memory.kind) as {revision:number}).revision;this.stmt(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId,memory.delegateId,revision,memory.content,memory.codePoints,createHash('sha256').update(memory.content).digest('hex'),revision-1,stepSeq);const statsBranch = this.timelines.stepOwnership(runId).branchId;if(statsBranch!==null)this.stmt('INSERT INTO memory_branch_heads(run_id,branch_id,delegate_id,kind,revision,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,branch_id,delegate_id,kind) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at').run(runId,statsBranch,memory.delegateId,memory.kind,revision,timestamp);new SqliteRuntimeEventStore(this.db).append({runId,eventType:'artifact.write_committed',authority:'authoritative',visibility:'system',channel:'technical',committedStepId:stepId,status:'committed',summary:`${memory.kind} write committed for ${memory.delegateId}.`,payload:{kind:memory.kind,delegateId:memory.delegateId,revision,codePoints:memory.codePoints,committedStepId:stepId}});}
for(const message of effects.delegateMessages??[]){
  this.stmt('INSERT INTO delegate_messages(id,run_id,context_kind,context_id,sender_delegate_id,recipient_kind,recipient_json,subject,text,text_hash,author_controller_type,author_principal_id,author_invocation_id,author_command_id,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(message.id,runId,'direct_note',message.authorActivityId,message.senderDelegateId,'delegate',JSON.stringify({delegateId:message.recipientDelegateId}),message.subject,message.text,message.textHash,message.authorControllerType,message.authorPrincipalId,message.authorInvocationId,message.authorCommandId,stepId,timestamp);
  this.stmt('INSERT INTO delegate_message_deliveries(id,run_id,message_id,recipient_delegate_id,recipient_kind,delivered_step_id,created_at) VALUES(?,?,?,?,?,?,?)').run(`dly_${message.id}`,runId,message.id,message.recipientDelegateId,'delegate',stepId,timestamp);
}
// §note-exchange: record the exchanged notes in each affected delegate's own
// conversation history (their active conference session) as user-role
// provider_messages, so the notes appear in the delegate's conversation
// instead of living only in delegate_messages + transient prompt blocks.
for(const note of effects.sessionNotes??[]){
  const noteBranch=this.timelines.stepOwnership(runId).branchId;
  if(noteBranch===null)throw new Error('A session-note effect requires an active timeline branch.');
  const noteSession=this.stmt("SELECT id FROM agent_sessions WHERE run_id=? AND branch_id=? AND delegate_id=? AND phase='conference' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,noteBranch,note.delegateId) as {id:string}|undefined;
  if(!noteSession)continue;
  this.stmt('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_note_${note.messageId}_${note.delegateId}`,runId,noteSession.id,null,2,'user',note.content,JSON.stringify({role:'user',content:note.content}),null,null,null,null,'committed',timestamp);
}
// §prep-revision: operator rejection feedback lands in the returned
// delegate's OWN preparation session history (user-role) — committed with
// the return step, so the revision round's prompt and the delegate's
// conversation tab both carry the feedback it must work on.
for(const feedback of effects.preparationFeedback??[]){
  const feedbackBranch=this.timelines.stepOwnership(runId).branchId;
  if(feedbackBranch===null)throw new Error('A preparation-feedback effect requires an active timeline branch.');
  const feedbackSession=this.stmt("SELECT id FROM agent_sessions WHERE run_id=? AND branch_id=? AND delegate_id=? AND phase='preparation' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,feedbackBranch,feedback.delegateId) as {id:string}|undefined;
  if(!feedbackSession)continue;
  this.stmt('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(`pmsg_feedback_${feedbackBranch}_${feedback.delegateId}_${stepSeq}`,runId,feedbackSession.id,null,2,'user',feedback.content,JSON.stringify({role:'user',content:feedback.content}),null,null,null,null,'committed',timestamp);
}
  }


  /** §audit PERF-07: writeBallotAndDrawEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeBallotAndDrawEffects(effects: CommitEffects, runId: string, stepId: string, stepSeq: number, timestamp: string): void {
for(const ballot of effects.ballots??[]){this.stmt('INSERT INTO ballots VALUES(?,?,?,?,?,?,?)').run(ballot.id,runId,ballot.motionId,ballot.requiredYes,ballot.yesCount,ballot.passed?1:0,stepSeq);for(const vote of ballot.votes)this.stmt('INSERT INTO votes VALUES(?,?,?,?,?)').run(vote.id,ballot.id,vote.delegateId,vote.choice,vote.valid?1:0);}
for(const draw of effects.randomDraws??[])this.stmt('INSERT INTO random_draws(id,run_id,step_seq,purpose,algorithm,seed,candidates_json,result_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(draw.id,runId,stepSeq,draw.purpose,draw.algorithm,draw.seed,JSON.stringify(draw.candidates),JSON.stringify(draw.result));
// §timeline-062 (§6.3): speaking counts are branch-owned. The increment
// lands on the committed step's branch (stepOwnership resolves the active
// branch inside this transaction) — a fork never inherits abandoned-future
// speech. run_delegates.speaking_count is legacy roster mirror (migration
// 062 backfilled it once; delegates() now reads the branch aggregate).
const statsBranch = this.timelines.stepOwnership(runId).branchId;
for(const delegateId of effects.speakingCountIncrements??[]){if(statsBranch===null)throw new Error('A speaking-count effect requires an active timeline branch.');this.stmt('INSERT INTO delegate_branch_stats(run_id,branch_id,delegate_id,speaking_count) VALUES(?,?,?,1) ON CONFLICT(run_id,branch_id,delegate_id) DO UPDATE SET speaking_count=speaking_count+1').run(runId,statsBranch,delegateId);}
// §10: agent sessions are branch-scoped. Every effect below binds to the
// SAME lineage the committed step belongs to (stepOwnership resolves the
// run's active branch inside this transaction) — ids embed the branch so
// generations reused on a fresh branch never collide with preserved
// history, and lookups never see another branch's sessions.
const lineage = this.timelines.stepOwnership(runId);
if (lineage.branchId === null) throw new Error('A session effect requires an active timeline branch.');
const branchId = lineage.branchId;
for(const cursor of effects.cursorAdvances??[])this.stmt("UPDATE agent_sessions SET event_cursor=MAX(event_cursor,?) WHERE run_id=? AND branch_id=? AND delegate_id=? AND phase='conference' AND status='active'").run(cursor.publicSeq,runId,branchId,cursor.delegateId);
if(effects.archivePreparationSessions)this.stmt("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND branch_id=? AND phase='preparation' AND status='active'").run(runId,branchId);
for(const delegateId of effects.startConferenceSessions??[])this.stmt('INSERT INTO agent_sessions(id,run_id,delegate_id,branch_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,?,0,?)').run(`ses_${branchId}_${delegateId}_conference_1`,runId,delegateId,branchId,'conference',1,'active','v1','[]');
for(const compaction of effects.compactSessions??[]){const active=this.stmt("SELECT id,event_cursor,generation FROM agent_sessions WHERE run_id=? AND branch_id=? AND delegate_id=? AND phase='conference' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,branchId,compaction.delegateId) as {id:string;event_cursor:number;generation:number}|undefined;if(!active)throw new Error('Conference session is unavailable for compaction.');this.stmt("UPDATE agent_sessions SET status='archived' WHERE id=?").run(active.id);const generation=active.generation+1;const sessionId=`ses_${branchId}_${compaction.delegateId}_conference_${generation}`;this.stmt('INSERT INTO agent_sessions(id,run_id,delegate_id,branch_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,?, ?,?)').run(sessionId,runId,compaction.delegateId,branchId,'conference',generation,'active','v1',active.event_cursor,JSON.stringify([{role:'system',content:compaction.brief}]));/* §audit PERF-08: the compaction brief is canonical history — a committed provider_message row on the new generation session (materialized by activeSessionInfo). */this.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(`pmsg_brief_${branchId}_${compaction.delegateId}_${generation}`,runId,sessionId,null,0,'system',compaction.brief,null,null,null,null,null,'committed',timestamp);}
for(const fresh of effects.startFreshConferenceSessions??[]){const active=this.stmt("SELECT id,event_cursor,generation FROM agent_sessions WHERE run_id=? AND branch_id=? AND delegate_id=? AND phase='conference' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,branchId,fresh.delegateId) as {id:string;event_cursor:number;generation:number}|undefined;const generation=(active?.generation??0)+1;if(active)this.stmt("UPDATE agent_sessions SET status='archived' WHERE id=?").run(active.id);const sessionId=`ses_${branchId}_${fresh.delegateId}_conference_${generation}`;this.stmt('INSERT INTO agent_sessions(id,run_id,delegate_id,branch_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,?, ?,?)').run(sessionId,runId,fresh.delegateId,branchId,'conference',generation,'active','v1',active?.event_cursor??0,JSON.stringify([{role:'system',content:fresh.brief}]));this.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(`pmsg_session_brief_${branchId}_${fresh.delegateId}_${generation}`,runId,sessionId,null,0,'system',fresh.brief,null,null,null,null,null,'committed',timestamp);}
}

  private writeTimelineEffects(effects: CommitEffects, runId: string, stepId: string, stepSeq: number): void {
    if (effects.scheduledSessionOpen) this.timelines.openScheduledSession({ runId, ...effects.scheduledSessionOpen, openedStepId: stepId });
    if (effects.scheduledSessionBlockIncrement) this.timelines.incrementScheduledSessionBlocks(effects.scheduledSessionBlockIncrement.instanceId);
    if (effects.scheduledSessionComplete) this.timelines.completeScheduledSession({ instanceId: effects.scheduledSessionComplete.instanceId, closedStepId: stepId });
    if (effects.phaseCheckpoint) this.timelines.insertCheckpoint({ runId, stepSeq, ...effects.phaseCheckpoint });
    for (const outcome of effects.milestoneOutcomes ?? []) this.timelines.insertMilestoneOutcome({ runId, committedStepId: stepId, ...outcome });
    if (effects.phaseSummary) this.timelines.insertPhaseSummary({ runId, ...effects.phaseSummary });
    if (effects.freezeDraftResolutions) {
      this.db.prepare('INSERT INTO run_document_policy_state(run_id,branch_id,draft_resolution_creation_closed,deadline_step_id) VALUES(?,?,1,?) ON CONFLICT(run_id,branch_id) DO UPDATE SET draft_resolution_creation_closed=1,deadline_step_id=excluded.deadline_step_id').run(runId, effects.freezeDraftResolutions.branchId, stepId);
      this.db.prepare("UPDATE committee_documents SET edit_mode='frozen',updated_at=? WHERE run_id=? AND document_type='draft_resolution' AND status IN ('draft','active','consolidating')").run(now(), runId);
    }
    for (const ballot of effects.substantiveBallots ?? []) {
      const presentAndVoting = ballot.yesCount + ballot.noCount;
      this.db.prepare('INSERT INTO substantive_ballots(id,run_id,branch_id,scheduled_session_instance_id,document_id,yes_count,no_count,abstain_count,present_and_voting,passed,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(ballot.id, runId, ballot.branchId, ballot.scheduledSessionInstanceId, ballot.documentId, ballot.yesCount, ballot.noCount, ballot.abstainCount, presentAndVoting, ballot.passed ? 1 : 0, stepId, now());
      const insertVote = this.db.prepare('INSERT INTO substantive_votes(ballot_id,delegate_id,choice) VALUES(?,?,?)');
      for (const vote of ballot.votes) insertVote.run(ballot.id, vote.delegateId, vote.choice);
      this.db.prepare('INSERT INTO draft_resolution_outcomes(run_id,branch_id,document_id,outcome,ballot_id) VALUES(?,?,?,?,?) ON CONFLICT(run_id,branch_id,document_id) DO UPDATE SET outcome=excluded.outcome,ballot_id=excluded.ballot_id').run(runId, ballot.branchId, ballot.documentId, ballot.passed ? 'adopted' : 'defeated', ballot.id);
    }
  }


  /** §audit PERF-07: writeCommitteeSessionEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeCommitteeSessionEffects(effects: CommitEffects, runId: string, stepId: string, timestamp: string): void {
// §Phase-1: committee session lifecycle effects — opened/updated/closed
// rows are written in the SAME transaction as the committed step.
for (const open of effects.sessionOpens ?? []) {
  const session = open.session;
  const originRefId = session.origin.type === 'passed_motion' ? session.origin.motionId : session.origin.type === 'chair_command' ? session.origin.chairCommandId : null;
  // §11: the opening step owns the session's lineage — branch_id is the
  // committed step's branch (stepOwnership inside this transaction).
  const sessionLineage = this.timelines.stepOwnership(runId).branchId;
  if (sessionLineage === null) throw new Error('A session open requires an active timeline branch.');
  this.stmt('INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(session.id, runId, sessionLineage, session.kind, session.status, session.stage, session.topic, session.totalSeconds, session.remainingSeconds, session.origin.type, originRefId, session.suspendedPhase, session.returnPhase, JSON.stringify(session), stepId, timestamp);
}
for (const update of effects.sessionUpdates ?? []) {
  const changed = this.stmt("UPDATE committee_sessions SET stage=?,remaining_seconds=?,config_json=?,status=COALESCE(?,status) WHERE id=? AND status IN ('opening','active','closing')").run(update.stage, update.remainingSeconds, update.stateJson, update.status ?? null, update.sessionId);
  if (changed.changes !== 1) throw new Error(`Session ${update.sessionId} is not open; cannot apply a stage update.`);
}
for (const close of effects.sessionCloses ?? []) {
  const changed = this.stmt("UPDATE committee_sessions SET status='closed',final_state_json=?,closed_step_id=?,completed_at=? WHERE id=? AND status IN ('opening','active','closing')").run(close.finalStateJson, stepId, timestamp, close.sessionId);
  if (changed.changes !== 1) throw new Error(`Session ${close.sessionId} is not open; cannot close it.`);
}
  }


  /** §audit PERF-07: writeChairCommandResults — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeChairCommandResults(effects: CommitEffects, stepId: string, timestamp: string): void {
// §Phase-7: chair-command lifecycle completes in the SAME transaction
// as the step that executed it — acceptance, mutation, and lifecycle
// are never split across transactions.
for (const result of effects.chairCommandResults ?? []) {
  if (result.status === 'completed') {
    const changed = this.stmt("UPDATE chair_commands SET status='completed',accepted_step_id=?,completed_at=? WHERE id=? AND status='running'").run(stepId, timestamp, result.commandId);
    if (changed.changes !== 1) throw new Error(`Chair command ${result.commandId} is not running; cannot complete it.`);
  } else {
    const changed = this.stmt("UPDATE chair_commands SET status='rejected',rejection_code=?,rejection_summary=?,completed_at=? WHERE id=? AND status='running'").run(result.rejectionCode ?? 'chair_rejected', result.rejectionSummary ?? '', timestamp, result.commandId);
    if (changed.changes !== 1) throw new Error(`Chair command ${result.commandId} is not running; cannot reject it.`);
  }
}
  }


  /** §audit PERF-07: writeParticipationSettlements — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeParticipationSettlements(effects: CommitEffects, stepId: string, timestamp: string): void {
// §remediation 8.1: durable participation windows settle atomically
// with the step that consumed them — a window never closes across a
// transaction boundary from the step that used it.
for (const settlement of effects.participationWindowSettlements ?? []) {
  const changed = this.stmt("UPDATE participation_windows SET status=?,closed_step_id=?,updated_at=? WHERE id=? AND status='open'").run(settlement.status, stepId, timestamp, settlement.id);
  if (changed.changes !== 1) throw new Error(`Participation window ${settlement.id} is not open; cannot settle it.`);
}
// §remediation 7.2: a validated human submission is consumed atomically
// with the step that used it — never replayed by a later attempt.
for (const consumption of effects.submissionConsumptions ?? []) {
  const changed = this.stmt("UPDATE delegate_action_submissions SET status='consumed',committed_step_id=? WHERE id=? AND status='validated'").run(stepId, consumption.id);
  if (changed.changes !== 1) throw new Error(`Submission ${consumption.id} is not validated; cannot consume it.`);
}
  }


  /** §audit PERF-07: writeDocumentEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeDocumentEffects(effects: CommitEffects, runId: string, stepId: string, timestamp: string, roomRuntimeInputs: NewRuntimeEvent[]): void {
// §timeline-064 Task 3: every mutable document write ALSO lands on the
// committing branch's head (committee_document_branch_heads) — the legacy
// committee_documents columns are kept as a non-authoritative active-branch
// compatibility mirror. Reads for live semantics use the branch head.
const docBranch = this.timelines.stepOwnership(runId).branchId;
if (docBranch === null) throw new Error('A document effect requires an active timeline branch.');
// §Phase-3: collaborative document effects — applied atomically in the
// SAME transaction as the committed step; every row is repository-
// mediated and attempt-scoped (staged rows abandon on cancellation).
for (const create of effects.documentCreates ?? []) {
  this.stmt('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?)')
    .run(create.id, create.runId, create.documentType, create.status, create.editMode, create.title, create.topic, create.ownerDelegateId, create.primaryRoomId, create.createdByDelegateId, stepId, create.visibilityScope, create.workflowKind, timestamp, timestamp);
  this.stmt('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,0,NULL,?,?,NULL,?,?)')
    .run(`${create.id}_r${String(0).padStart(8, '0')}`, create.id, JSON.stringify(create.content), sha256Canonical(create.content), stepId, timestamp);
  this.stmt('INSERT INTO committee_document_branch_heads(run_id,branch_id,document_id,status,edit_mode,title,topic,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,assigned_symbol,updated_at) VALUES(?,?,?,?,?,?,?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?)')
    .run(create.runId, docBranch, create.id, create.status, create.editMode, create.title, create.topic, timestamp);
}
for (const revision of effects.documentRevisionCreates ?? []) {
  // v2 Task 3: the revision precondition reads the ACTIVE BRANCH HEAD, never
  // the legacy mirror. parentRevision must equal the branch head revision
  // (ancestry); the revision identity itself is globally allocated and may
  // skip — the UNIQUE (document_id, revision) constraint enforces identity.
  const head = this.stmt('SELECT current_revision FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?')
    .get(runId, docBranch, revision.documentId) as { current_revision: number } | undefined;
  if (!head) throw new Error(`Document ${revision.documentId} has no branch head on the active branch.`);
  if (revision.parentRevision !== head.current_revision) throw new Error(`Document ${revision.documentId} is at revision ${head.current_revision} on this branch; cannot commit revision ${revision.revision} with parent ${revision.parentRevision}.`);
  this.stmt('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(revision.id, revision.documentId, revision.revision, revision.parentRevision, JSON.stringify(revision.content), revision.contentHash, revision.settlementCycle, stepId, timestamp);
  this.stmt('UPDATE committee_documents SET current_revision=?,updated_at=? WHERE id=?').run(revision.revision, timestamp, revision.documentId);
  this.stmt('UPDATE committee_document_branch_heads SET current_revision=?,updated_at=? WHERE run_id=? AND branch_id=? AND document_id=?').run(revision.revision, timestamp, runId, docBranch, revision.documentId);
}
for (const row of effects.documentOperationResults ?? []) {
  // Room-scoped document operations emit substream runtime events so
  // the room projection can be rebuilt from authoritative events.
  if (row.roomId !== null && row.roomId !== undefined) {
    roomRuntimeInputs.push({ runId, eventType: row.status === 'committed' ? 'document.operation_accepted' : 'document.operation_rejected', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: row.roomId, committedStepId: stepId, actorId: row.authorDelegateId, status: 'committed', summary: row.status === 'committed' ? 'A room document operation was accepted.' : 'A room document operation was rejected.', payload: { documentId: row.documentId, roomId: row.roomId, operationType: row.operation.type, status: row.status, rejectionCode: row.rejectionCode, committedRevision: row.committedRevision } });
  }
  const staged = this.stmt('SELECT id FROM committee_document_operations WHERE id=?').get(row.id) as { id: string } | undefined;
  if (staged) {
    this.stmt("UPDATE committee_document_operations SET status=?,rejection_code=?,committed_revision=?,committed_step_id=?,record_state='committed' WHERE id=?").run(row.status, row.rejectionCode, row.committedRevision, stepId, row.id);
  } else {
    this.stmt('INSERT INTO committee_document_operations(id,run_id,document_id,room_id,batch_id,author_delegate_id,controller_type,base_document_revision,operation_type,target_id,expected_target_revision,operation_json,operation_hash,status,rejection_code,step_attempt_id,activity_id,invocation_id,committed_revision,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.runId, row.documentId, row.roomId, row.batchId, row.authorDelegateId, row.controllerType, row.baseDocumentRevision, row.operation.type, operationTargetColumn(row.operation), expectedTargetRevisionColumn(row.operation), JSON.stringify(row.operation), row.operationHash, row.status, row.rejectionCode, row.stepAttemptId, row.activityId, row.invocationId, row.committedRevision, stepId, 'committed', timestamp);
  }
}
for (const conflict of effects.documentConflictChanges ?? []) {
  this.stmt('INSERT INTO committee_document_conflicts(id,run_id,document_id,target_id,base_document_revision,competing_operation_ids_json,cycle,max_cycles,status,resolution_json,opened_step_id,resolved_step_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,resolution_json=excluded.resolution_json,resolved_step_id=excluded.resolved_step_id')
    .run(conflict.id, conflict.runId, conflict.documentId, conflict.targetId, conflict.baseDocumentRevision, JSON.stringify(conflict.competingOperationIds), conflict.cycle, conflict.maxCycles, conflict.status, conflict.resolution === null ? null : JSON.stringify(conflict.resolution), stepId, conflict.status === 'open' || conflict.status === 'awaiting_sponsor_resolution' ? null : stepId);
}
for (const lock of effects.documentLockChanges ?? []) {
  if (lock.unlockedAtStepSeq !== null) {
    const changed = this.stmt('UPDATE committee_document_locks SET unlocked_at_step_seq=? WHERE document_id=? AND unlocked_at_step_seq IS NULL').run(lock.unlockedAtStepSeq, lock.documentId);
    if (changed.changes !== 1) throw new Error(`Document ${lock.documentId} has no open lock to release.`);
  } else {
    this.stmt('INSERT INTO committee_document_locks(id,document_id,edit_mode,reason,locked_at_step_seq,unlocked_at_step_seq,created_at) VALUES(?,?,?,?,?,NULL,?)').run(lock.id, lock.documentId, lock.editMode, lock.reason, lock.lockedAtStepSeq, timestamp);
  }
}
for (const role of effects.documentRoleChanges ?? []) {
  if (role.action === 'add') {
    // v2 Task 3: the edit gate reads the ACTIVE BRANCH HEAD, never the
    // legacy mirror; document_type is immutable identity from the shared row.
    const identity = this.stmt('SELECT document_type FROM committee_documents WHERE id=?').get(role.documentId) as { document_type: string } | undefined;
    const head = this.stmt('SELECT status,edit_mode FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?')
      .get(runId, docBranch, role.documentId) as { status: string; edit_mode: string } | undefined;
    if (!identity || !head) throw new Error(`Document ${role.documentId} is unavailable on the active branch.`);
    if (identity.document_type !== 'draft_resolution' || head.edit_mode === 'frozen' || head.status === 'submitted' || head.status === 'approved') throw new Error(`Document ${role.documentId} cannot accept role changes.`);
    const opposite = role.role === 'sponsor' ? 'signatory' : 'sponsor';
    const oppositeRow = this.stmt('SELECT 1 FROM committee_document_branch_roles WHERE run_id=? AND branch_id=? AND document_id=? AND delegate_id=? AND role=?').get(runId, docBranch, role.documentId, role.delegateId, opposite);
    if (oppositeRow) throw new Error(`A delegation cannot be both sponsor and signatory on ${role.documentId}.`);
    if (role.role === 'sponsor') {
      // v2 Task 3: sponsor exclusivity counts only docs with a non-terminal
      // ACTIVE BRANCH HEAD — an abandoned-future approval must never block
      // a sponsor assignment on the active branch.
      const another = this.stmt("SELECT r.document_id FROM committee_document_branch_roles r JOIN committee_document_branch_heads h ON h.run_id=r.run_id AND h.branch_id=r.branch_id AND h.document_id=r.document_id WHERE r.run_id=? AND r.branch_id=? AND r.delegate_id=? AND r.role='sponsor' AND r.document_id<>? AND h.status NOT IN ('rejected','withdrawn','superseded') LIMIT 1").get(runId, docBranch, role.delegateId, role.documentId);
      if (another) throw new Error('A delegation may sponsor only one active draft resolution.');
    }
    // v2 Task 3: mirror role writes are a COMPATIBILITY-ONLY cache — the
    // authoritative branch-role rows above were validated and written first;
    // this mirror is never consulted to decide mutation legality.
    this.stmt('INSERT OR IGNORE INTO committee_document_roles(document_id,delegate_id,role,created_at) VALUES(?,?,?,?)').run(role.documentId, role.delegateId, role.role, timestamp);
    this.stmt('INSERT OR IGNORE INTO committee_document_branch_roles(run_id,branch_id,document_id,delegate_id,role,created_at) VALUES(?,?,?,?,?,?)').run(runId, docBranch, role.documentId, role.delegateId, role.role, timestamp);
  } else {
    this.stmt('DELETE FROM committee_document_roles WHERE document_id=? AND delegate_id=? AND role=?').run(role.documentId, role.delegateId, role.role);
    this.stmt('DELETE FROM committee_document_branch_roles WHERE run_id=? AND branch_id=? AND document_id=? AND delegate_id=? AND role=?').run(runId, docBranch, role.documentId, role.delegateId, role.role);
  }
}
for (const change of effects.documentStatusChanges ?? []) {
  // v2 Task 3: the status transition reads the ACTIVE BRANCH HEAD — the
  // legacy mirror is a compatibility cache and never governs legality.
  const row = this.stmt('SELECT status FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, docBranch, change.documentId) as { status: CommitteeDocumentStatus } | undefined;
  if (!row) throw new Error(`Document ${change.documentId} has no branch head on the active branch.`);
  if (!canTransitionStatus(row.status, change.status)) throw new Error(`Document ${change.documentId} cannot transition from ${row.status} to ${change.status}.`);
  if (change.documentType !== undefined) {
    this.stmt('UPDATE committee_documents SET document_type=?,updated_at=? WHERE id=?').run(change.documentType, timestamp, change.documentId);
  }
  if (change.assignedSymbol !== undefined) {
    this.stmt('UPDATE committee_documents SET assigned_symbol=?,updated_at=? WHERE id=?').run(change.assignedSymbol, timestamp, change.documentId);
  }
  // v2 Task 3: the mirror UPDATE below is a COMPATIBILITY-ONLY cache — it is
  // written AFTER authoritative branch-head validation and is never queried
  // to decide whether the branch mutation is legal.
  this.stmt('UPDATE committee_documents SET status=?,edit_mode=?,submitted_revision=COALESCE(?,submitted_revision),submitted_content_hash=COALESCE(?,submitted_content_hash),submitted_step_id=COALESCE(?,submitted_step_id),reviewed_step_id=COALESCE(?,reviewed_step_id),approved_step_id=COALESCE(?,approved_step_id),rejection_code=?,rejection_summary=?,updated_at=? WHERE id=?')
    .run(change.status, change.editMode, change.submittedRevision, change.submittedContentHash, change.status === 'submitted' ? stepId : null, change.status === 'rejected' ? stepId : null, change.status === 'approved' ? stepId : null, change.rejectionCode, change.rejectionSummary, timestamp, change.documentId);
  this.stmt('UPDATE committee_document_branch_heads SET status=?,edit_mode=?,assigned_symbol=COALESCE(?,assigned_symbol),submitted_revision=COALESCE(?,submitted_revision),submitted_content_hash=COALESCE(?,submitted_content_hash),submitted_step_id=COALESCE(?,submitted_step_id),reviewed_step_id=COALESCE(?,reviewed_step_id),approved_step_id=COALESCE(?,approved_step_id),rejection_code=?,rejection_summary=?,updated_at=? WHERE run_id=? AND branch_id=? AND document_id=?')
    .run(change.status, change.editMode, change.assignedSymbol, change.submittedRevision, change.submittedContentHash, change.status === 'submitted' ? stepId : null, change.status === 'rejected' ? stepId : null, change.status === 'approved' ? stepId : null, change.rejectionCode, change.rejectionSummary, timestamp, runId, docBranch, change.documentId);
}
  }

  lastStepType(runId: string): string | undefined { return (this.db.prepare('SELECT type FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { type: string } | undefined)?.type; }

  /** §timeline-061: reads resolve through the ACTIVE branch — the latest
   * command state at the current step (Journey-command mutations), otherwise
   * the immutable snapshot at that branch step. */
  stateAtStep(runId: string, stepSeq: number): Record<string, unknown> {
    const run = this.db.prepare('SELECT active_branch_id AS branchId,step_seq AS stepSeq FROM runs WHERE id=?').get(runId) as { branchId: string | null; stepSeq: number } | undefined;
    if (!run?.branchId) throw new Error('Run not found');
    if (stepSeq === run.stepSeq) {
      const command = this.stmt('SELECT state_json AS stateJson FROM timeline_command_states WHERE run_id=? AND branch_id=? AND branch_step_seq=? ORDER BY rowid DESC LIMIT 1').get(runId, run.branchId, stepSeq) as { stateJson: string } | undefined;
      if (command) return JSON.parse(command.stateJson) as Record<string, unknown>;
    }
    const snapshot = this.stmt('SELECT state_json FROM timeline_snapshots WHERE run_id=? AND branch_id=? AND branch_step_seq=?').get(runId, run.branchId, stepSeq) as { state_json: string } | undefined;
    if (!snapshot) throw new Error('State snapshot not found');
    return JSON.parse(snapshot.state_json) as Record<string, unknown>;
  }
  listSteps(runId: string): unknown[] {
    // Branch-aware active projection: only steps on visible lineage (root→active with fork cutoffs) are visible.
    // Audit/history reads (exports, journey) use raw queries directly; this is the active proceedings path.
    try {
      const lineage = visibleLineageOf(this.db as unknown as import('./repositories.js').Sqlite, runId);
      if (lineage.length > 0) {
        const pred = visibleLineagePredicate('s', lineage);
        return this.db.prepare(`SELECT s.id,s.step_seq AS stepSeq,s.type,s.status,s.summary,s.created_at AS createdAt,s.completed_at AS completedAt FROM resolution_steps s WHERE s.run_id=? AND (${pred.sql}) ORDER BY s.step_seq`).all(runId, ...pred.params) as unknown[];
      }
    } catch { /* fallback to global if lineage unavailable */ }
    return this.db.prepare('SELECT id,step_seq AS stepSeq,type,status,summary,created_at AS createdAt,completed_at AS completedAt FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as unknown[];
  }

  stepRow(runId: string, stepId: string): Record<string, unknown> | undefined { return this.db.prepare('SELECT * FROM resolution_steps WHERE run_id=? AND id=?').get(runId, stepId) as Record<string, unknown> | undefined; }

  stepSeqById(runId: string, stepId: string): number | undefined { return (this.db.prepare('SELECT step_seq FROM resolution_steps WHERE id=? AND run_id=?').get(stepId, runId) as { step_seq: number } | undefined)?.step_seq; }

  /** §remediation S2: the committed step's contiguous stream-event range —
   * the step-boundary moment sorts at the step's first event, not the
   * step_committed event's own late seq. */
  stepStreamRange(runId: string, stepId: string): { first: number; last: number } | undefined {
    const row = this.db.prepare('SELECT first_stream_seq AS first,last_stream_seq AS last FROM resolution_steps WHERE id=? AND run_id=?').get(stepId, runId) as { first: number; last: number } | undefined;
    if (row === undefined || row.first === 0 && row.last === 0) return undefined;
    return row;
  }

  previousStateHash(runId: string, stepSeq: number): string | undefined { return (this.db.prepare('SELECT state_after_hash FROM resolution_steps WHERE run_id=? AND step_seq=?').get(runId, stepSeq) as { state_after_hash: string } | undefined)?.state_after_hash; }

  stepSeqByStepId(runId: string): Array<{ id: string; step_seq: number }> {
    return this.db.prepare('SELECT id,step_seq FROM resolution_steps WHERE run_id=?').all(runId) as Array<{ id: string; step_seq: number }>;
  }

  /** The latest COMMITTED step id — the anchor for notes and windows opened
   * during an attempt (their own step id materializes only at commit). */
  latestCommittedStepId(runId: string): string | null {
    return (this.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { id: string } | undefined)?.id ?? null;
  }

  openedStepSeq(stepId: string): number | undefined {
    return (this.db.prepare('SELECT step_seq FROM resolution_steps WHERE id=?').get(stepId) as { step_seq: number } | undefined)?.step_seq;
  }
}
