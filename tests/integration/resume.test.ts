import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import type { ProviderAdapter } from '../../packages/providers/src/index.js';

describe('resume recovery',()=>{
  it('abandons staged transport records without advancing committed state',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-resume-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});await app.advanceOneStep(run.id);const delegate=store.delegates(run.id)[0]!;
    store.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,stage,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run('staged',run.id,delegate.id,'floor_intent','running','staged','{}',new Date().toISOString());store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,raw_request_json,raw_response_json,staged,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('pmsg',run.id,null,'staged',0,'assistant','partial','{}','{}',1,new Date().toISOString());const before=app.getRun(run.id).stepSeq;
    await app.executeCommand(run.id,'resume-once','resume');expect(app.getRun(run.id)).toMatchObject({stepSeq:before,status:'paused'});expect(store.db.prepare('SELECT COUNT(*) AS n FROM provider_messages WHERE id=?').get('pmsg')).toMatchObject({n:0});expect(store.db.prepare('SELECT status FROM invocations WHERE id=?').get('staged')).toMatchObject({status:'abandoned'});store.close();
  });
  it('discards staged records on a direct application resume like the CLI path',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-resume-cli-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});await app.advanceOneStep(run.id);const delegate=store.delegates(run.id)[0]!;
    store.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,stage,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run('staged-cli',run.id,delegate.id,'floor_intent','running','staged','{}',new Date().toISOString());store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,raw_request_json,raw_response_json,staged,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('pmsg-cli',run.id,null,'staged-cli',0,'assistant','partial','{}','{}',1,new Date().toISOString());
    await app.resumeRun(run.id);expect(store.db.prepare('SELECT COUNT(*) AS n FROM provider_messages WHERE id=?').get('pmsg-cli')).toMatchObject({n:0});expect(store.db.prepare('SELECT status FROM invocations WHERE id=?').get('staged-cli')).toMatchObject({status:'abandoned'});store.close();
  });
  it('reports event-sequence corruption',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-integrity-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});await app.advanceOneStep(run.id);store.db.prepare('UPDATE trace_events SET event_seq=9 WHERE run_id=?').run(run.id);expect(store.integrity(run.id)).toMatchObject({ok:false,checks:{continuousEvents:false}});store.close();
  });
  it('reports a changed procedural snapshot',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-integrity-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});await app.advanceOneStep(run.id);store.db.prepare('UPDATE procedural_snapshots SET state_json=? WHERE run_id=? AND step_seq=1').run('{"changed":true}',run.id);expect(store.integrity(run.id)).toMatchObject({ok:false,checks:{snapshotHashes:false}});store.close();
  });
  it('does not retain an uncommitted provider response in the session history',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-resume-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const provider:ProviderAdapter={id:'transport-script',async countTokens(){return{tokens:1};},async probe(){return{};},async complete(){throw new Error('Transport failed.');}};
    await expect(new SimulationEngine(store,provider).advance(run.id)).rejects.toThrow('Transport failed');store.abandonStaged(run.id);const delegate=store.delegates(run.id)[0]!;expect(store.activeSession(run.id,delegate.id,'preparation')?.history).toEqual([]);store.close();
  });
  it('compacts a conference session before the next provider opportunity',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-context-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegate=store.delegates(run.id)[0]!;store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);store.addSession(run.id,delegate.id,'conference',1);const session=store.activeSessionInfo(run.id,delegate.id,'conference')!;store.db.prepare("UPDATE runs SET phase='motion_window',status='paused' WHERE id=?").run(run.id);store.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,stage,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run('compaction-source',run.id,delegate.id,'motion_intent','committed','committed','{}',new Date().toISOString());store.db.prepare('INSERT INTO context_telemetry(id,run_id,delegate_id,session_id,invocation_id,estimated_tokens,level,estimated,staged,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('ctx-high',run.id,delegate.id,session.id,'compaction-source',240000,'compact',1,0,new Date().toISOString());const provider:ProviderAdapter={id:'no-call',async countTokens(){return{tokens:1};},async probe(){return{};},async complete(){throw new Error('The compaction step must not call the provider.');}};
    await expect(new SimulationEngine(store,provider).advance(run.id)).resolves.toMatchObject({phase:'motion_window'});expect(store.activeSessionInfo(run.id,delegate.id,'conference')).toMatchObject({id:`ses_${delegate.id}_conference_2`});expect(store.events(run.id).some((item)=>item.type==='session.compacted')).toBe(true);store.close();
  });
});
