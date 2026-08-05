import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { HarnessDatabase } from '../../persistence/src/index.js';

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record=value as Record<string,unknown>;
  return `{${Object.keys(record).sort().map((key)=>`${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
};
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const SCHEMA_VERSION = 2;
/** §26: strip raw provider wire bodies — they may carry secrets and are not part of the audit record. */
const sanitizeMessage = (row: Record<string, unknown>): Record<string, unknown> => {
  const { raw_request_json, raw_response_json, ...clean } = row;
  return clean;
};
export function createExports(store: HarnessDatabase, runId: string, root: string): { directory: string; files: string[] } {
  const run=store.getRun(runId);if(!run)throw new Error('Run not found'); const directory=resolve(root,runId); if(!directory.startsWith(resolve(root)))throw new Error('Unsafe export path');mkdirSync(directory,{recursive:true});
  const events=store.events(runId);const publicEvents=events.filter((item)=>item.visibility==='public');const transcript=publicEvents.map((item)=>`## ${item.type}\n\n${item.content}\n`).join('\n');const noAction=events.filter((item)=>item.type.endsWith('.no_action')).length;const speeches=events.filter((item)=>item.type==='speech.delivered').length;const listenerBatches=events.filter((item)=>item.type==='listener_batch.completed').length;const failures=events.filter((item)=>item.type.includes('failed')||item.type.includes('rejected')).length;const summary=`# Run summary\n\n- Run: ${run.id}\n- Status: ${run.status}\n- Phase: ${run.phase}\n- Steps: ${run.stepSeq}\n- Mode: ${run.mode}\n- Seed: ${run.seed}\n- Provider endpoint: ${run.config.provider.endpoint}\n- Model: ${run.config.provider.model}\n- Reasoning effort: ${run.config.provider.reasoningEffort}\n- Provider timeout: ${run.config.provider.timeoutSeconds} seconds\n- Opportunity timeout: ${run.config.provider.opportunityTimeoutSeconds} seconds\n- Provider concurrency: ${run.config.provider.concurrency}\n- Public events: ${publicEvents.length}\n- Speeches: ${speeches}\n- No-action outcomes: ${noAction}\n- Listener batches: ${listenerBatches}\n- Procedural failures: ${failures}\n- Integrity: ${store.integrity(runId).ok?'passed':'failed'}\n`;
  const snapshot=store.scenarioSnapshot(runId);const databaseSchemaVersion=store.schemaVersion();
  const records:Array<{type:string;data:unknown}>=[{type:'run',data:run},{type:'scenario_snapshot',data:snapshot},{type:'delegates',data:store.delegates(runId)}];
  const tableRecords:[string,string,string][]=[['step','resolution_steps','step_seq'],['event','trace_events','event_seq'],['state_snapshot','procedural_snapshots','step_seq'],['session','agent_sessions','generation'],['invocation','invocations','created_at'],['provider_message','provider_messages','message_order'],['context_telemetry','context_telemetry','created_at'],['tool_call','tool_calls','created_at'],['research_revision','research_revisions','revision'],['notebook_revision','notebook_revisions','revision'],['source_access','source_accesses','created_at'],['motion','motions','created_step_seq'],['ballot','ballots','created_step_seq'],['random_draw','random_draws','step_seq'],['step_attempt','step_attempts','intended_step_seq'],['activity','activities','started_stream_seq'],['activity_trace_node','activity_trace_nodes','ordinal'],['runtime_event','runtime_events','stream_seq'],['stream_moment','stream_moments','last_stream_seq'],['run_control','run_control','run_id']];
  const attempts=store.tableRows(runId,'step_attempts','intended_step_seq') as Array<Record<string,unknown>>;const committedAttempts=new Set(attempts.filter((row)=>row.status==='committed').map((row)=>String(row.id)));
  const activities=store.tableRows(runId,'activities','started_stream_seq') as Array<Record<string,unknown>>;const activityAuthoritative=new Map<string,boolean>();for(const row of activities)activityAuthoritative.set(String(row.id),typeof row.step_attempt_id==='string'&&committedAttempts.has(String(row.step_attempt_id)));
  const authoritativeFor=(type:string,row:Record<string,unknown>):boolean=>{
    if(type==='step_attempt')return row.status==='committed';
    if(type==='activity')return activityAuthoritative.get(String(row.id))??false;
    if(type==='activity_trace_node')return activityAuthoritative.get(String(row.activity_id))??false;
    if(type==='runtime_event')return row.authority==='authoritative';
    if(type==='invocation')return row.status==='committed';
    if(typeof row.record_state==='string')return row.record_state==='committed';
    return true;
  };
  for(const [type,table,order] of tableRecords){const rows=store.tableRows(runId,table,order);for(const raw of rows){const row=type==='provider_message'?sanitizeMessage(raw as Record<string,unknown>):raw as Record<string,unknown>;records.push({type,data:{...row,authoritative:authoritativeFor(type,row)}});}}
  const voteRows=store.votesForRun(runId);for(const row of voteRows)records.push({type:'vote',data:row});
  const trace=records.map((record,index)=>canonical({schema_version:SCHEMA_VERSION,run_id:runId,record_type:record.type,ordinal:index+1,data:record.data})).join('\n')+'\n';const files=new Map<string,string>([['trace.jsonl',trace],['transcript.md',transcript],['run-summary.md',summary]]);
  for(const delegate of store.delegates(runId)){const research=store.readMemory('research',runId,delegate.id);const notes=store.readMemory('notebook',runId,delegate.id);const messages=(store.db.prepare('SELECT provider_messages.* FROM provider_messages JOIN invocations ON invocations.id=provider_messages.invocation_id WHERE provider_messages.run_id=? AND invocations.delegate_id=? ORDER BY provider_messages.created_at,message_order').all(runId,delegate.id) as Array<Record<string,unknown>>).map(sanitizeMessage);files.set(`delegates/${delegate.id}/research-bank.md`,`<!-- delegate: ${delegate.country}; revision: ${research.revision}; code-points: ${research.codePoints} -->\n${research.content}\n`);files.set(`delegates/${delegate.id}/conference-notebook.md`,`<!-- delegate: ${delegate.country}; revision: ${notes.revision}; code-points: ${notes.codePoints} -->\n${notes.content}\n`);files.set(`delegates/${delegate.id}/session-trace.jsonl`,messages.map((message,index)=>canonical({schema_version:SCHEMA_VERSION,run_id:runId,record_type:'provider_message',ordinal:index+1,data:message})).join('\n')+(messages.length?'\n':''));}
  const manifest={schema_version:SCHEMA_VERSION,run_id:runId,scenario_snapshot_hash:snapshot.hash,database_schema_version:databaseSchemaVersion,files:[...files.entries()].map(([path,content])=>({path,sha256:hash(content),bytes:Buffer.byteLength(content)}))};files.set('manifest.json',canonical(manifest)+'\n');for(const [relative,content] of files){const target=join(directory,relative);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,content,{encoding:'utf8'});store.db.prepare('INSERT OR REPLACE INTO exports VALUES(?,?,?,?,?)').run(`exp_${runId}_${hash(relative).slice(0,12)}`,runId,relative,hash(content),run.updatedAt);}return{directory,files:[...files.keys()]};
}
