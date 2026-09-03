import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

async function completeBounded(app:HarnessApplication,runId:string){
  app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
  for(let index=0;index<80;index+=1){const run=app.getRun(runId);if(run.status==='completed'||run.status==='paused')return run;await app.advanceOneStep(runId);}
  throw new Error(`The mock run did not stop within 80 steps. Current phase: ${app.getRun(runId).phase}.`);
}

describe('deterministic mock run',()=>{
  it('completes the smoke caucus and creates an auditable export',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-harness-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));
    const run=await app.createRun({scenarioId:'smoke-paros',mode:'mock',mockProfile:'happy_path',seed:'repeatable'});const completed=await completeBounded(app,run.id);
    const output=app.createExports(run.id);const manifest=JSON.parse(readFileSync(join(output.directory,'manifest.json'),'utf8')) as {scenario_snapshot_hash:string;database_schema_version:number;files:Array<{path:string;sha256:string;bytes:number}>};
    const summary=readFileSync(join(output.directory,'run-summary.md'),'utf8');
    expect(completed.status).toBe('completed');expect(store.events(run.id,'public').some((item)=>item.type==='speech.delivered')).toBe(true);expect(output.files).toContain('trace.jsonl');expect(manifest.scenario_snapshot_hash).toMatch(/^[a-f0-9]{64}$/);expect(manifest.database_schema_version).toBe(store.schemaVersion());expect(manifest.files.map((item)=>item.path)).toContain('trace.jsonl');expect(summary).toContain(`- Seed: ${run.seed}`);expect(summary).toContain(`- Model: ${run.config.provider.model}`);expect(store.integrity(run.id).ok).toBe(true);expect((store.db.prepare('SELECT COUNT(*) AS n FROM research_revisions WHERE run_id=? AND revision>0 AND committed_step_seq IS NULL').get(run.id) as {n:number}).n).toBe(0);expect((store.db.prepare('SELECT COUNT(*) AS n FROM notebook_revisions WHERE run_id=? AND revision>0 AND committed_step_seq IS NULL').get(run.id) as {n:number}).n).toBe(0);expect((store.db.prepare('SELECT COUNT(*) AS n FROM motions WHERE run_id=? AND created_step_seq NOT IN (SELECT step_seq FROM resolution_steps WHERE run_id=?)').get(run.id,run.id) as {n:number}).n).toBe(0);expect((store.db.prepare('SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND status=\'committed\' AND step_seq IS NULL').get(run.id) as {n:number}).n).toBe(0);expect((store.db.prepare('SELECT COUNT(DISTINCT step_seq) AS n FROM invocations WHERE run_id=? AND status=\'committed\'').get(run.id) as {n:number}).n).toBeGreaterThan(0);store.close();
  });
  it('uses fallback and closes early when no mock delegate requests the floor',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-harness-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros',mockProfile:'no_action'});const completed=await completeBounded(app,run.id);expect(completed.status).toBe('completed');expect(store.events(run.id,'public').some((item)=>item.type==='chair.no_speakers')).toBe(true);store.close();
  });
  it('records invalid procedural actions from the fault-injection mock',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-fault-profile-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros',mockProfile:'fault_injection'});const completed=await completeBounded(app,run.id);const events=store.events(run.id,'public');
    const tools=store.db.prepare('SELECT arguments_json,result_json FROM tool_calls WHERE run_id=?').all(run.id) as Array<{arguments_json:string;result_json:string}>;const toolResults=tools.map((row)=>row.result_json);expect(completed.status).toBe('completed');expect(events.some((item)=>item.type==='chair.motion_rejected')).toBe(true);expect(events.some((item)=>item.type==='vote.cast'&&item.content.includes('abstain'))).toBe(true);expect((store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND status='format_failure'").get(run.id) as {n:number}).n).toBeGreaterThan(0);expect(tools.some((tool)=>tool.arguments_json.includes('X'.repeat(8001))||tool.arguments_json.includes('X'.repeat(16001)))).toBe(true);expect(toolResults.some((result)=>result.includes('invalid_arguments'))).toBe(true);expect(toolResults.some((result)=>result.includes('duplicate_mutation'))).toBe(true);store.close();
  });
  it('uses the stored scenario fallback when no motion is valid',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-scenario-fallback-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const scenario=store.scenario(run.id);scenario.procedure.fallbackCaucus={topic:'Configured fallback topic',totalDurationSeconds:180,speakerTimeSeconds:45};store.db.prepare('UPDATE scenario_snapshots SET content_json=? WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').run(JSON.stringify(scenario),run.id);store.db.prepare("UPDATE runs SET phase='motion_validation' WHERE id=?").run(run.id);
    await app.advanceOneStep(run.id);
    // §Phase-1: the fallback opens a session (origin scenario_fallback) whose
    // clock carries the configured parameters.
    const state = store.state(run.id);
    expect(state.activeSession).toMatchObject({kind:'moderated_caucus',stage:'opening',topic:'Configured fallback topic',totalSeconds:180,remainingSeconds:180,speakerSeconds:45,origin:{type:'scenario_fallback'}});
    expect(app.getRun(run.id).phase).toBe('session_execution');
    expect(store.sessionHistory(run.id)).toHaveLength(1);
    store.close();
  });
  it('schedules enabled formal points and requires an answer to a directed point',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-points-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros',mockProfile:'fault_injection'});const scenario=store.scenario(run.id);scenario.procedure.allowPointsOfInformation=true;store.db.prepare('UPDATE scenario_snapshots SET content_json=? WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').run(JSON.stringify(scenario),run.id);store.db.prepare("UPDATE runs SET phase='formal_point_window' WHERE id=?").run(run.id);
    // §Phase-1: the points window is a session stage, not a run phase.
    const sessionState = store.state(run.id);
    sessionState.activeSession = { id: `${run.id}_ses_000001`, kind: 'moderated_caucus', stage: 'formal_point_window', status: 'active', topic: 'T', totalSeconds: 300, remainingSeconds: 300, origin: { type: 'scenario_fallback' }, suspendedPhase: 'motion_validation', returnPhase: 'motion_window', openedStepSeq: 1, speakerSeconds: 60, priorSpeakerId: null, currentSpeakerId: null };
    sessionState.sessionCount = 1;
    store.db.prepare('INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`${run.id}_ses_000001`,run.id,store.timelines.activeBranch(run.id)!.id,'moderated_caucus','active','formal_point_window','T',300,300,'scenario_fallback',null,'motion_validation','motion_window',JSON.stringify(sessionState.activeSession),null,new Date().toISOString());
    store.db.prepare("UPDATE runs SET phase='session_execution',state_json=? WHERE id=?").run(JSON.stringify(sessionState),run.id);
    await app.advanceOneStep(run.id);expect((store.state(run.id).activeSession as { stage?: string } | null)?.stage).toBe('point_response');expect(store.events(run.id,'public').some((item)=>item.type==='point.raised')).toBe(true);
    await app.advanceOneStep(run.id);expect((store.state(run.id).activeSession as { stage?: string } | null)?.stage).toBe('floor_window');expect(store.events(run.id,'public').some((item)=>item.type==='point.answered')).toBe(true);store.close();
  });
  it('completes the required five-delegate roster with private banks and notes',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-harness-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'paros-2024',mockProfile:'happy_path',seed:'five'});const completed=await completeBounded(app,run.id);
    expect(completed.status).toBe('completed');expect(store.delegates(run.id)).toHaveLength(5);for(const delegate of store.delegates(run.id)){expect(store.readMemory('research',run.id,delegate.id).content).toContain(delegate.country);expect(store.readMemory('notebook',run.id,delegate.id).content).toContain(`${delegate.country} synthetic listener note`);}expect(store.events(run.id,'public').filter((item)=>item.type==='speech.delivered').length).toBeGreaterThan(0);store.close();
  });
  it('returns a stored result for an idempotent command',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-harness-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const first=await app.executeCommand(run.id,'same-command','advance_one_step');const second=await app.executeCommand(run.id,'same-command','advance_one_step');expect(second).toEqual(first);expect(app.getRun(run.id).stepSeq).toBe(1);store.close();
  });
  it('creates independent delegate records for two runs in one database',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-multiple-runs-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const first=await app.createRun({scenarioId:'smoke-paros'});const second=await app.createRun({scenarioId:'smoke-paros'});
    expect(new Set([...store.delegates(first.id),...store.delegates(second.id)].map((delegate)=>delegate.id)).size).toBe(6);store.close();
  });
  it('keeps deterministic draw records separate for matching runs',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-multiple-draws-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const first=await app.createRun({scenarioId:'smoke-paros',seed:'same-seed'});const second=await app.createRun({scenarioId:'smoke-paros',seed:'same-seed'});
    await completeBounded(app,first.id);await completeBounded(app,second.id);
    // §remediation Part V: equal-duration moderated motions resolve by
    // submission order — no motion-order draw fires for smoke-paros.
    const motionOrder=store.db.prepare("SELECT id FROM random_draws WHERE purpose LIKE 'motion_order_tie_break%'").all();
    expect(motionOrder).toHaveLength(0);
    const rows=store.db.prepare("SELECT id,run_id,purpose FROM random_draws WHERE purpose='speaker_selection' ORDER BY run_id,id").all() as Array<{id:string;run_id:string}>;
    // Speaker-selection draws are deterministic, run-scoped, and unique.
    expect(rows.length).toBeGreaterThan(0);expect(new Set(rows.map((row)=>row.id)).size).toBe(rows.length);expect(new Set(rows.map((row)=>row.run_id))).toEqual(new Set([first.id,second.id]));
    const firstRows=rows.filter((row)=>row.run_id===first.id).map((row)=>row.id);const secondRows=rows.filter((row)=>row.run_id===second.id).map((row)=>row.id);
    expect(firstRows).toHaveLength(secondRows.length);store.close();
  });
  it('stops run-to-pause after preparation completes',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-pause-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros',mockProfile:'happy_path'});
    // v2 boundary runs park at preparation_review first; automation approves
    // the review with the same durable intervention the operator UI queues.
    for (let guard = 0; guard < 40; guard += 1) {
      if (app.getRun(run.id).status === 'completed') break;
      app.applyControl(run.id, 'start_auto', 'boundary');
      await app.coordinator.waitForIdle(run.id);
      const view = app.getRun(run.id);
      if (view.status !== 'paused' || view.phase !== 'preparation_review') break;
      const overview = app.store.preparation.overview(run.id);
      const settled = new Set(['ready', 'incomplete_budget_exhausted', 'accepted_incomplete', 'validation_flagged', 'blocked_provider', 'paused', 'coverage_met', 'prepared']);
      const notReady = overview.delegates.filter((d) => d.status !== 'ready' && d.status !== 'accepted_incomplete');
      if (notReady.some((d) => !settled.has(d.status))) break;
      for (const d of notReady) app.store.preparation.setDelegateStatus(run.id, d.delegateId, 'accepted_incomplete', null);
      app.store.preparation.queueIntervention({ runId: run.id, delegateId: null, kind: 'continue', commandId: `mock-approve-${guard}` });
    }
    expect(app.getRun(run.id)).toMatchObject({status:'paused',phase:'conference_reset'});expect(store.state(run.id).prepared).toEqual(store.delegates(run.id).map((delegate)=>delegate.id));store.close();
  });
  it('reports a corrupted immutable memory revision',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-integrity-memory-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});await app.advanceOneStep(run.id);
    store.db.prepare("UPDATE research_revisions SET hash='corrupt' WHERE run_id=? AND revision=1").run(run.id);expect(store.integrity(run.id)).toMatchObject({ok:false,checks:{memoryRevisionHashes:false}});store.close();
  });
  it('reports a modified export artifact',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-integrity-export-'));const store=new HarnessDatabase(join(root,'run.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const output=app.createExports(run.id);
    writeFileSync(join(output.directory,'trace.jsonl'),'modified\n');expect(app.integrity(run.id)).toMatchObject({ok:false,checks:{exportHashes:false}});store.close();
  });
});
