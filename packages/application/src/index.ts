import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { loadScenario } from '../../scenario/src/index.js';
import { HarnessDatabase, NodeLivePublisher, SqliteRunControlRepository, SqliteRuntimeEventStore, SqliteStreamMomentRepository, SqliteTraceRepository, SqliteWorkerLeaseRepository } from '../../persistence/src/index.js';
import { SimulationEngine, initialState } from '../../engine/src/index.js';
import { DeterministicMockAdapter, OpenCodeGoAdapter } from '../../providers/src/index.js';
import { createExports } from '../../export/src/index.js';
import { parseRunTraces, type InvocationTrace } from '../../traces/src/index.js';
import { RuntimeEventService } from './runtime-event-service.js';
import { CommitteeStreamProjector } from './stream-projector.js';
import { ControlService } from './control-service.js';
import { RunCoordinator, type AdvanceOptions } from './coordinator.js';
import type { LivePublisher, WorkerLeaseRepository } from '../../ports/src/index.js';
import type { MockProfile, RunConfig, RunView } from '../../contracts/src/index.js';
import type { ControlAction, RunControlView, RunExecutionMode } from '../../domain/src/run-control.js';

export class HarnessApplication {
  private readonly engines = new Map<string,SimulationEngine>(); private readonly busy = new Set<string>();
  readonly events = new EventEmitter();
  /** Durable runtime event spine: append + in-process fanout (§10). */
  readonly spine: RuntimeEventService;
  /** Materialized stream moments (§11). */
  readonly projector: CommitteeStreamProjector;
  /** §16.4: short-transaction control intent. */
  readonly control: ControlService;
  /** §16.1: per-run execution loops with worker fencing. */
  readonly coordinator: RunCoordinator;
  /** Fencing-token worker leases on run_control (§16.2). */
  readonly leases: WorkerLeaseRepository;
  private readonly engineFactory: ((config: RunConfig) => SimulationEngine) | undefined;
  constructor(readonly store: HarnessDatabase, private readonly scenarioRoot: string, private readonly exportRoot: string, publisher?: LivePublisher, options?: { engineFactory?: (config: RunConfig) => SimulationEngine }) {
    this.spine = new RuntimeEventService(new SqliteRuntimeEventStore(store.db), publisher ?? new NodeLivePublisher());
    this.projector = new CommitteeStreamProjector(store, this.spine);
    this.leases = new SqliteWorkerLeaseRepository(store.db);
    this.control = new ControlService(store, this.spine, new SqliteRunControlRepository(store.db));
    this.engineFactory = options?.engineFactory;
    this.coordinator = new RunCoordinator(store, this.control, this.leases, (runId, opts) => this.advanceOneStep(runId, opts));
  }
  /** §16.3/§16.4: apply a control action (short transaction) and wake the coordinator. */
  applyControl(runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    this.control.apply(runId, action, executionMode);
    if (action === 'stop_now') this.coordinator.requestStop(runId);
    else this.coordinator.ensureRunning(runId);
  }
  /** Current persistent control view (§16). */
  controlView(runId: string): RunControlView {
    const control = this.control.view(runId);
    if (!control) throw new Error('Run not found');
    return control;
  }
  async createRun(input: CreateRunInput): Promise<RunView> { const scenarioId=input.scenarioId??'paros-2024';const scenario=loadScenario(this.scenarioRoot,scenarioId);const mode=input.mode??'mock';const mockProfile=input.mockProfile??'happy_path';const provider=input.provider??{};const defaults=this.runtimeSettings().provider;const limits=input.limits??{};const config:RunConfig={scenarioId,seed:input.seed??scenario.defaultSeed,mode,mockProfile,rosterSize:scenario.delegations.length,provider:{endpoint:this.providerEndpoint(provider.endpoint),model:provider.model??input.model??defaults.model,reasoningEffort:provider.reasoningEffort??input.reasoningEffort??defaults.reasoningEffort,timeoutSeconds:provider.timeoutSeconds??defaults.timeoutSeconds,opportunityTimeoutSeconds:provider.opportunityTimeoutSeconds??defaults.opportunityTimeoutSeconds,concurrency:provider.concurrency??defaults.concurrency},limits:{preparationContinuations:limits.preparationContinuations??16,sourceReads:limits.sourceReads??12,bankCodePoints:limits.bankCodePoints??16000,notebookCodePoints:limits.notebookCodePoints??8000,conferenceContinuations:limits.conferenceContinuations??8,speechRate:limits.speechRate??130}};if(mode==='provider')await this.ensureProviderProbe(config);const id=`run_${randomUUID().replaceAll('-','')}`;const snapshotId=`snap_${randomUUID().replaceAll('-','')}`;const run=this.store.createRun({id,snapshotId,scenario,mode,seed:config.seed,config,countries:scenario.delegations,state:initialState()});this.store.importScenarioSources(snapshotId,scenario);for(const delegate of this.store.delegates(id))this.store.addSession(id,delegate.id,'preparation',1);this.engines.set(id,this.engineFor(config));this.spine.runStatusChanged(id,'created',run.status);return run; }
  async createRunIdempotent(commandId:string,input:CreateRunInput):Promise<RunView>{const requestHash=createHash('sha256').update(JSON.stringify(input)).digest('hex');const cached=this.store.getCreateRequest(commandId);if(cached){if(cached.requestHash!==requestHash)throw Object.assign(new Error('The Idempotency-Key belongs to a different create request.'),{code:'idempotency_conflict'});const id=(cached.result as {id:string}).id;return this.getRun(id);}const run=await this.createRun(input);this.store.saveCreateRequest(commandId,requestHash,run);return run;}
  private providerEndpoint(override?:string):string{const endpoint=override??process.env.MUN_PROVIDER_ENDPOINT??'https://opencode.ai/zen/go/v1';const url=new URL(endpoint);if(url.protocol!=='https:'&&!(url.protocol==='http:'&&(url.hostname==='127.0.0.1'||url.hostname==='localhost')))throw new Error('MUN_PROVIDER_ENDPOINT must use HTTPS, or HTTP on localhost.');return endpoint.replace(/\/$/,'');}
  runtimeSettings(): {provider:{id:'opencode-go-v1';apiKeyConfigured:boolean;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};runtime:{host:string;port:number}} { const configuredConcurrency=Number(process.env.MUN_PROVIDER_CONCURRENCY??5);const concurrency=Number.isInteger(configuredConcurrency)&&configuredConcurrency>=1&&configuredConcurrency<=50?configuredConcurrency:5;const configuredPort=Number(process.env.MUN_PORT??4310);const port=Number.isInteger(configuredPort)&&configuredPort>=1&&configuredPort<=65535?configuredPort:4310;return {provider:{id:'opencode-go-v1',apiKeyConfigured:Boolean(process.env.OPENCODE_GO_API_KEY?.trim()),endpoint:this.providerEndpoint(),model:'deepseek-v4-flash',reasoningEffort:'high',timeoutSeconds:120,opportunityTimeoutSeconds:480,concurrency},runtime:{host:process.env.MUN_HOST??'127.0.0.1',port}};}
  private engineFor(config:RunConfig):SimulationEngine { if (this.engineFactory) return this.engineFactory(config); const provider=config.mode==='mock'?new DeterministicMockAdapter(config.mockProfile):new OpenCodeGoAdapter(process.env.OPENCODE_GO_API_KEY??'',config.provider.endpoint,config.provider.model);return new SimulationEngine(this.store,provider,this.spine); }
  private engine(run:RunView):SimulationEngine { const cached=this.engines.get(run.id);if(cached)return cached;const engine=this.engineFor(run.config);this.engines.set(run.id,engine);return engine; }
  /** Legacy CLI path: run until the next natural boundary (deprecated: use v2 control). */
  async runToPause(runId: string): Promise<RunView> { this.applyControl(runId, 'start_auto', 'boundary'); await this.coordinator.waitForIdle(runId); return this.getRun(runId); }
  /** Legacy CLI path: pause after the current step (deprecated: use v2 control). */
  async requestPause(runId: string): Promise<RunView> { this.applyControl(runId, 'pause_after_step'); return this.getRun(runId); }
  /** Advance one step. The coordinator passes fencing opts (worker owner/epoch + abort signal); the raw path stays busy-guarded for direct callers. */
  async advanceOneStep(runId: string, opts?: AdvanceOptions): Promise<unknown> {
    if (!opts) {
      if (this.busy.has(runId)) { const error = Object.assign(new Error('The run is resolving another step.'), { code: 'run_busy' }); throw error; }
      this.busy.add(runId);
    }
    try {
      const run = this.store.getRun(runId); if (!run) throw new Error('Run not found');
      const result = await this.engine(run).advance(runId, opts ? { ...(opts.workerOwner !== undefined ? { workerOwner: opts.workerOwner } : {}), ...(opts.workerEpoch !== undefined ? { workerEpoch: opts.workerEpoch } : {}), ...(opts.signal !== undefined ? { signal: opts.signal } : {}) } : undefined);
      this.spine.drain(runId);
      return result;
    } catch (error) {
      const failed = this.store.getRun(runId);
      this.store.db.prepare("UPDATE runs SET status='failed',error=?,updated_at=? WHERE id=?").run(error instanceof Error ? error.message : String(error), new Date().toISOString(), runId);
      if (failed && failed.status !== 'failed') this.spine.runStatusChanged(runId, failed.status, 'failed');
      throw error;
    } finally { if (!opts) this.busy.delete(runId); }
  }
  async resumeRun(runId:string):Promise<RunView>{const run=this.store.getRun(runId);if(!run)throw new Error('Run not found');this.store.abandonStaged(runId);const from=run.status;this.store.db.prepare("UPDATE runs SET status='paused',error=NULL,updated_at=? WHERE id=?").run(new Date().toISOString(),runId);if(from!=='paused')this.spine.runStatusChanged(runId,from,'paused');return this.store.getRun(runId)!;}
  getRun(runId:string):RunView{const run=this.store.getRun(runId);if(!run)throw new Error('Run not found');return run;}
  listScenarios():Array<{id:string;name:string;committee:string;agenda:string;delegates:number}>{return readdirSync(this.scenarioRoot,{withFileTypes:true}).filter((entry)=>entry.isDirectory()).map((entry)=>loadScenario(this.scenarioRoot,entry.name)).sort((left,right)=>left.id.localeCompare(right.id)).map((scenario)=>({id:scenario.id,name:scenario.name,committee:scenario.committee,agenda:scenario.agenda,delegates:scenario.delegations.length}));}
  integrity(runId:string):ReturnType<HarnessDatabase['integrity']>{return this.store.integrity(runId,this.exportRoot);}
  createExports(runId:string,outputRoot=this.exportRoot):ReturnType<typeof createExports>{return createExports(this.store,runId,outputRoot);}
  listExports(runId:string):unknown[]{return this.store.db.prepare('SELECT id,path,content_hash AS contentHash,created_at AS createdAt FROM exports WHERE run_id=? ORDER BY path').all(runId) as unknown[];}
  readExport(runId:string,artifact:string):Buffer{const root=resolve(this.exportRoot);const directory=resolve(root,runId);const target=resolve(directory,artifact);const path=relative(directory,target);if(path.startsWith('..')||path.includes(`..${String.fromCharCode(47)}`)||!existsSync(target))throw new Error('Unsafe export path');const actualRoot=realpathSync(root);const actualTarget=realpathSync(target);if(relative(actualRoot,actualTarget).startsWith('..'))throw new Error('Unsafe export path');return readFileSync(actualTarget);}
  async executeCommand(runId: string, commandId: string, type: 'advance_one_step'|'run_to_pause'|'pause'|'resume'|'export'): Promise<unknown> {
    // §17: command records with canonical request hash; repeats replay.
    const request = { runId, type };
    const record = this.store.getCommandRecord(commandId);
    if (record) {
      const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
      if (record.runId !== runId || record.type !== type || record.requestHash !== requestHash) {
        throw Object.assign(new Error('The Idempotency-Key belongs to a different request.'), { code: 'idempotency_conflict' });
      }
      if (record.status === 'completed') return record.resultJson ? JSON.parse(record.resultJson) : undefined;
      if (record.status === 'failed') {
        const failure = record.failureJson ? (JSON.parse(record.failureJson) as { message?: string; code?: string }) : {};
        const error = Object.assign(new Error(failure.message ?? 'The command failed.'), failure.code ? { code: failure.code } : {});
        throw error;
      }
      return { commandId, status: record.status };
    }
    this.store.startCommand(commandId, runId, type, request);
    try {
      let result: unknown;
      if (type === 'advance_one_step') { this.applyControl(runId, 'play_next'); await this.coordinator.waitForIdle(runId); result = this.coordinator.lastResult(runId) ?? this.getRun(runId); }
      else if (type === 'run_to_pause') { this.applyControl(runId, 'start_auto', 'boundary'); await this.coordinator.waitForIdle(runId); result = this.getRun(runId); }
      else if (type === 'pause') { this.applyControl(runId, 'pause_after_step'); result = this.getRun(runId); }
      else if (type === 'resume') { this.applyControl(runId, 'resume'); this.store.abandonStaged(runId); result = this.getRun(runId); }
      else result = this.createExports(runId);
      this.spine.drain(runId);
      this.store.completeCommand(commandId, result);
      const run = this.getRun(runId);
      this.events.emit('run_committed', runId);
      this.events.emit('run_progress', { runId, requestId: commandId, eventType: type === 'export' ? 'export.ready' : type === 'pause' ? 'pause.requested' : type === 'resume' ? 'run.status_changed' : 'step.committed', stepSeq: run.stepSeq, streamSeq: this.spine.latestSeq(runId) });
      return result;
    } catch (error) {
      this.spine.drain(runId);
      const message = error instanceof Error ? error.message : String(error);
      this.store.failCommand(commandId, { message, code: (error as Error & { code?: string }).code ?? null });
      this.events.emit('run_progress', { runId, requestId: commandId, eventType: 'run.error', stepSeq: this.store.getRun(runId)?.stepSeq ?? 0, streamSeq: this.spine.latestSeq(runId) });
      throw error;
    }
  }
  getState(runId:string,stepSeq?:number):Record<string,unknown>{if(stepSeq===undefined)return this.store.state(runId);const row=this.store.db.prepare('SELECT state_json FROM procedural_snapshots WHERE run_id=? AND step_seq=?').get(runId,stepSeq) as {state_json:string}|undefined;if(!row)throw new Error('State snapshot not found');return JSON.parse(row.state_json) as Record<string,unknown>;}
  listSteps(runId:string):unknown[]{return this.store.db.prepare('SELECT id,step_seq AS stepSeq,type,status,summary,created_at AS createdAt,completed_at AS completedAt FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as unknown[];}
  listInvocations(runId:string):unknown[]{return this.store.db.prepare('SELECT * FROM invocations WHERE run_id=? ORDER BY created_at').all(runId) as unknown[];}
  listProviderCalls(runId:string):unknown[]{return this.store.db.prepare('SELECT * FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order').all(runId) as unknown[];}
  listToolCalls(runId:string):unknown[]{return this.store.db.prepare('SELECT id,invocation_id AS invocationId,provider_call_id AS providerCallId,name,arguments_json AS argumentsJson,result_json AS resultJson,status,created_at AS createdAt FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(runId) as unknown[];}
  listContext(runId:string):unknown[]{return this.store.db.prepare('SELECT id,delegate_id AS delegateId,invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level,estimated,created_at AS createdAt FROM context_telemetry WHERE run_id=? AND staged=0 ORDER BY created_at,id').all(runId) as unknown[];}
  /** §20.1: catch-up stream snapshot (moments, optionally raw events). */
  streamSnapshot(runId: string, after: number, limit: number, includeEvents = false): { runId: string; after: number; latestStreamSeq: number; moments: unknown[]; runtimeEvents: unknown[] } {
    const latest = this.spine.latestSeq(runId);
    this.projector.syncTo(runId, latest);
    const moments = new SqliteStreamMomentRepository(this.store.db).listAfter(runId, after, limit);
    const runtimeEvents = includeEvents ? (this.spine.store.list(runId, after, limit) as unknown[]) : [];
    return { runId, after, latestStreamSeq: latest, moments, runtimeEvents };
  }
  /** §20.3: activity detail with attempt, invocations, effects, outcome. */
  activityDetail(runId: string, activityId: string): Record<string, unknown> {
    const activity = this.store.db.prepare('SELECT * FROM activities WHERE run_id=? AND id=?').get(runId, activityId) as Record<string, unknown> | undefined;
    if (!activity) throw new Error('Activity not found');
    const attempt = activity.step_attempt_id ? this.store.db.prepare('SELECT * FROM step_attempts WHERE id=?').get(activity.step_attempt_id) : undefined;
    const committedStep = activity.committed_step_id ? this.store.db.prepare('SELECT * FROM resolution_steps WHERE id=?').get(activity.committed_step_id) as Record<string, unknown> : undefined;
    const invocations = this.store.db.prepare("SELECT id,reason,status,stage,step_seq AS stepSeq,payload_json AS payloadJson,created_at AS createdAt FROM invocations WHERE run_id=? AND activity_id=? ORDER BY created_at,id").all(runId, activityId);
    const context = this.store.db.prepare("SELECT invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level FROM context_telemetry WHERE run_id=? AND activity_id=? ORDER BY created_at,id").all(runId, activityId);
    const effects = committedStep ? (JSON.parse((committedStep.effects_json as string) ?? '{}') as Record<string, unknown>) : {};
    const artifactEffects = Array.isArray(effects.memoryWrites) ? (effects.memoryWrites as unknown[]) : [];
    return { activity, attempt, committedStep, invocations, context, artifactEffects, failure: activity.status === 'failed' ? { message: activity.summary } : null };
  }
  /** §20.4: persisted trace tree as a flat node list with self-contained refs. */
  activityTrace(runId: string, activityId: string): { runId: string; activityId: string; nodes: unknown[]; refs: Record<string, Record<string, unknown>> } {
    const nodes = new SqliteTraceRepository(this.store.db).tree(activityId);
    if (!nodes.length && !this.store.db.prepare('SELECT 1 FROM activities WHERE run_id=? AND id=?').get(runId, activityId)) throw new Error('Activity not found');
    const refs: Record<string, Record<string, unknown>> = {};
    for (const node of nodes) {
      const metadata = node.metadata;
      const ref: Record<string, unknown> = {};
      if (typeof metadata.invocationId === 'string') {
        ref.invocation = this.store.db.prepare("SELECT id,reason,status,stage,step_seq AS stepSeq,payload_json AS payloadJson,created_at AS createdAt FROM invocations WHERE id=? AND run_id=?").get(metadata.invocationId, runId);
        ref.context = this.store.db.prepare("SELECT invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level FROM context_telemetry WHERE invocation_id=? AND run_id=? ORDER BY created_at,id LIMIT 1").get(metadata.invocationId, runId);
      }
      if (typeof metadata.providerCallId === 'string') {
        ref.toolCall = this.store.db.prepare("SELECT id,name,arguments_json AS argumentsJson,result_json AS resultJson,status,record_state AS recordState FROM tool_calls WHERE provider_call_id=? AND run_id=?").get(metadata.providerCallId, runId);
      }
      if (Object.keys(ref).length) refs[node.id] = ref;
    }
    return { runId, activityId, nodes, refs };
  }
  /** §20.5: committed step detail with attempt, range, events, effects, draws. */
  stepDetail(runId: string, stepId: string): Record<string, unknown> {
    const step = this.store.db.prepare('SELECT * FROM resolution_steps WHERE run_id=? AND id=?').get(runId, stepId) as Record<string, unknown> | undefined;
    if (!step) throw new Error('Step not found');
    const row = step as Record<string, unknown>;
    const attemptId = (this.store.db.prepare('SELECT step_attempt_id FROM activities WHERE run_id=? AND committed_step_id=? LIMIT 1').get(runId, stepId) as { step_attempt_id: string } | undefined)?.step_attempt_id;
    const attempt = attemptId ? this.store.db.prepare('SELECT * FROM step_attempts WHERE id=?').get(attemptId) : undefined;
    const streamRange = { first: (row.first_stream_seq as number) ?? 0, last: (row.last_stream_seq as number) ?? 0 };
    const events = this.store.db.prepare("SELECT stream_seq AS streamSeq,event_type AS eventType,authority,visibility,channel,summary,payload_json AS payloadJson FROM runtime_events WHERE run_id=? AND stream_seq>? AND stream_seq<=? ORDER BY stream_seq").all(runId, streamRange.first - 1, streamRange.last);
    const activities = this.store.db.prepare('SELECT id,actor_id AS actorId,activity_type AS activityType,status,outcome_type AS outcomeType,outcome_ref AS outcomeRef,summary,started_stream_seq AS startedStreamSeq,ended_stream_seq AS endedStreamSeq FROM activities WHERE run_id=? AND committed_step_id=? ORDER BY started_stream_seq,id').all(runId, stepId);
    const effects = JSON.parse((row.effects_json as string) ?? '{}') as Record<string, unknown>;
    const previous = this.store.db.prepare('SELECT state_after_hash FROM resolution_steps WHERE run_id=? AND step_seq=?').get(runId, (row.step_seq as number) - 1) as { state_after_hash: string } | undefined;
    const randomDraws = this.store.db.prepare('SELECT id,purpose,algorithm,seed,candidates_json AS candidatesJson,result_json AS resultJson FROM random_draws WHERE run_id=? AND step_seq=? ORDER BY id').all(runId, row.step_seq);
    return { step, attempt, streamRange, activities, events, effects, stateBeforeHash: previous?.state_after_hash ?? null, stateAfterHash: row.state_after_hash, randomDraws };
  }
  /** §11.3: rebuild the projection for one run. */
  rebuildProjection(runId: string): { appliedEvents: number; lastStreamSeq: number; projectionVersion: number } { return this.projector.rebuild(runId); }
  traces(runId:string):InvocationTrace[]{return parseRunTraces({messages:this.store.db.prepare('SELECT id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,created_at FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order,id').all(runId) as never, toolCalls:this.store.db.prepare('SELECT id,invocation_id,provider_call_id,name,arguments_json,result_json,status,created_at FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(runId) as never, invocations:this.store.db.prepare('SELECT id,delegate_id,reason,status,stage,step_seq,payload_json,created_at FROM invocations WHERE run_id=? ORDER BY created_at,id').all(runId) as never, context:this.store.db.prepare('SELECT invocation_id,estimated_tokens,level FROM context_telemetry WHERE run_id=? AND staged=0').all(runId) as never, sessions:this.store.db.prepare('SELECT id,phase FROM agent_sessions WHERE run_id=?').all(runId) as never});}
  listProviderProbes():unknown[]{return this.store.db.prepare('SELECT id,provider_id AS providerId,model,config_hash AS configHash,endpoint_origin AS endpointOrigin,capability_json AS capabilityJson,raw_json AS rawJson,created_at AS createdAt FROM provider_capability_probes ORDER BY created_at,id').all() as unknown[];}
  async probeProvider(input: ProviderProbeInput = {}): Promise<Record<string,unknown>> { const mode=input.mode??'mock'; const profile=input.mockProfile??'happy_path'; const model=input.model??'deepseek-v4-flash'; const reasoningEffort=input.reasoningEffort??'high'; const endpoint=this.providerEndpoint(input.endpoint);const adapter=mode==='mock'?new DeterministicMockAdapter(profile):new OpenCodeGoAdapter(process.env.OPENCODE_GO_API_KEY??'',endpoint,model); const capability=await adapter.probe({reasoningEffort}); const configHash=this.providerConfigHash(adapter.id,mode,profile,endpoint,model,reasoningEffort); this.store.db.prepare('INSERT OR REPLACE INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(`probe_${createHash('sha256').update(configHash).digest('hex').slice(0,20)}`,adapter.id,model,configHash,mode==='mock'?'local':new URL(endpoint).origin,JSON.stringify(capability),JSON.stringify(capability),new Date().toISOString()); return capability; }
  private providerConfigHash(providerId:string,mode:'mock'|'provider',mockProfile:MockProfile,endpoint:string,model:string,reasoningEffort:string):string{return createHash('sha256').update(JSON.stringify({providerId,mode,mockProfile,endpoint,model,reasoningEffort,timeoutSeconds:120})).digest('hex');}
  private async ensureProviderProbe(config:RunConfig):Promise<void>{const providerId='opencode-go-v1';const hash=this.providerConfigHash(providerId,'provider',config.mockProfile,config.provider.endpoint,config.provider.model,config.provider.reasoningEffort);try{const capability=this.store.providerProbe(providerId,config.provider.model,hash)??await this.probeProvider({mode:'provider',mockProfile:config.mockProfile,endpoint:config.provider.endpoint,model:config.provider.model,reasoningEffort:config.provider.reasoningEffort});const efforts=capability.reasoningEfforts;if(!efforts||typeof efforts!=='object'||Array.isArray(efforts)||(efforts as Record<string,unknown>)[config.provider.reasoningEffort]!==true)throw new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`);}catch(error){throw Object.assign(new Error(error instanceof Error?error.message:'Provider capability probe failed.'),{code:'provider_capability_error'});}}
}

type ProviderOverride = Partial<RunConfig['provider']>;
type LimitOverride = Partial<RunConfig['limits']>;
type CreateRunInput = { scenarioId?: string; seed?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; model?: string; reasoningEffort?: string; provider?:ProviderOverride; limits?:LimitOverride };
type ProviderProbeInput = { mode?: 'mock'|'provider'; mockProfile?: MockProfile; endpoint?:string; model?: string; reasoningEffort?: string };
