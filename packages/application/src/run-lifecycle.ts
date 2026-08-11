/**
 * RunLifecycleService (§14 Phase 9) — run creation, the per-process engine
 * cache, step advancement, and control-facing run operations.
 *
 * Owns the engine cache and busy guard so every engine-backed surface
 * (create, replaceMockScript, advance, chair commands, delegate control)
 * shares ONE cache. The coordinator is attached by the composition root
 * after construction: the coordinator's advance callback points back at
 * `advanceOneStep` here, so the two are mutually dependent by design.
 */
import { randomUUID } from 'node:crypto';
import { loadScenario } from '../../scenario/src/index.js';
import type { HarnessDatabase, CreateReservationLease } from '../../persistence/src/index.js';
import { SimulationEngine, initialState } from './simulation-engine.js';
import { DelegationRoutingAdapter, DeterministicMockAdapter } from '../../providers/src/index.js';
import type { ChairCapabilities, ChairCommandRequest, ChairCommandView, MockProfile, RunConfig, RunView } from '../../contracts/src/index.js';
import type { ControlAction, RunExecutionMode } from '../../domain/src/run-control.js';
import type { WorkerLeaseRepository } from '../../ports/src/index.js';
import { ConflictError, NotFoundError } from './errors.js';
import { CreateRunIdempotency } from './create-run-idempotency.js';
import { toExecutionError } from './execution.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import type { ControlService } from './control-service.js';
import type { RecoveryService } from './recovery-service.js';
import type { RunCoordinator, AdvanceOptions } from './coordinator.js';
import { ProviderConfigurationService } from './provider-configuration.js';
import { DelegateControlService } from './delegate-control-service.js';

type ProviderOverride = Partial<RunConfig['provider']> & { /** §audit SEC-01: explicit credential for credentialSource 'explicit_dev' only. Never persisted. */ apiKey?: string };
type LimitOverride = Partial<RunConfig['limits']>;
export type CreateRunInput = { scenarioId?: string; seed?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; model?: string; reasoningEffort?: string; provider?:ProviderOverride; limits?:LimitOverride; messaging?:RunConfig['messaging']; diplomacy?:RunConfig['diplomacy']; documentTemplateIds?:Partial<Record<'position_paper'|'working_paper'|'draft_resolution',string>>; /** §Phase-4: deterministic mock scripting for API/CLI runs. */ mockScripting?: RunConfig['mockScripting'] };

export interface RunLifecycleOptions {
  engineFactory?: (config: RunConfig) => SimulationEngine;
}

