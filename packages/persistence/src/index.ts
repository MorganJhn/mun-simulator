import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { DelegateView, ProceduralPhase, RunConfig, RunStatus, RunView, TraceEvent, Visibility } from '../../contracts/src/index.js';
import type { Scenario } from '../../scenario/src/index.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';
import type { NewRuntimeEvent } from '../../domain/src/runtime-event.js';
import { SqliteRuntimeEventStore } from './repositories.js';

export type Sqlite = InstanceType<typeof Database>;
export type { CommitEffects } from '../../domain/src/resolution-outcome.js';
const now = (): string => new Date().toISOString();
const stable = (value: unknown): string => JSON.stringify(value, Object.keys(value as object).sort());

export function migrate(path: string): HarnessDatabase { return new HarnessDatabase(path); }
export class HarnessDatabase {
  readonly db: Sqlite;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL'); this.db.pragma('foreign_keys = ON'); this.db.pragma('synchronous = NORMAL'); this.db.pragma('busy_timeout = 5000');
    this.applyMigrations();
  }
  private readonly migrationFiles: Record<number, string> = {
    1: '001_initial.sql',
    2: '002_create_run_requests.sql',
    3: '003_add_message_payload.sql',
    4: '004_link_invocations_to_steps.sql',
    5: '005_add_runtime_stream.sql',
    6: '006_add_attempt_activity_links.sql',
    7: '007_add_run_control_and_worker_fencing.sql',
    8: '008_add_stream_projection.sql',
    9: '009_add_command_failure.sql',
    10: '010_add_boundary_execution_mode.sql',
  };
  private applyMigrations(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const version of Object.keys(this.migrationFiles).map(Number).sort((a, b) => a - b)) {
      const applied = this.db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(version) as { 1: number } | undefined;
      if (!applied) this.db.transaction(() => {
        this.db.exec(readFileSync(new URL(`../../../migrations/${this.migrationFiles[version]}`, import.meta.url), 'utf8'));
        this.db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(version, now());
      })();
    }
  }
  close(): void { this.db.close(); }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }
  createRun(input: { id: string; snapshotId: string; scenario: unknown; mode: 'mock' | 'provider'; seed: string; config: RunConfig; countries: string[]; state: unknown }): RunView {
    const timestamp = now();
    return this.transaction(() => {
      const hash = createHash('sha256').update(stable(input.scenario)).digest('hex');
      this.db.prepare('INSERT INTO scenario_snapshots VALUES (?, ?, ?, ?, ?)').run(input.snapshotId, input.config.scenarioId, JSON.stringify(input.scenario), hash, timestamp);
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?)').run(input.id, input.snapshotId, input.mode, input.seed, 'paused', 'preparation', JSON.stringify(input.config), JSON.stringify(input.state), timestamp, timestamp);
      this.db.prepare('INSERT OR IGNORE INTO run_stream_sequences(run_id,next_stream_seq) VALUES(?,0)').run(input.id);
      this.db.prepare('INSERT OR IGNORE INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(input.id, 'paused', 'manual', null, 0, 0, 0, null, 0, null, null, null, timestamp);
      const addDelegate = this.db.prepare('INSERT INTO run_delegates VALUES (?, ?, ?, ?, 0)');
      const addMemory = this.db.prepare('INSERT INTO research_revisions(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,NULL,NULL)');
      for (const [index, country] of input.countries.entries()) { const baseId = `del_${index + 1}`; const id=(this.db.prepare('SELECT 1 FROM run_delegates WHERE id=?').get(baseId)===undefined)?baseId:`${input.id}_${baseId}`; addDelegate.run(id, input.id, country, index + 1); addMemory.run(input.id, id, 0, '', 0, createHash('sha256').update('').digest('hex')); }
      return this.getRun(input.id)!;
    });
  }
  importScenarioSources(snapshotId: string, scenario: Scenario): void { this.transaction(()=>{const sourceInsert=this.db.prepare('INSERT OR IGNORE INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)');const chunkInsert=this.db.prepare('INSERT OR IGNORE INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)');const fts=this.db.prepare('INSERT INTO source_chunks_fts(chunk_id,text) VALUES(?,?)');for(const source of scenario.sources){sourceInsert.run(`src_${snapshotId}_${source.id}`,snapshotId,source.title,source.text,source.hash);let offset=0;for(const chunk of source.chunks){const id=`chunk_${snapshotId}_${source.id}_${chunk.index}`;chunkInsert.run(id,`src_${snapshotId}_${source.id}`,chunk.index,chunk.text,offset,offset+[...chunk.text].length);fts.run(id,chunk.text);offset+=Math.max(1,[...chunk.text].length-400);}}}); }
  getRun(id: string): RunView | undefined { const r = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Record<string, unknown> | undefined; if (!r) return undefined; return { id: r.id as string, status: r.status as RunStatus, phase: r.phase as ProceduralPhase, stepSeq: r.step_seq as number, seed: r.seed as string, mode: r.mode as 'mock' | 'provider', config: JSON.parse(r.config_json as string) as RunConfig, createdAt: r.created_at as string, updatedAt: r.updated_at as string }; }
  listRuns(): RunView[] { return (this.db.prepare('SELECT id FROM runs ORDER BY created_at DESC').all() as { id: string }[]).map(({ id }) => this.getRun(id)!); }
  state(runId: string): Record<string, unknown> { const row = this.db.prepare('SELECT state_json FROM runs WHERE id=?').get(runId) as { state_json: string } | undefined; if (!row) throw new Error('Run not found'); return JSON.parse(row.state_json) as Record<string, unknown>; }
  scenario(runId:string):Scenario { const row=this.db.prepare('SELECT scenario_snapshots.content_json FROM runs JOIN scenario_snapshots ON scenario_snapshots.id=runs.scenario_snapshot_id WHERE runs.id=?').get(runId) as {content_json:string}|undefined;if(!row)throw new Error('Run scenario not found');return JSON.parse(row.content_json) as Scenario; }
  delegates(runId: string): DelegateView[] { return (this.db.prepare('SELECT id,country,roster_position,speaking_count FROM run_delegates WHERE run_id=? ORDER BY roster_position').all(runId) as Record<string, unknown>[]).map((row) => ({ id: row.id as string, country: row.country as string, rosterPosition: row.roster_position as number, speakingCount: row.speaking_count as number })); }
  commitStep(runId: string, type: string, summary: string, next: { status?: RunStatus; phase: ProceduralPhase; state: unknown; events: Array<Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>>; effects?: CommitEffects; attempt?: { id: string } }): { stepId: string; stepSeq: number } {
    return this.transaction(() => { const run = this.getRun(runId); if (!run) throw new Error('Run not found'); const stepSeq = run.stepSeq + 1; const stepId = `${runId}_step_${String(stepSeq).padStart(6, '0')}`; const timestamp = now(); const effects=next.effects??{}; this.db.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run(stepId,runId,stepSeq,type,'committed',summary,timestamp,timestamp); let eventSeq = (this.db.prepare('SELECT COALESCE(MAX(event_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n; let publicSeq = (this.db.prepare('SELECT COALESCE(MAX(public_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n; const insert = this.db.prepare('INSERT INTO trace_events VALUES(?,?,?,?,?,?,?,?,?,?,?)'); for (const event of next.events) { eventSeq += 1; const publicValue = event.visibility === 'public' ? ++publicSeq : null; insert.run(`${runId}_evt_${String(eventSeq).padStart(6,'0')}`,runId,stepId,eventSeq,publicValue,event.visibility,event.type,event.actorId,event.content,JSON.stringify(event.payload),timestamp); }
      for(const memory of effects.memoryWrites??[]){const table=memory.kind==='research'?'research_revisions':'notebook_revisions';const row=this.db.prepare(`SELECT COALESCE(MAX(revision),-1) revision FROM ${table} WHERE run_id=? AND delegate_id=?`).get(runId,memory.delegateId) as {revision:number};const revision=row.revision+1;this.db.prepare(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId,memory.delegateId,revision,memory.content,memory.codePoints,createHash('sha256').update(memory.content).digest('hex'),revision-1,stepSeq);}
      for(const motion of effects.motions??[])this.db.prepare('INSERT INTO motions VALUES(?,?,?,?,?,?,?,?,?)').run(motion.id,runId,motion.delegateId,motion.topic,motion.totalSeconds,motion.speakerSeconds,motion.valid?1:0,motion.ruling,stepSeq);
      for(const ballot of effects.ballots??[]){this.db.prepare('INSERT INTO ballots VALUES(?,?,?,?,?,?,?)').run(ballot.id,runId,ballot.motionId,ballot.requiredYes,ballot.yesCount,ballot.passed?1:0,stepSeq);for(const vote of ballot.votes)this.db.prepare('INSERT INTO votes VALUES(?,?,?,?,?)').run(vote.id,ballot.id,vote.delegateId,vote.choice,vote.valid?1:0);}
      for(const draw of effects.randomDraws??[])this.db.prepare('INSERT OR REPLACE INTO random_draws(id,run_id,step_seq,purpose,algorithm,seed,candidates_json,result_json) VALUES(?,?,?,?,?,?,?,?)').run(draw.id,runId,stepSeq,draw.purpose,draw.algorithm,draw.seed,JSON.stringify(draw.candidates),JSON.stringify(draw.result));
      for(const delegateId of effects.speakingCountIncrements??[])this.db.prepare('UPDATE run_delegates SET speaking_count=speaking_count+1 WHERE id=?').run(delegateId);
      for(const cursor of effects.cursorAdvances??[])this.db.prepare("UPDATE agent_sessions SET event_cursor=MAX(event_cursor,?) WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active'").run(cursor.publicSeq,runId,cursor.delegateId);
      if(effects.archivePreparationSessions)this.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND phase='preparation' AND status='active'").run(runId);
      for(const delegateId of effects.startConferenceSessions??[])this.db.prepare('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,0,?)').run(`ses_${delegateId}_conference_1`,runId,delegateId,'conference',1,'active','v1','[]');
      for(const compaction of effects.compactSessions??[]){const active=this.db.prepare("SELECT id,event_cursor,generation FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,compaction.delegateId) as {id:string;event_cursor:number;generation:number}|undefined;if(!active)throw new Error('Conference session is unavailable for compaction.');this.db.prepare("UPDATE agent_sessions SET status='archived' WHERE id=?").run(active.id);const generation=active.generation+1;this.db.prepare('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?, ?,?)').run(`ses_${compaction.delegateId}_conference_${generation}`,runId,compaction.delegateId,'conference',generation,'active','v1',active.event_cursor,JSON.stringify([{role:'system',content:compaction.brief}]));}
      const attemptRow=next.attempt?this.db.prepare('SELECT resolution_type,worker_epoch,intended_step_seq,phase_before,worker_owner FROM step_attempts WHERE id=?').get(next.attempt.id) as {resolution_type:string;worker_epoch:number;intended_step_seq:number;phase_before:string;worker_owner:string}|undefined:undefined;
      // §16.2: the commit still requires fencing validation. Coordinator
      // workers hold the run_control lease; a stale worker whose lease was
      // taken over must not be able to commit. Legacy engine attempts
      // (owner 'engine') are the deprecated direct path and stay unfenced.
      if (attemptRow && attemptRow.worker_owner !== 'engine') {
        const control = this.db.prepare('SELECT worker_owner,worker_epoch FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null; worker_epoch: number } | undefined;
        if (!control || control.worker_owner !== attemptRow.worker_owner || control.worker_epoch !== attemptRow.worker_epoch) {
          throw Object.assign(new Error(`Fencing: worker ${attemptRow.worker_owner} epoch ${attemptRow.worker_epoch} no longer holds the lease for run ${runId}.`), { code: 'fencing' });
        }
      }
      const stagedMessages=this.db.prepare(`SELECT session_id,role,normalized_content,normalized_payload_json FROM provider_messages WHERE run_id=? AND staged=1 AND session_id IS NOT NULL${attemptRow?' AND step_attempt_id=?':''} ORDER BY created_at,message_order,id`).all(...(attemptRow?[runId,next.attempt!.id]:[runId])) as Array<{session_id:string;role:string;normalized_content:string;normalized_payload_json:string|null}>;for(const message of stagedMessages){const session=this.db.prepare('SELECT history_json FROM agent_sessions WHERE id=?').get(message.session_id) as {history_json:string}|undefined;if(!session)continue;const history=JSON.parse(session.history_json) as unknown[];history.push(message.normalized_payload_json?JSON.parse(message.normalized_payload_json):{role:message.role,content:message.normalized_content});this.db.prepare('UPDATE agent_sessions SET history_json=? WHERE id=?').run(JSON.stringify(history),message.session_id);}
      const hash = createHash('sha256').update(JSON.stringify(next.state)).digest('hex'); this.db.prepare('INSERT INTO procedural_snapshots VALUES(?,?,?,?,?)').run(runId,stepSeq,JSON.stringify(next.state),hash,timestamp); if(attemptRow){this.db.prepare("UPDATE invocations SET stage='committed', step_seq=? WHERE run_id=? AND stage='staged' AND status='validated' AND step_attempt_id=?").run(stepSeq,runId,next.attempt!.id);this.db.prepare("UPDATE provider_messages SET staged=0,record_state='committed' WHERE run_id=? AND step_attempt_id=? AND staged=1").run(runId,next.attempt!.id);this.db.prepare("UPDATE context_telemetry SET staged=0,record_state='committed' WHERE run_id=? AND step_attempt_id=? AND staged=1").run(runId,next.attempt!.id);this.db.prepare("UPDATE tool_calls SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt!.id);this.db.prepare("UPDATE source_accesses SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt!.id);}else{this.db.prepare("UPDATE invocations SET stage='committed', step_seq=? WHERE run_id=? AND stage='staged' AND status='validated'").run(stepSeq,runId);this.db.prepare('UPDATE provider_messages SET staged=0 WHERE run_id=? AND staged=1').run(runId);this.db.prepare('UPDATE context_telemetry SET staged=0 WHERE run_id=? AND staged=1').run(runId);} this.db.prepare('UPDATE runs SET status=?,phase=?,step_seq=?,state_json=?,updated_at=? WHERE id=?').run(next.status ?? run.status,next.phase,stepSeq,JSON.stringify(next.state),timestamp,runId);
      // Authoritative runtime events, appended in the SAME transaction as the
      // committed step (revision directive §9.7, §4.8).
      const spine = new SqliteRuntimeEventStore(this.db);
      const firstEventSeq = (this.db.prepare('SELECT COALESCE(MAX(event_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n - next.events.length;
      const inputs: NewRuntimeEvent[] = [];
      next.events.forEach((item, index) => {
        if (item.visibility !== 'public' && item.visibility !== 'delegate_private') return;
        const domainEventId = `${runId}_evt_${String(firstEventSeq + index + 1).padStart(6, '0')}`;
        inputs.push({ runId, eventType: item.visibility === 'public' ? 'proceeding.public_event_committed' : 'proceeding.private_event_committed', authority: 'authoritative', visibility: item.visibility, channel: 'proceeding', committedStepId: stepId, ...(item.actorId ? { actorId: item.actorId } : {}), status: 'committed', summary: item.content, payload: { domainEventId, type: item.type, content: item.content, actorId: item.actorId, committedStepId: stepId } });
      });
      inputs.push({ runId, eventType: 'proceeding.phase_changed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', committedStepId: stepId, payload: { phaseBefore: run.phase, phaseAfter: next.phase, committedStepId: stepId, stepSeq } });
      if (attemptRow) inputs.push({ runId, eventType: 'step_attempt.committed', authority: 'authoritative', visibility: 'system', channel: 'technical', stepAttemptId: next.attempt!.id, committedStepId: stepId, status: 'committed', summary: `Step attempt ${attemptRow.intended_step_seq} committed.`, payload: { attemptId: next.attempt!.id, intendedStepSeq: attemptRow.intended_step_seq, phaseBefore: attemptRow.phase_before, resolutionType: attemptRow.resolution_type, workerEpoch: attemptRow.worker_epoch, committedStepId: stepId, stepSeq, phaseAfter: next.phase, stateAfterHash: hash, firstStreamSeq: 0, lastStreamSeq: 0 } });
      inputs.push({ runId, eventType: 'proceeding.step_committed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', committedStepId: stepId, status: 'committed', summary, payload: { committedStepId: stepId, stepSeq, type, phaseBefore: run.phase, phaseAfter: next.phase, stateAfterHash: hash, firstStreamSeq: 0, lastStreamSeq: 0 } });
      const appended = spine.appendMany(inputs);
      const firstSeq = appended[0]?.streamSeq ?? 0;
      const lastSeq = appended[appended.length - 1]?.streamSeq ?? 0;
      for (const patched of appended.slice(attemptRow ? -2 : -1)) {
        this.db.prepare('UPDATE runtime_events SET payload_json=? WHERE id=?').run(JSON.stringify({ ...patched.payload, firstStreamSeq: firstSeq, lastStreamSeq: lastSeq }), patched.id);
      }
      if (attemptRow) {
        this.db.prepare("UPDATE step_attempts SET status='committed',finished_at=?,last_stream_seq=? WHERE id=?").run(timestamp, lastSeq, next.attempt!.id);
        this.db.prepare("UPDATE activities SET committed_step_id=? WHERE step_attempt_id=? AND status IN ('completed','failed')").run(stepId, next.attempt!.id);
        if (attemptRow.worker_owner !== 'engine') {
          this.db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, next.attempt!.id);
        }
      }
      this.db.prepare('UPDATE resolution_steps SET first_stream_seq=?,last_stream_seq=?,phase_before=?,phase_after=?,state_after_hash=?,effects_json=? WHERE id=?').run(firstSeq, lastSeq, run.phase, next.phase, hash, JSON.stringify(effects), stepId);
      if (next.status !== undefined && next.status !== run.status) {
        spine.append({ runId, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', status: next.status, summary: `Run status changed from ${run.status} to ${next.status}.`, payload: { from: run.status, to: next.status } });
      }
      return { stepId, stepSeq }; });
  }
  events(runId: string, visibility?: Visibility): TraceEvent[] { const rows = (visibility ? this.db.prepare('SELECT * FROM trace_events WHERE run_id=? AND visibility=? ORDER BY event_seq').all(runId, visibility) : this.db.prepare('SELECT * FROM trace_events WHERE run_id=? ORDER BY event_seq').all(runId)) as Record<string, unknown>[]; return rows.map((r) => ({ id:r.id as string, stepId:r.step_id as string,eventSeq:r.event_seq as number,publicSeq:r.public_seq as number|null,visibility:r.visibility as Visibility,type:r.type as string,actorId:r.actor_id as string|null,content:r.content as string,payload:JSON.parse(r.payload_json as string) as Record<string,unknown>,createdAt:r.created_at as string })); }
  saveMemory(kind: 'research' | 'notebook', runId: string, delegateId: string, content: string, codePoints: number, stepSeq: number): number { const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions'; const row = this.db.prepare(`SELECT COALESCE(MAX(revision),-1) revision FROM ${table} WHERE run_id=? AND delegate_id=?`).get(runId,delegateId) as {revision:number}; const revision = row.revision + 1; this.db.prepare(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId,delegateId,revision,content,codePoints,createHash('sha256').update(content).digest('hex'),revision-1,stepSeq); return revision; }
  readMemory(kind: 'research' | 'notebook', runId: string, delegateId: string): { revision:number; content:string; codePoints:number } { const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions'; const row = this.db.prepare(`SELECT revision,content,code_points FROM ${table} WHERE run_id=? AND delegate_id=? ORDER BY revision DESC LIMIT 1`).get(runId,delegateId) as {revision:number;content:string;code_points:number}|undefined; if (!row) return { revision: 0, content: '', codePoints: 0 }; return { revision:row.revision,content:row.content,codePoints:row.code_points }; }
  addSession(runId: string, delegateId: string, phase: 'preparation' | 'conference', generation: number): void { this.db.prepare('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,0,?)').run(`ses_${delegateId}_${phase}_${generation}`,runId,delegateId,phase,generation,'active','v1','[]'); }
  activeSessionInfo(runId:string,delegateId:string,phase:'preparation'|'conference'):{id:string;cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined{const row=this.db.prepare("SELECT id,event_cursor,history_json FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase=? AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,delegateId,phase) as {id:string;event_cursor:number;history_json:string}|undefined;if(!row)return undefined;const raw=JSON.parse(row.history_json) as Array<Record<string,unknown>>;const history=raw.filter((item)=>['system','user','assistant','tool'].includes(String(item.role))&&typeof item.content==='string').map((item)=>({role:item.role as 'system'|'user'|'assistant'|'tool',content:item.content as string,...(item.toolCalls&&Array.isArray(item.toolCalls)?{toolCalls:item.toolCalls as Array<{id:string;name:string;arguments:Record<string,unknown>}>}:{}),...(typeof item.toolCallId==='string'?{toolCallId:item.toolCallId}:{})}));return{id:row.id,cursor:row.event_cursor,history};}
  activeSession(runId:string,delegateId:string,phase:'preparation'|'conference'):{cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined{const session=this.activeSessionInfo(runId,delegateId,phase);return session&&{cursor:session.cursor,history:session.history};}
  appendSessionHistory(runId:string,delegateId:string,phase:'preparation'|'conference',message:unknown):void{const row=this.db.prepare('SELECT id,history_json FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase=? AND status=\'active\' ORDER BY generation DESC LIMIT 1').get(runId,delegateId,phase) as {id:string;history_json:string}|undefined;if(!row)return;const history=JSON.parse(row.history_json) as unknown[];history.push(message);this.db.prepare('UPDATE agent_sessions SET history_json=? WHERE id=?').run(JSON.stringify(history),row.id);}
  advanceSessionCursor(runId:string,delegateId:string,publicSeq:number):void{this.db.prepare("UPDATE agent_sessions SET event_cursor=MAX(event_cursor,?) WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active'").run(publicSeq,runId,delegateId);}
  /** Valid motions ordered by the motion-validation rule (§15.2). */
  validMotions(runId: string): Array<{ id: string; topic: string; total_seconds: number; speaker_seconds: number }> {
    return this.db.prepare('SELECT id,topic,total_seconds,speaker_seconds FROM motions WHERE run_id=? AND valid=1 ORDER BY total_seconds DESC,speaker_seconds ASC,id ASC').all(runId) as Array<{ id: string; topic: string; total_seconds: number; speaker_seconds: number }>;
  }
  motionById(runId: string, id: string): { id: string; topic: string; total_seconds: number; speaker_seconds: number } | undefined {
    return this.db.prepare('SELECT id,topic,total_seconds,speaker_seconds FROM motions WHERE run_id=? AND id=?').get(runId, id) as { id: string; topic: string; total_seconds: number; speaker_seconds: number } | undefined;
  }
  /** Earliest compaction candidate (staged=0, active session, compact/hard_stop telemetry). */
  compactionCandidate(runId: string): string | undefined {
    const row = this.db.prepare("SELECT context_telemetry.delegate_id FROM context_telemetry JOIN agent_sessions ON agent_sessions.id=context_telemetry.session_id WHERE context_telemetry.run_id=? AND context_telemetry.staged=0 AND agent_sessions.status='active' AND context_telemetry.level IN ('compact','hard_stop') ORDER BY context_telemetry.created_at,context_telemetry.id LIMIT 1").get(runId) as { delegate_id: string } | undefined;
    return row?.delegate_id;
  }
  /** §16.2: advance the fencing token to the committing attempt's epoch. */
  syncWorkerEpoch(runId: string, owner: string, epoch: number): void {
    this.db.prepare('UPDATE run_control SET worker_epoch=?,updated_at=? WHERE run_id=? AND worker_owner=?').run(epoch, now(), runId, owner);
  }
  /** Next attempt epoch for a step: MAX(worker_epoch)+1 over prior attempts. */
  nextAttemptEpoch(runId: string, intendedStepSeq: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(worker_epoch),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number };
    return row.n + 1;
  }
  integrity(runId: string, exportRoot?:string): { ok: boolean; checks: Record<string, boolean> } { const fk = this.db.prepare('PRAGMA foreign_key_check').all().length === 0; const quick = (this.db.prepare('PRAGMA quick_check').get() as Record<string,string>).quick_check === 'ok'; const steps = this.db.prepare('SELECT step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as {step_seq:number}[]; const events=this.db.prepare('SELECT event_seq,public_seq,step_id FROM trace_events WHERE run_id=? ORDER BY event_seq').all(runId) as {event_seq:number;public_seq:number|null;step_id:string}[]; const continuousSteps = steps.every((row,index) => row.step_seq===index+1); const continuousEvents=events.every((row,index)=>row.event_seq===index+1); const publicEvents=events.filter((row)=>row.public_seq!==null); const continuousPublic=publicEvents.every((row,index)=>row.public_seq===index+1); const committed=this.db.prepare("SELECT COUNT(*) AS n FROM trace_events LEFT JOIN resolution_steps ON resolution_steps.id=trace_events.step_id WHERE trace_events.run_id=? AND (resolution_steps.status IS NULL OR resolution_steps.status!='committed')").get(runId) as {n:number}; const maxPublic=(publicEvents.at(-1)?.public_seq??0); const cursor=this.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND event_cursor>? ").get(runId,maxPublic) as {n:number}; const snapshots=this.db.prepare('SELECT state_json,hash FROM procedural_snapshots WHERE run_id=?').all(runId) as Array<{state_json:string;hash:string}>;const snapshotHashes=snapshots.every((snapshot)=>createHash('sha256').update(snapshot.state_json).digest('hex')===snapshot.hash);const sources=this.db.prepare('SELECT source_documents.text,source_documents.hash FROM source_documents JOIN runs ON runs.scenario_snapshot_id=source_documents.scenario_snapshot_id WHERE runs.id=?').all(runId) as Array<{text:string;hash:string}>;const sourceHashes=sources.every((source)=>createHash('sha256').update(source.text).digest('hex')===source.hash);const memory=this.db.prepare("SELECT content,hash FROM research_revisions WHERE run_id=? UNION ALL SELECT content,hash FROM notebook_revisions WHERE run_id=?").all(runId,runId) as Array<{content:string;hash:string}>;const memoryRevisionHashes=memory.every((row)=>createHash('sha256').update(row.content).digest('hex')===row.hash);const exports=this.db.prepare('SELECT path,content_hash FROM exports WHERE run_id=?').all(runId) as Array<{path:string;content_hash:string}>;const exportHashes=exportRoot===undefined?exports.every((row)=>/^[a-f0-9]{64}$/.test(row.content_hash)):this.verifyExportHashes(runId,exports,exportRoot);const checks={foreignKeys:fk,quickCheck:quick,continuousSteps,continuousEvents,continuousPublicEvents:continuousPublic,eventsHaveCommittedStep:committed.n===0,cursorsWithinTranscript:cursor.n===0,snapshotHashes,sourceHashes,memoryRevisionHashes,exportHashes}; return { ok: Object.values(checks).every(Boolean), checks }; }
  private verifyExportHashes(runId:string,exports:Array<{path:string;content_hash:string}>,exportRoot:string):boolean{if(!exports.length)return true;const root=resolve(exportRoot);const directory=resolve(root,runId);if(relative(root,directory).startsWith('..')||!existsSync(directory))return false;const actualDirectory=realpathSync(directory);if(relative(realpathSync(root),actualDirectory).startsWith('..'))return false;return exports.every((item)=>{const target=resolve(directory,item.path);if(relative(directory,target).startsWith('..')||!existsSync(target))return false;const actual=realpathSync(target);if(relative(actualDirectory,actual).startsWith('..'))return false;return createHash('sha256').update(readFileSync(actual)).digest('hex')===item.content_hash;});}
  acquireLease(runId: string, owner: string, ttlSeconds = 30): boolean { const expires=new Date(Date.now()+ttlSeconds*1000).toISOString(); return this.transaction(()=>{const current=this.db.prepare('SELECT owner,expires_at FROM command_leases WHERE run_id=?').get(runId) as {owner:string;expires_at:string}|undefined;if(current&&current.owner!==owner&&Date.parse(current.expires_at)>Date.now())return false;this.db.prepare('INSERT INTO command_leases(run_id,owner,expires_at) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at').run(runId,owner,expires);return true;}); }
  releaseLease(runId: string, owner: string): void { this.db.prepare('DELETE FROM command_leases WHERE run_id=? AND owner=?').run(runId,owner); }
  getCommand(commandId: string): unknown | undefined { const row=this.db.prepare("SELECT status,result_json FROM application_commands WHERE id=?").get(commandId) as {status:string;result_json:string|null}|undefined;return row?.status==='completed'&&row.result_json?JSON.parse(row.result_json):undefined; }
  /** §17: full idempotency record for replay/conflict decisions. */
  getCommandRecord(commandId: string): { runId: string; type: string; requestHash: string; status: 'accepted' | 'running' | 'completed' | 'failed'; resultJson: string | null; failureJson: string | null } | undefined {
    const row = this.db.prepare('SELECT run_id AS runId,type,request_hash AS requestHash,status,result_json AS resultJson,failure_json AS failureJson FROM application_commands WHERE id=?').get(commandId) as { runId: string; type: string; requestHash: string; status: string; resultJson: string | null; failureJson: string | null } | undefined;
    if (!row) return undefined;
    return { runId: row.runId, type: row.type, requestHash: row.requestHash, status: (row.status === 'running' ? 'running' : row.status === 'failed' ? 'failed' : row.status === 'completed' ? 'completed' : 'accepted'), resultJson: row.resultJson, failureJson: row.failureJson };
  }
  /** §17: record the structured failure of a command so repeats replay it. */
  failCommand(commandId: string, failure: unknown): void { this.db.prepare("UPDATE application_commands SET status='failed',failure_json=?,completed_at=? WHERE id=?").run(JSON.stringify(failure), now(), commandId); }
  getCreateRequest(commandId:string):{requestHash:string;result:unknown}|undefined{const row=this.db.prepare('SELECT request_hash,result_json FROM create_run_requests WHERE id=?').get(commandId) as {request_hash:string;result_json:string}|undefined;return row&&{requestHash:row.request_hash,result:JSON.parse(row.result_json)};}
  saveCreateRequest(commandId:string,requestHash:string,result:unknown):void{this.db.prepare('INSERT INTO create_run_requests(id,request_hash,result_json,created_at) VALUES(?,?,?,?)').run(commandId,requestHash,JSON.stringify(result),now());}
  providerProbe(providerId:string,model:string,configHash:string):Record<string,unknown>|undefined{const row=this.db.prepare('SELECT capability_json FROM provider_capability_probes WHERE provider_id=? AND model=? AND config_hash=?').get(providerId,model,configHash) as {capability_json:string}|undefined;if(!row)return undefined;try{const capability=JSON.parse(row.capability_json);return capability&&typeof capability==='object'&&!Array.isArray(capability)?capability as Record<string,unknown>:undefined;}catch{return undefined;}}
  startCommand(commandId: string, runId: string, type: string, request: unknown): void { this.db.prepare('INSERT INTO application_commands(id,run_id,type,request_hash,status,result_json,created_at,completed_at) VALUES(?,?,?,?,?,?,?,NULL)').run(commandId,runId,type,createHash('sha256').update(JSON.stringify(request)).digest('hex'),'running',null,now()); }
  completeCommand(commandId: string, result: unknown): void { this.db.prepare("UPDATE application_commands SET status='completed',result_json=?,completed_at=? WHERE id=?").run(JSON.stringify(result),now(),commandId); }
  /** §18/Phase 8: staged recovery PRESERVES records — mark them abandoned, never delete. */
  abandonStaged(runId: string): void { this.transaction(()=>{const staged=this.db.prepare("SELECT id FROM invocations WHERE run_id=? AND stage='staged' AND status!='committed'").all(runId) as {id:string}[];for(const item of staged)this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE invocation_id=?").run(item.id);this.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND stage='staged' AND status!='committed'").run(runId);this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND staged=1").run(runId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND staged=1").run(runId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);}); }
  /** §18: preserve the staged transport records of one abandoned attempt (mark, never delete). */
  abandonAttemptRecords(runId: string, attemptId: string): void { this.transaction(()=>{this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);}); }
}

export {
  DefaultClock,
  DeterministicIdGenerator,
  NodeLivePublisher,
  SqliteActivityRepository,
  SqliteRunControlRepository,
  SqliteRunRepository,
  SqliteRuntimeEventStore,
  SqliteStepAttemptRepository,
  SqliteStreamMomentRepository,
  SqliteTraceRepository,
  SqliteWorkerLeaseRepository,
} from './repositories.js';
export type { Sqlite as SqliteConnection } from './repositories.js';
