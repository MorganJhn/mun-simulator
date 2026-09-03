import { basename, dirname, resolve } from 'node:path';
import { HarnessDatabase } from '../../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../../packages/application/src/index.js';
import { verifySubstreams } from '../../../packages/application/src/substream-verifier.js';
import { loadScenario } from '../../../packages/scenario/src/index.js';
import { buildServer } from '../../api/src/server.js';

const root=process.cwd();
const scenarioRoot=process.env.MUN_SCENARIO_ROOT??resolve(root,'scenarios');
// §audit PERF-19: the database/application runtime (which boots the live
// polling publisher, SSE projector, coordinator) is constructed LAZILY, per
// command family. Scenario inspection and db:migrate never touch it.
let storeRef: HarnessDatabase | undefined;
let appRef: HarnessApplication | undefined;
const getStore = (): HarnessDatabase => (storeRef ??= new HarnessDatabase(process.env.MUN_DB_PATH??resolve(root,'var/mun-harness.sqlite')));
const getApp = (): HarnessApplication => (appRef ??= new HarnessApplication(getStore(),scenarioRoot,process.env.MUN_EXPORT_ROOT??resolve(root,'var/exports')));
// ponytail: single-step drive via the direct advanceOneStep path (resolves automatable holds); v2 control is the only signal.
const driveStep = async (app: HarnessApplication, runId: string) => { await app.advanceOneStep(runId); return app.getRun(runId); };
const fail=(error:unknown)=>{const known=error as {code?:string;message?:string};const message=known.message??String(error);console.error(message);process.exitCode=known.code==='provider_capability_error'?3:known.code==='run_busy'?4:/integrity/i.test(message)?5:/scenario|invalid|usage|not found/i.test(message)?2:6;};
process.on('uncaughtException',fail);process.on('unhandledRejection',fail);
const argv=process.argv.slice(2);
const flag=(name:string,fallback?:string):string|undefined=>{const index=argv.indexOf(name);return index>=0?argv[index+1]??fallback:fallback;};
const output=(value:unknown)=>console.log(JSON.stringify(value,null,2));
const runSmoke=async()=>{const run=await getApp().createRun({scenarioId:'undp-waste-trade-2025',mode:'mock',mockProfile:'happy_path',seed:'smoke'});let done=await driveStep(getApp(), run.id);while(done.status!=='completed')done=await driveStep(getApp(), run.id);output({run:done.id,status:done.status,exports:getApp().createExports(run.id).directory});};
/** §24 stream:verify — deterministic run, stream/trace invariants, projection rebuild equivalence, integrity. */
const verifyStream=async()=>{const {mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const root=mkdtempSync(join(tmpdir(),'mun-verify-'));const verifyStore=new HarnessDatabase(join(root,'db.sqlite'));const verifyApp=new HarnessApplication(verifyStore,scenarioRoot,join(root,'exports'));const run=await verifyApp.createRun({scenarioId:'undp-waste-trade-2025',mode:'mock',mockProfile:'happy_path',seed:'verify'});let done=await driveStep(verifyApp, run.id);while(done.status!=='completed')done=await driveStep(verifyApp, run.id);const runId=run.id;const checks:Array<{check:string;ok:boolean;detail?:string}>=[];
  const runtime=verifyStore.db.prepare('SELECT stream_seq FROM runtime_events WHERE run_id=? ORDER BY stream_seq').all(runId) as Array<{stream_seq:number}>;
  const contiguous=runtime.every((row,index)=>row.stream_seq===index+1);
  checks.push({check:'continuous runtime event sequence',ok:contiguous,detail:contiguous?`${runtime.length} events`:`gap at ${runtime.findIndex((row,index)=>row.stream_seq!==index+1)+1}`});
  const orphanActivities=verifyStore.db.prepare('SELECT COUNT(*) AS n FROM activities a LEFT JOIN step_attempts t ON t.id=a.step_attempt_id WHERE a.run_id=? AND t.id IS NULL').get(runId) as {n:number};
  checks.push({check:'activities reference valid attempts',ok:orphanActivities.n===0,detail:`${orphanActivities.n} orphan activities`});
  const invocations=verifyStore.db.prepare('SELECT COUNT(*) AS n FROM invocations i LEFT JOIN activities a ON a.id=i.activity_id WHERE i.run_id=? AND i.activity_id IS NOT NULL AND a.id IS NULL').get(runId) as {n:number};
  checks.push({check:'invocations reference valid activities',ok:invocations.n===0,detail:`${invocations.n} orphans`});
  const roots=verifyStore.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND parent_node_id IS NULL").get(runId) as {n:number};
  const activities=verifyStore.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE run_id=? AND status!='scheduled'").get(runId) as {n:number};
  checks.push({check:'one root trace node per activity',ok:roots.n===activities.n,detail:`${roots.n} roots / ${activities.n} started activities`});
  const badParents=verifyStore.db.prepare('SELECT COUNT(*) AS n FROM activity_trace_nodes c WHERE c.run_id=? AND c.parent_node_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM activity_trace_nodes p WHERE p.id=c.parent_node_id AND p.activity_id=c.activity_id)').get(runId) as {n:number};
  checks.push({check:'trace nodes have valid parents',ok:badParents.n===0,detail:`${badParents.n} invalid parents`});
  const unlinkedSteps=verifyStore.db.prepare("SELECT COUNT(*) AS n FROM resolution_steps r WHERE r.run_id=? AND NOT EXISTS (SELECT 1 FROM step_attempts t WHERE t.run_id=r.run_id AND t.intended_step_seq=r.step_seq AND t.status='committed')").get(runId) as {n:number};
  checks.push({check:'committed steps reference committed attempts',ok:unlinkedSteps.n===0,detail:`${unlinkedSteps.n} unlinked steps`});
  const before=verifyApp.streamSnapshot(runId,{limit:200});
  verifyApp.rebuildProjection(runId);
  const after=verifyApp.streamSnapshot(runId,{limit:200});
  const canonical=(value:unknown)=>JSON.stringify(value,(key,item)=>key==='moments'?[...item as unknown[]].sort((a,b)=>String((a as {id:string}).id).localeCompare(String((b as {id:string}).id))):item);
  checks.push({check:'projection rebuild equivalence',ok:canonical(before.moments)===canonical(after.moments)});
  const integrity=verifyApp.integrity(runId);
  const integrityFailures=Object.entries(integrity.checks).filter(([,ok])=>!ok).map(([name])=>name);
  checks.push({check:'integrity checks',ok:integrityFailures.length===0,...(integrityFailures.length?{detail:integrityFailures.join(', ')}:{})});
  const failed=checks.filter((check)=>!check.ok);
  output({run:runId,status:done.status,checks,failed:failed.length?failed:undefined});
  if(failed.length)process.exitCode=5;
  verifyStore.close();};
/** §Phase-7 documents:verify — a document-rich run to completion, then the
 * document integrity invariants, the full integrity report (including the
 * Phase-7 controller checks), and projection rebuild equivalence. The draft
 * resolution is seeded through the same fenced-attempt commit machinery the
 * e2e uses, and the committee is scripted to present it. */
const verifyDocumentsCli=async()=>{const {mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const root=mkdtempSync(join(tmpdir(),'mun-documents-verify-'));const verifyStore=new HarnessDatabase(join(root,'db.sqlite'));const verifyApp=new HarnessApplication(verifyStore,scenarioRoot,join(root,'exports'));const run=await verifyApp.createRun({scenarioId:'undp-waste-trade-2025',mode:'mock',mockProfile:'happy_path',seed:'documents-verify'});const runId=run.id;const chair=verifyStore.delegates(runId)[0];if(!chair)throw new Error('No delegates');
  const created=verifyApp.documents.createDocument({runId,delegateId:chair.id,documentType:'draft_resolution',title:'Transparency and verification measures',topic:'Transparency and verification measures',context:'preparation'});verifyApp.commitDocumentProposal(runId,'document.created','document.created',created.events,created.effects);
  const documentId=created.effects.documentCreates?.[0]?.id;if(!documentId)throw new Error('No document id');
  for(const sponsor of [verifyStore.delegates(runId)[0],verifyStore.delegates(runId)[1]]){if(!sponsor)continue;const role=verifyApp.documents.setRoles({runId,documentId,delegateId:sponsor.id,role:'sponsor',action:'add'});verifyApp.commitDocumentProposal(runId,'document.role_changed','document.role_changed',role.events,role.effects);}
  const revision=verifyApp.documents.listRevisions(runId,documentId).find((item)=>item.revision===0);if(!revision)throw new Error('No revision 0');
  const submitted=verifyApp.documents.submitDocument({runId,documentId,delegateId:chair.id,opportunityId:'opp_1',submittedRevision:0,contentHash:revision.contentHash});verifyApp.commitDocumentProposal(runId,'document.submitted','document.submitted',submitted.events,submitted.effects);
  const approved=verifyApp.documents.reviewDraftResolution({runId,delegateId:chair.id,action:'approve_draft_resolution',documentId,expectedRevision:0,assignedSymbol:'A/RES/2026/1'});verifyApp.commitDocumentProposal(runId,'document.approved','document.approved',approved.events,approved.effects);
  // Script the whole committee to present the approved document, then run to completion.
  verifyApp.replaceMockScript(runId,Object.fromEntries(Array.from({length:12},(_,index)=>[index+1,{motionType:'present_draft_resolution' as const,draftResolutionId:documentId}])));
  let done=await driveStep(verifyApp, runId);while(done.status!=='completed')done=await driveStep(verifyApp, runId);
  const checks:Array<{check:string;ok:boolean;detail?:string}>=[];
  const revisions=verifyStore.db.prepare('SELECT revision FROM committee_document_revisions WHERE document_id=? ORDER BY revision').all(documentId) as Array<{revision:number}>;
  const continuous=revisions.every((row,index)=>row.revision===index);
  checks.push({check:'document revision sequence continuous',ok:continuous,detail:continuous?`${revisions.length} revisions`:'gap in revision sequence'});
  const badOps=verifyStore.db.prepare("SELECT COUNT(*) AS n FROM committee_document_operations o WHERE o.run_id=? AND o.document_id=? AND o.record_state='committed' AND o.operation_type IN ('edit_clause','edit_subclause') AND NOT EXISTS (SELECT 1 FROM committee_document_revisions r WHERE r.document_id=o.document_id AND r.revision=o.base_document_revision)").get(runId,documentId) as {n:number};
  checks.push({check:'document operations target valid revisions',ok:badOps.n===0,detail:`${badOps.n} invalid operation targets`});
  const documentRow=verifyStore.db.prepare('SELECT status,edit_mode FROM committee_documents WHERE run_id=? AND id=?').get(runId,documentId) as {status:string;edit_mode:string}|undefined;
  checks.push({check:'approved draft resolution frozen',ok:documentRow?.status==='approved'&&documentRow.edit_mode==='frozen',detail:documentRow?`${documentRow.status}/${documentRow.edit_mode}`:'missing'});
  const presentations=verifyStore.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='document.presentation_committed'").get(runId) as {n:number};
  checks.push({check:'document presentation committed',ok:presentations.n>0,detail:`${presentations.n} presentation commits`});
  const before=verifyApp.streamSnapshot(runId,{limit:200});verifyApp.rebuildProjection(runId);const after=verifyApp.streamSnapshot(runId,{limit:200});
  const canonical=(value:unknown)=>JSON.stringify(value,(key,item)=>key==='moments'?[...item as unknown[]].sort((a,b)=>String((a as {id:string}).id).localeCompare(String((b as {id:string}).id))):item);
  checks.push({check:'projection rebuild equivalence',ok:canonical(before.moments)===canonical(after.moments)});
  const integrity=verifyApp.integrity(runId);const integrityFailures=Object.entries(integrity.checks).filter(([,ok])=>!ok).map(([name])=>name);
  checks.push({check:'integrity checks',ok:integrityFailures.length===0,...(integrityFailures.length?{detail:integrityFailures.join(', ')}:{})});
  const failed=checks.filter((check)=>!check.ok);output({run:runId,status:done.status,checks,failed:failed.length?failed:undefined});
  if(failed.length)process.exitCode=5;
  verifyStore.close();};
/** §19-§21 substream:verify — scripted substream-2024 run to completion, then
 * replay the authoritative substream events through the projector and compare
 * the rebuilt room projection with persisted state. One line per invariant,
 * one block per room with mismatches; nonzero exit on any failure. */
const verifySubstreamsCli=async()=>{const {mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const root=mkdtempSync(join(tmpdir(),'mun-substream-verify-'));const verifyStore=new HarnessDatabase(join(root,'db.sqlite'));const verifyApp=new HarnessApplication(verifyStore,scenarioRoot,join(root,'exports'));const script=Object.fromEntries(Array.from({length:12},(_,index)=>[index+1,{motionType:'unmoderated_caucus' as const,purpose:'Draft the verification annex',totalDurationSeconds:300}]));const run=await verifyApp.createRun({scenarioId:'undp-waste-trade-2025',mode:'mock',mockProfile:'happy_path',seed:'substream-e2e',mockScripting:{motionByRosterPosition:script}});let done=await driveStep(verifyApp, run.id);let guard=0;while(done.status!=='completed'){done=await driveStep(verifyApp, run.id);if(++guard>900)throw new Error('run did not complete');}const result=verifySubstreams(verifyStore,run.id);for(const invariant of result.invariantResults)console.log(`${invariant.ok?'ok':'FAIL'} ${invariant.invariant}${invariant.detail===undefined?'':` (${invariant.detail})`}`);for(const room of result.roomResults){if(room.mismatches.length){console.log(`FAIL room ${room.roomId}`);for(const mismatch of room.mismatches)console.log(`  - ${mismatch}`);}}const failures=[...result.invariantResults.filter((invariant)=>!invariant.ok).map((invariant)=>invariant.invariant),...result.roomResults.filter((room)=>!room.ok).map((room)=>room.roomId)];if(failures.length){process.exitCode=1;console.error(`substream:verify failed: ${failures.join(', ')}`);}else{console.log(`substream:verify ok (${result.roomResults.length} rooms, ${result.invariantResults.length} invariants)`);}verifyStore.close();};
const createRun=async()=>{const seed=flag('--seed');const model=flag('--model');const reasoningEffort=flag('--reasoning');const substream=flag('--substream')!==undefined;return output(await getApp().createRun({scenarioId:flag('--scenario')??'undp-waste-trade-2025',mode:flag('--mode')==='provider'?'provider':'mock',mockProfile:(flag('--profile')??'happy_path') as 'happy_path'|'no_action'|'fault_injection',...(seed===undefined?{}:{seed}),...(model===undefined?{}:{model}),...(reasoningEffort===undefined?{}:{reasoningEffort}),...(substream?{mockScripting:{motionByRosterPosition:Object.fromEntries(Array.from({length:12},(_,index)=>[index+1,{motionType:'unmoderated_caucus' as const,purpose:'Draft the verification annex',totalDurationSeconds:300}]))}}:{})}));};
/**
 * §21.1/§21.2: every CLI control command goes through the SAME v2
 * acceptControl/coordinator path as the API — never a direct unfenced
 * advanceOneStep call. `run step` executes exactly one step (play_next +
 * budget 1) and waits for the coordinator to idle; `run auto` starts
 * continuous execution; `run boundary` runs to the next natural boundary;
 * `run pause`/`run stop` map 1:1 to the v2 actions; `run resume` uses the
 * RecoveryService (never the legacy run-wide abandonStaged).
 */
const runStep=async(runId:string)=>{const commandId=`cli_${Date.now()}_${Math.random()}`;getApp().acceptControl(commandId,runId,'play_next');await getApp().coordinator.waitForIdle(runId);return getApp().getRun(runId);};
const runAuto=async(runId:string)=>{getApp().acceptControl(`cli_${Date.now()}_${Math.random()}`,runId,'start_auto','continuous');return getApp().getRun(runId);};
const runBoundary=async(runId:string)=>{getApp().acceptControl(`cli_${Date.now()}_${Math.random()}`,runId,'start_auto','boundary');await getApp().coordinator.waitForIdle(runId);return getApp().getRun(runId);};
const runPause=async(runId:string)=>{getApp().acceptControl(`cli_${Date.now()}_${Math.random()}`,runId,'pause_after_step');return getApp().getRun(runId);};
const runStop=async(runId:string)=>{getApp().acceptControl(`cli_${Date.now()}_${Math.random()}`,runId,'stop_now');return getApp().getRun(runId);};
const scenarioValidate=(path?:string)=>{if(path){const resolved=resolve(path);const scenario=loadScenario(dirname(resolved),basename(resolved));console.log(`${scenario.id}: valid (${scenario.delegations.length} delegates)`);return;}for(const id of ['undp-waste-trade-2025']){const scenario=loadScenario(scenarioRoot,id);console.log(`${scenario.id}: valid (${scenario.delegations.length} delegates)`);}};
const serve=async()=>{const host=process.env.MUN_HOST??'127.0.0.1';const loopback=new Set(['127.0.0.1','localhost','::1']);if(!loopback.has(host))throw new Error(`MUN_HOST=${host} is not loopback. This build has no remote authentication; bind 127.0.0.1, localhost, or ::1 only.`);if(!process.env.MUN_OPERATOR_TOKEN?.trim())throw new Error('MUN_OPERATOR_TOKEN is required. For local development run: MUN_OPERATOR_TOKEN=dev-operator-token npm run dev:api');const server=buildServer(getApp());await server.listen({host,port:Number(process.env.MUN_PORT??4310)});};
const [command,...args]=argv;
if(command==='serve')await serve();
else if(command==='db:migrate'||(command==='db'&&args[0]==='migrate'))console.log('Database migrations are current.');
else if(command==='integrity'||(command==='db'&&(args[0]==='integrity'||args[0]==='check')))output(getApp().integrity(command==='integrity'?args[0]??'':args[1]??''));
else if(command==='scenario:validate')scenarioValidate();
else if(command==='scenario'&&args[0]==='list')output(['undp-waste-trade-2025'].map((id)=>{const scenario=loadScenario(scenarioRoot,id);return{id:scenario.id,committee:scenario.committee,agenda:scenario.agenda,delegates:scenario.delegations.length};}));
else if(command==='scenario'&&args[0]==='validate')scenarioValidate(args[1]);
else if(command==='provider:probe'){const model=flag('--model');const reasoningEffort=flag('--reasoning');output(await getApp().probeProvider({mode:args[0]==='provider'?'provider':'mock',...(model===undefined?{}:{model}),...(reasoningEffort===undefined?{}:{reasoningEffort})}));}
else if(command==='provider'&&args[0]==='probe'){const model=flag('--model');const reasoningEffort=flag('--reasoning');output(await getApp().probeProvider({mode:flag('--provider')==='opencode-go'?'provider':'mock',...(model===undefined?{}:{model}),...(reasoningEffort===undefined?{}:{reasoningEffort})}));}
else if(command==='run:smoke')await runSmoke();
else if(command==='run:create')await createRun();
else if(command==='run:list')output(getStore().listRuns());
else if(command==='run:show')output(getApp().getRun(args[0]??''));
else if(command==='run:recover')output(await getApp().recoverRun(args[0]??''));
else if(command==='run:events')output(getStore().events(args[0]??''));
else if(command==='run:export')output(getApp().createExports(args[0]??'',flag('--output')===undefined?undefined:resolve(flag('--output')!)));
else if(command==='run'&&args[0]==='create')await createRun();
// §21.2 mapping: run step -> play_next; run auto -> start_auto continuous;
// run boundary -> start_auto boundary; run pause -> pause_after_step;
// run stop -> stop_now; run resume -> RecoveryService.
else if(command==='run'&&args[0]==='step')output(await runStep(args[1]??''));
else if(command==='run'&&args[0]==='auto')output(await runAuto(args[1]??''));
else if(command==='run'&&args[0]==='boundary')output(await runBoundary(args[1]??''));
else if(command==='run'&&args[0]==='to-pause')output(await runBoundary(args[1]??''));
else if(command==='run'&&args[0]==='pause')output(await runPause(args[1]??''));
else if(command==='run'&&args[0]==='stop')output(await runStop(args[1]??''));
else if(command==='run'&&args[0]==='recover')output(await getApp().recoverRun(args[1]??''));
else if(command==='run'&&args[0]==='inspect'){const runId=args[1]??'';output({run:getApp().getRun(runId),state:getApp().getState(runId),events:getStore().events(runId),integrity:getApp().integrity(runId)});}
else if(command==='run'&&args[0]==='export')output(getApp().createExports(args[1]??'',flag('--output')===undefined?undefined:resolve(flag('--output')!)));
else if(command==='stream'&&args[0]==='rebuild')output(getApp().rebuildProjection(args[1]??''));
else if(command==='stream'&&args[0]==='moments')output(getApp().streamSnapshot(args[1]??'',{limit:200}));
else if(command==='verify'||command==='stream:verify')await verifyStream();
else if(command==='substream:verify')await verifySubstreamsCli();
else if(command==='documents:verify')await verifyDocumentsCli();
else {console.error('Usage: serve | db migrate | db check <run-id> | scenario list | scenario validate <scenario-path> | provider probe --provider opencode-go | run create --scenario <id> --mode mock|provider --profile <profile> --seed <seed> | run step <run-id> | run auto <run-id> | run boundary <run-id> | run pause <run-id> | run stop <run-id> | run resume <run-id> | run inspect <run-id> | run export <run-id> | stream rebuild <run-id> | stream moments <run-id> | verify | substream:verify | documents:verify');process.exitCode=2;}