export class RunLifecycleService {
  private readonly engines = new Map<string,SimulationEngine>(); private readonly busy = new Set<string>();
  private readonly createIdempotency: CreateRunIdempotency;
  /** Attached by the composition root once the coordinator exists (§16.1). */
  private coordinator!: RunCoordinator;
  private readonly engineFactory: ((config: RunConfig) => SimulationEngine) | undefined;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly scenarioRoot: string,
    private readonly spine: RuntimeEventService,
    private readonly control: ControlService,
    private readonly recovery: RecoveryService,
    private readonly leases: WorkerLeaseRepository,
    private readonly providerConfig: ProviderConfigurationService,
    options: RunLifecycleOptions = {},
  ) {
    this.engineFactory = options?.engineFactory;
    this.createIdempotency = new CreateRunIdempotency(store, (input, lease) => this.createRun(input as CreateRunInput, lease.commandId, lease));
  }

  /** §16.1: the coordinator's advance callback closes over this service. */
  attachCoordinator(coordinator: RunCoordinator): void {
    this.coordinator = coordinator;
  }

  /** §16.3/§16.4: apply a control action (short transaction) and wake the coordinator. */
  applyControl(runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    this.acceptControl(`ctl_${randomUUID()}`, runId, action, executionMode);
  }
  /**
   * §14.2/§14.3: accept a control intent atomically — the command record,
   * the control-row mutation, and the control runtime event commit in ONE
   * transaction, and the command is terminal (completed) immediately. A
   * crash cannot leave accepted intent unapplied or a command 'running'.
   */
  acceptControl(commandId: string, runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    this.store.transaction(() => {
      this.store.startCommand(commandId, runId, `control.${action}`, { runId, action, ...(executionMode === undefined ? {} : { executionMode }) });
      this.control.apply(runId, action, executionMode);
      this.store.completeCommand(commandId, { action, status: 'accepted', ...(executionMode === undefined ? {} : { executionMode }) });
    });
    if (action === 'stop_now') this.coordinator.requestStop(runId);
    else this.coordinator.ensureRunning(runId);
  }

  async createRun(input: CreateRunInput, commandId?: string, lease?: CreateReservationLease): Promise<RunView> { const scenarioId=input.scenarioId??'paros-2024';const scenario=loadScenario(this.scenarioRoot,scenarioId);const mode=input.mode??'mock';const mockProfile=input.mockProfile??'happy_path';const provider=input.provider??{};const defaults=this.providerConfig.runtimeSettings().provider;const limits={...scenario.runDefaults.limits,...(input.limits??{})};const messaging={...scenario.runDefaults.messaging,...(input.messaging??{})};const diplomacy={...scenario.runDefaults.diplomacy,...(input.diplomacy??{})};const documentTemplateIds={...scenario.runDefaults.documentTemplateIds,...(input.documentTemplateIds??{})};const scripted=input.mockScripting?.motionByRosterPosition??{};const mockScripting=input.mockScripting?{motionByRosterPosition:Object.fromEntries(Object.entries(scripted).map(([key,value])=>[Number(key),value]))}:undefined;
    this.providerConfig.validateScenarioExtensions(scenario);
    // §corrective S6: a persistent run NEVER consumes a raw API key — the
    // key cannot be persisted (restart-safe runs reconstruct the engine by
    // re-resolving the profile secret from MUN_CREDENTIAL_PROFILE_<ID>), so
    // a raw-key run would silently lose its credential on restart. Raw keys
    // are accepted for provider PROBES only; explicit_dev runs must bind a
    // named credential profile.
    if (provider.apiKey !== undefined) {
      throw Object.assign(new Error('A raw provider API key is accepted for provider probes only; a persistent run must bind a credentialProfileId (resolved from MUN_CREDENTIAL_PROFILE_<ID>).'), { code: 'invalid_request' });
    }
    if (mode === 'provider' && provider.credentialSource === 'explicit_dev' && provider.credentialProfileId === undefined) {
      throw Object.assign(new Error('Persistent explicit_dev runs require a credentialProfileId — a raw API key cannot be persisted for restart-safe runs.'), { code: 'invalid_request' });
    }
    const profile=mode==='provider'?this.providerConfig.providerProfile(provider.endpoint,provider.credentialSource,undefined,provider.credentialProfileId):{endpoint:this.providerConfig.validateEndpointSyntax(provider.endpoint),apiKey:undefined as string|undefined,credentialSource:'none' as const};const config:RunConfig={scenarioId,seed:input.seed??scenario.defaultSeed,mode,mockProfile,rosterSize:scenario.delegations.length,...(mockScripting?{mockScripting}:{}),provider:{id:provider.id??'opencode-go-v1',endpoint:profile.endpoint,credentialSource:profile.credentialSource,...(provider.credentialProfileId?{credentialProfileId:provider.credentialProfileId}:{}),model:provider.model??input.model??defaults.model,reasoningEffort:provider.reasoningEffort??input.reasoningEffort??defaults.reasoningEffort,timeoutSeconds:provider.timeoutSeconds??defaults.timeoutSeconds,opportunityTimeoutSeconds:provider.opportunityTimeoutSeconds??defaults.opportunityTimeoutSeconds,concurrency:provider.concurrency??defaults.concurrency,maxAttempts:provider.maxAttempts??scenario.runDefaults.providerResilience.maxAttempts,streamingIdleTimeoutSeconds:provider.streamingIdleTimeoutSeconds??scenario.runDefaults.providerResilience.streamingIdleTimeoutSeconds},limits,messaging,diplomacy};if(mode==='provider')await this.providerConfig.ensureProviderProbe(config);const id=`run_${randomUUID().replaceAll('-','')}`;const snapshotId=`snap_${randomUUID().replaceAll('-','')}`;
    // §15.1: the ENTIRE bootstrap — run records, scenario sources + FTS,
    // preparation sessions, initial procedural snapshot, and (when given) the
    // create-run idempotency record — commits in ONE store transaction. No
    // run is visible before that transaction commits.
    const run=this.store.createRun({id,snapshotId,scenario,mode,seed:config.seed,config,countries:scenario.delegations,state:initialState(),documentTemplateIds,...(commandId===undefined?{}:{commandId}),...(lease===undefined?{}:{lease})});
    this.store.preparation.ensureRun(id, limits.preparationGeneratedTokens);
    // §15.2: post-commit — cache the engine and publish the initial status
    // event; a publish failure must NOT remove the durable run.
    this.engines.set(id,this.engineFor(config,profile.apiKey,id));
    try{this.spine.runStatusChanged(id,'created',run.status);}catch{/* §15.2: publish is best-effort after the durable commit. */}
    return run; }
  /** §Phase-6 e2e seam: replace the run's scripted motion plan AFTER the
   * engine was cached (the e2e must seed the document first, then script
   * the presentation with the real document id). Used only by the e2e
   * boot; the engine cache is invalidated so the next advance re-reads
   * the updated config. */
  replaceMockScript(runId: string, motionByRosterPosition: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }>): RunView {
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError('Run not found');
    const config: RunConfig = {
      ...run.config,
      mockScripting: { motionByRosterPosition: Object.fromEntries(Object.entries(motionByRosterPosition).map(([key, value]) => [Number(key), value])) },
    };
    this.store.updateRunConfig(runId, config);
    this.engines.delete(runId);
    return this.store.getRun(runId)!;
  }
  /** §remediation S1: cross-process create-run idempotency — durable
   * reservations are the source of truth; local waiters exist only for
   * duplicates owned by THIS process; foreign duplicates poll with bounded
   * backoff instead of manufacturing an unresolvable waiter. */
  async createRunIdempotent(commandId: string, input: CreateRunInput): Promise<RunView> {
    return this.createIdempotency.create(commandId, input);
  }

  private engineFor(config:RunConfig, explicitApiKey?: string, runId?: string):SimulationEngine {
    if (this.engineFactory) return this.engineFactory(config);
    if (config.mode === 'mock') return new SimulationEngine(this.store, new DeterministicMockAdapter(config.mockProfile, { ...(config.mockScripting ?? {}), ...(process.env.MUN_E2E_HOLD_SEED ? { holdSeed: process.env.MUN_E2E_HOLD_SEED, holdMs: Number(process.env.MUN_E2E_HOLD_MS ?? 3000) } : {}) }), this.spine);
    const fallback = this.providerConfig.createAdapter(config.provider, explicitApiKey);
    if (!runId) return new SimulationEngine(this.store, fallback, this.spine);
    const scenario = this.store.scenario(runId);
    const routes = new Map<string, import('../../providers/src/types.js').ProviderAdapter>();
    const adapters = new Map<string, import('../../providers/src/types.js').ProviderAdapter>();
    for (const delegate of this.store.delegates(runId)) {
      const profile = scenario.delegateProfiles[delegate.rosterPosition - 1];
      const type = scenario.delegationTypes.find((entry) => entry.id === profile?.delegationTypeId);
      if (!type?.providerProfileId) continue;
      let adapter = adapters.get(type.providerProfileId);
      if (!adapter) { adapter = this.providerConfig.createProfileAdapter(type.providerProfileId, config.provider); adapters.set(type.providerProfileId, adapter); }
      routes.set(delegate.id, adapter);
    }
    return new SimulationEngine(this.store, new DelegationRoutingAdapter(fallback, routes), this.spine);
  }
  private engine(run:RunView):SimulationEngine { const cached=this.engines.get(run.id);if(cached)return cached;const engine=this.engineFor(run.config,undefined,run.id);this.engines.set(run.id,engine);return engine; }

  /** Legacy CLI path: run until the next natural boundary (deprecated: use v2 control). */
  async runToPause(runId: string): Promise<RunView> { this.applyControl(runId, 'start_auto', 'boundary'); await this.coordinator.waitForIdle(runId); return this.getRun(runId); }
  /** Legacy CLI path: pause after the current step (deprecated: use v2 control). */
  async requestPause(runId: string): Promise<RunView> { this.applyControl(runId, 'pause_after_step'); return this.getRun(runId); }
  /** Advance one step. The coordinator passes fencing opts (worker owner/epoch + abort signal); the raw path acquires a real ephemeral lease and stays busy-guarded for direct callers. */
  async advanceOneStep(runId: string, opts?: AdvanceOptions): Promise<unknown> {
    const direct = opts === undefined;
    let lease: { owner: string; epoch: number } | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (direct) {
      // §B2: the direct path must be fenced like any worker: busy-guard first
      // (no lease is taken for a request that cannot run), then acquire a
      // real run_control lease and refresh it for the step's duration.
      if (this.busy.has(runId)) throw new ConflictError('The run is resolving another step.', 'run_busy');
      this.busy.add(runId);
      const owner = `test-${randomUUID()}`;
      const acquired = this.leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
      if (!acquired.ok) { this.busy.delete(runId); throw new ConflictError('A worker lease is already held.', 'run_worker_alive'); }
      lease = { owner, epoch: acquired.epoch };
      opts = { workerOwner: owner, workerEpoch: acquired.epoch, signal: new AbortController().signal };
      heartbeat = setInterval(() => { this.control.heartbeat(runId, owner, acquired.epoch, new Date(Date.now() + 30_000).toISOString()); }, 5_000);
    }
    try {
      const run = this.store.getRun(runId); if (!run) throw new NotFoundError('Run not found');
      const result = await this.engine(run).advance(runId, { ...(opts?.workerOwner === undefined ? {} : { workerOwner: opts.workerOwner }), ...(opts?.workerEpoch === undefined ? {} : { workerEpoch: opts.workerEpoch }), ...(opts?.signal === undefined ? {} : { signal: opts.signal }) });
      this.spine.catchUpFrom(runId);
      return result;
    } catch (error) {
      const failure = toExecutionError(error);
      if (failure.kind === 'fenced' || failure.kind === 'cancelled') throw error;
      const failed = this.store.getRun(runId); this.store.failRun(runId, error instanceof Error ? error.message : String(error));
      if (failed && failed.status !== 'failed') this.spine.runStatusChanged(runId, failed.status, 'failed');
      throw error;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (lease) this.leases.release(runId, lease.owner, lease.epoch);
      if (direct) this.busy.delete(runId);
    }
  }
  /** §2/§21.3: resume is RecoveryService-driven; no legacy run-wide staged abandonment. */
  async resumeRun(runId: string): Promise<RunView> {
    this.recovery.recover(runId);
    return this.store.getRun(runId)!;
  }
  getRun(runId:string):RunView{const run=this.store.getRun(runId);if(!run)throw new NotFoundError('Run not found');return run;}

  /** §Phase-7: procedural Chair control — accept a command (idempotent by
   * command id; the chair_commands row and the application-command record
   * commit together). The engine executes it on its next advance. */
  submitChairCommand(runId: string, commandId: string, request: ChairCommandRequest): ChairCommandView {
    return this.engine(this.store.getRun(runId)!).chairCommandService().submit(runId, commandId, request);
  }
  chairCapabilities(runId: string): ChairCapabilities {
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError('Run not found', 'not_found');
    return this.engine(run).chairCommandService().capabilities(runId);
  }
  /** §Phase-7 controller-neutral delegate surface (engine-backed). */
  delegateControlService(runId: string): DelegateControlService {
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError('Run not found', 'not_found');
    return this.engine(run).delegateControlService();
  }
}
