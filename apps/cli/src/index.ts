import { basename, dirname, resolve } from 'node:path';
import { HarnessDatabase } from '../../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../../packages/application/src/index.js';
import { loadScenario } from '../../../packages/scenario/src/index.js';
import { buildServer } from '../../api/src/server.js';

const root=process.cwd();
const scenarioRoot=process.env.MUN_SCENARIO_ROOT??resolve(root,'scenarios');
const store=new HarnessDatabase(process.env.MUN_DB_PATH??resolve(root,'var/mun-harness.sqlite'));
const app=new HarnessApplication(store,scenarioRoot,process.env.MUN_EXPORT_ROOT??resolve(root,'var/exports'));
const fail=(error:unknown)=>{const known=error as {code?:string;message?:string};const message=known.message??String(error);console.error(message);process.exitCode=known.code==='provider_capability_error'?3:known.code==='run_busy'?4:/integrity/i.test(message)?5:/scenario|invalid|usage|not found/i.test(message)?2:6;};
process.on('uncaughtException',fail);process.on('unhandledRejection',fail);
const argv=process.argv.slice(2);
const flag=(name:string,fallback?:string):string|undefined=>{const index=argv.indexOf(name);return index>=0?argv[index+1]??fallback:fallback;};
const output=(value:unknown)=>console.log(JSON.stringify(value,null,2));
const runSmoke=async()=>{const run=await app.createRun({scenarioId:'smoke-paros',mode:'mock',mockProfile:'happy_path',seed:'smoke'});let done=await app.runToPause(run.id);while(done.status!=='completed')done=await app.runToPause(run.id);output({run:done.id,status:done.status,exports:app.createExports(run.id).directory});};
const createRun=async()=>{const seed=flag('--seed');const model=flag('--model');const reasoningEffort=flag('--reasoning');return output(await app.createRun({scenarioId:flag('--scenario')??'paros-2024',mode:flag('--mode')==='provider'?'provider':'mock',mockProfile:(flag('--profile')??'happy_path') as 'happy_path'|'no_action'|'fault_injection',...(seed===undefined?{}:{seed}),...(model===undefined?{}:{model}),...(reasoningEffort===undefined?{}:{reasoningEffort})}));};
const scenarioValidate=(path?:string)=>{if(path){const resolved=resolve(path);const scenario=loadScenario(dirname(resolved),basename(resolved));console.log(`${scenario.id}: valid (${scenario.delegations.length} delegates)`);return;}for(const id of ['paros-2024','smoke-paros']){const scenario=loadScenario(scenarioRoot,id);console.log(`${scenario.id}: valid (${scenario.delegations.length} delegates)`);}};
const serve=async()=>{const host=process.env.MUN_HOST??'127.0.0.1';if(host!=='127.0.0.1'&&host!=='localhost'&&host!=='::1')console.warn(`WARNING: ${host} is an unsupported remote bind. This API has no authentication.`);const server=buildServer(app);await server.listen({host,port:Number(process.env.MUN_PORT??4310)});};
const [command,...args]=argv;
if(command==='serve')await serve();
else if(command==='db:migrate'||(command==='db'&&args[0]==='migrate'))console.log('Database migrations are current.');
else if(command==='integrity'||(command==='db'&&(args[0]==='integrity'||args[0]==='check')))output(app.integrity(command==='integrity'?args[0]??'':args[1]??''));
else if(command==='scenario:validate')scenarioValidate();
else if(command==='scenario'&&args[0]==='list')output(['paros-2024','smoke-paros'].map((id)=>{const scenario=loadScenario(scenarioRoot,id);return{id:scenario.id,committee:scenario.committee,agenda:scenario.agenda,delegates:scenario.delegations.length};}));
else if(command==='scenario'&&args[0]==='validate')scenarioValidate(args[1]);
else if(command==='provider:probe'){const model=flag('--model');const reasoningEffort=flag('--reasoning');output(await app.probeProvider({mode:args[0]==='provider'?'provider':'mock',...(model===undefined?{}:{model}),...(reasoningEffort===undefined?{}:{reasoningEffort})}));}
else if(command==='provider'&&args[0]==='probe'){const model=flag('--model');const reasoningEffort=flag('--reasoning');output(await app.probeProvider({mode:flag('--provider')==='opencode-go'?'provider':'mock',...(model===undefined?{}:{model}),...(reasoningEffort===undefined?{}:{reasoningEffort})}));}
else if(command==='run:smoke')await runSmoke();
else if(command==='run:create')await createRun();
else if(command==='run:advance')output(await app.advanceOneStep(args[0]??''));
else if(command==='run:list')output(store.listRuns());
else if(command==='run:show')output(app.getRun(args[0]??''));
else if(command==='run:resume')output(await app.resumeRun(args[0]??''));
else if(command==='run:pause')output(await app.requestPause(args[0]??''));
else if(command==='run:events')output(store.events(args[0]??''));
else if(command==='run:export')output(app.createExports(args[0]??'',flag('--output')===undefined?undefined:resolve(flag('--output')!)));
else if(command==='run'&&args[0]==='create')await createRun();
else if(command==='run'&&args[0]==='step')output(await app.advanceOneStep(args[1]??''));
else if(command==='run'&&args[0]==='to-pause')output(await app.runToPause(args[1]??''));
else if(command==='run'&&args[0]==='pause')output(await app.requestPause(args[1]??''));
else if(command==='run'&&args[0]==='resume')output(await app.resumeRun(args[1]??''));
else if(command==='run'&&args[0]==='inspect'){const runId=args[1]??'';output({run:app.getRun(runId),state:app.getState(runId),events:store.events(runId),integrity:app.integrity(runId)});}
else if(command==='run'&&args[0]==='export')output(app.createExports(args[1]??'',flag('--output')===undefined?undefined:resolve(flag('--output')!)));
else if(command==='stream'&&args[0]==='rebuild')output(await app.rebuildProjection(args[1]??''));
else if(command==='stream'&&args[0]==='moments')output(app.streamSnapshot(args[1]??'',0,200));
else {console.error('Usage: serve | db migrate | db check <run-id> | scenario list | scenario validate <scenario-path> | provider probe --provider opencode-go | run create --scenario <id> --mode mock|provider --profile <profile> --seed <seed> | run step <run-id> | run to-pause <run-id> | run pause <run-id> | run resume <run-id> | run inspect <run-id> | run export <run-id> | stream rebuild <run-id> | stream moments <run-id>');process.exitCode=2;}
