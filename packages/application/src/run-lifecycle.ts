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
import { createHash, randomUUID } from 'node:crypto';
import { loadScenario } from '../../scenario/src/index.js';
import type { HarnessDatabase, CommandReservationLease } from '../../persistence/src/index.js';
import { SimulationEngine, initialState } from './simulation-engine.js';
import { LEASE_LOST_REASON } from './execution.js';
import { DelegationRoutingAdapter, DeterministicMockAdapter } from '../../providers/src/index.js';
import type { ChairCapabilities, ChairCommandRequest, ChairCommandView, MockProfile, RunConfig, RunView } from '../../contracts/src/index.js';
import type { ControlAction, RunExecutionMode } from '../../domain/src/run-control.js';
import type { WorkerLeaseRepository } from '../../ports/src/index.js';
import { TimelineCommandService, type TimelineGuard } from './timeline-command-service.js';
import { ConflictError, NotFoundError } from './errors.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/index.js';
import { CreateRunIdempotency } from './create-run-idempotency.js';
import { toExecutionError } from './execution.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import type { ControlService } from './control-service.js';
import type { RecoveryService } from './recovery-service.js';
import type { RunCoordinator, AdvanceOptions } from './coordinator.js';
import { canonicalProviderId } from '../../providers/src/pi/provider-policy.js';
import { ProviderConfigurationService } from './provider-configuration.js';
import { DelegateControlService } from './delegate-control-service.js';

type ProviderOverride = Partial<RunConfig['provider']> & { /** §audit SEC-01: explicit credential for credentialSource 'explicit_dev' only. Never persisted. */ apiKey?: string };
type LimitOverride = Partial<RunConfig['limits']>;
export type CreateRunInput = { scenarioId: string; seed?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; model?: string; reasoningEffort?: string; provider?:ProviderOverride; limits?:LimitOverride; messaging?:RunConfig['messaging']; diplomacy?:RunConfig['diplomacy']; documentTemplateIds?:Partial<Record<'position_paper'|'working_paper'|'draft_resolution',string>>; /** §Phase-4: deterministic mock scripting for API/CLI runs. */ mockScripting?: RunConfig['mockScripting']; delegateModels?: Record<string,string>; roleModels?: { chair?: string; monitor?: string }; sourceSearch?: RunConfig['sourceSearch'] };

export interface RunLifecycleOptions {
  engineFactory?: (config: RunConfig) => SimulationEngine;
  /** §18: the app-owned extension registry, handed to default engines
   * (undefined = core-only). */
  extensions?: HarnessExtensionRegistry;
  sourceIndex?: import('./source-search/source-index-coordinator.js').SourceIndexService;
  sourceSearch?: import('./source-search/hybrid-source-search.js').HybridSourceSearch;
}

export class RunLifecycleService {
  private readonly engines = new Map<string,SimulationEngine>(); private readonly busy = new Set<string>();
  private readonly createIdempotency: CreateRunIdempotency;
  /** Attached by the composition root once the coordinator exists (§16.1). */
  private coordinator!: RunCoordinator;
  private readonly engineFactory: ((config: RunConfig) => SimulationEngine) | undefined;
  private readonly extensions: HarnessExtensionRegistry | undefined;
  private readonly sourceIndex: import('./source-search/source-index-coordinator.js').SourceIndexService | undefined;
  private readonly sourceSearch: import('./source-search/hybrid-source-search.js').HybridSourceSearch | undefined;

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
    this.extensions = options?.extensions;
    this.sourceIndex = options?.sourceIndex;
    this.sourceSearch = options?.sourceSearch;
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

  async createRun(input: CreateRunInput, commandId?: string, lease?: CommandReservationLease): Promise<RunView> {
    // §15: scenarioId is MANDATORY — no hidden production scenario default.
    if (typeof input.scenarioId !== 'string' || input.scenarioId.trim() === '') {
      throw Object.assign(new Error('A scenarioId is required to create a run.'), { code: 'invalid_request', statusCode: 400 });
    }
    const scenarioId=input.scenarioId;const scenario=loadScenario(this.scenarioRoot,scenarioId);const mode=input.mode??'mock';const mockProfile=input.mockProfile??'happy_path';const provider=input.provider??{};const defaults=this.providerConfig.runtimeSettings().provider;const limits={...scenario.runDefaults.limits,...(input.limits??{})};const messaging={...scenario.runDefaults.messaging,...(input.messaging??{})};const diplomacy={...scenario.runDefaults.diplomacy,...(input.diplomacy??{})};const documentTemplateIds={...scenario.runDefaults.documentTemplateIds,...(input.documentTemplateIds??{})};const scripted=input.mockScripting?.motionByRosterPosition??{};const mockScripting=input.mockScripting?{motionByRosterPosition:Object.fromEntries(Object.entries(scripted).map(([key,value])=>[Number(key),value]))}:undefined;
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
    // Canonicalize provider id (aliases opencode-go-v1->opencode-go, generic-openai->custom-openai)
    const requestedId = provider.id ?? (defaults as unknown as { id: string }).id ?? 'opencode-go';
    const canonicalId = canonicalProviderId(requestedId);
    const effectiveCredentialSource=provider.credentialSource??(canonicalId==='custom-openai'?'none' as const:undefined);
    const profile=mode==='provider'?this.providerConfig.providerProfile(provider.endpoint,effectiveCredentialSource,undefined,provider.credentialProfileId):{endpoint:this.providerConfig.validateEndpointSyntax(provider.endpoint),apiKey:undefined as string|undefined,credentialSource:'none' as const};
    // For custom-openai, snapshot non-secret config at creation time for immutability
    let customProviderSnapshot: RunConfig['provider']['customProvider'] | undefined;
    if (mode==='provider' && canonicalId==='custom-openai') {
      const stored = await this.providerConfig.piRuntime.customProviderConfiguration().catch(()=>undefined);
      if (stored) customProviderSnapshot = { baseUrl: stored.baseUrl, protocol: stored.protocol as unknown as NonNullable<RunConfig['provider']['customProvider']>['protocol'] };
      // fallback to profile endpoint if no stored config
      if (!customProviderSnapshot && profile.endpoint) customProviderSnapshot = { baseUrl: profile.endpoint, protocol: 'openai-completions' as const } as unknown as NonNullable<RunConfig['provider']['customProvider']>;
    }
    // Task 3: merge global model defaults for per-delegate/role models.
    // Global settings may not yet be registered (Task 4) — reading them is best-effort.
    const globalDefault = this.store.setting('model.default')?.value?.trim() || undefined;
    const globalChair = this.store.setting('model.chair')?.value?.trim() || undefined;
    const globalMonitor = this.store.setting('model.monitor')?.value?.trim() || undefined;
    // Generate run id early so delegate ids can be derived deterministically (matches persistence's sha256(id) scheme).
    const id = `run_${randomUUID().replaceAll('-','')}`;
    const snapshotId = `snap_${randomUUID().replaceAll('-','')}`;
    const runHash = createHash('sha256').update(id).digest('hex').slice(0,24);
    const normalizeDelegateModels = (raw: Record<string,string> | undefined): Record<string,string> | undefined => {
      if (!raw || Object.keys(raw).length === 0) return undefined;
      const out: Record<string,string> = {};
      const byCountry = new Map<string, number>();
      scenario.delegations.forEach((c, idx) => byCountry.set(c.toLowerCase(), idx));
      for (const [k, v] of Object.entries(raw)) {
        const model = v?.trim();
        if (!model) continue;
        if (k.startsWith('del_')) { out[k] = model; continue; }
        const idxFromCountry = byCountry.get(k.toLowerCase());
        if (idxFromCountry !== undefined) {
          const delegateId = `del_${runHash}_${String(idxFromCountry+1).padStart(4,'0')}`;
          out[delegateId] = model; continue;
        }
        const asIdx = Number(k);
        if (!Number.isNaN(asIdx) && asIdx >=1 && asIdx <= scenario.delegations.length) {
          const delegateId = `del_${runHash}_${String(asIdx).padStart(4,'0')}`;
          out[delegateId] = model; continue;
        }
        out[k] = model;
      }
      return Object.keys(out).length ? out : undefined;
    };
    const baseDelegateModels = globalDefault ? Object.fromEntries(scenario.delegations.map((_, idx) => [`del_${runHash}_${String(idx+1).padStart(4,'0')}`, globalDefault])) : undefined;
    const normalizedInputDelegates = normalizeDelegateModels(input.delegateModels);
    let effectiveDelegateModels: Record<string,string> | undefined;
    if (baseDelegateModels || normalizedInputDelegates) {
      effectiveDelegateModels = { ...(baseDelegateModels ?? {}), ...(normalizedInputDelegates ?? {}) };
    }
    let effectiveRoleModels: { chair?: string; monitor?: string } | undefined;
    const baseRole: { chair?: string; monitor?: string } = {};
    if (globalChair) baseRole.chair = globalChair;
    if (globalMonitor) baseRole.monitor = globalMonitor;
    if (input.roleModels !== undefined) {
      const hasChair = typeof input.roleModels.chair === 'string' && input.roleModels.chair.trim() !== '';
      const hasMonitor = typeof input.roleModels.monitor === 'string' && input.roleModels.monitor.trim() !== '';
      const inputRole: { chair?: string; monitor?: string } = {};
      if (hasChair) inputRole.chair = input.roleModels.chair!.trim();
      if (hasMonitor) inputRole.monitor = input.roleModels.monitor!.trim();
      // Merge base and input; input takes precedence for provided keys; empty object keeps base
      if (Object.keys(input.roleModels).length === 0) {
        effectiveRoleModels = Object.keys(baseRole).length ? baseRole : undefined;
      } else {
        const merged = { ...baseRole, ...inputRole };
        // if input explicitly set a key to undefined/empty, we should not keep base for that key? But our trimming already handled
        effectiveRoleModels = Object.keys(merged).length ? merged : undefined;
      }
    } else if (Object.keys(baseRole).length) {
      effectiveRoleModels = baseRole;
    }
    const sourceSearch = this.sourceSearchConfig(input, scenario);
    const config:RunConfig={scenarioId,seed:input.seed??scenario.defaultSeed,mode,mockProfile,rosterSize:scenario.delegations.length,sourceSearch,...(mockScripting?{mockScripting}:{}),...(effectiveDelegateModels ? { delegateModels: effectiveDelegateModels } : {}),...(effectiveRoleModels ? { roleModels: effectiveRoleModels } : {}),provider:{id:canonicalId,endpoint:profile.endpoint,credentialSource:profile.credentialSource,...(provider.credentialProfileId?{credentialProfileId:provider.credentialProfileId}:{}),...(customProviderSnapshot?{customProvider: customProviderSnapshot}:{}),model:provider.model??input.model??defaults.model,reasoningEffort:provider.reasoningEffort??input.reasoningEffort??defaults.reasoningEffort,timeoutSeconds:provider.timeoutSeconds??defaults.timeoutSeconds,opportunityTimeoutSeconds:provider.opportunityTimeoutSeconds??defaults.opportunityTimeoutSeconds,concurrency:provider.concurrency??defaults.concurrency,maxAttempts:provider.maxAttempts??scenario.runDefaults.providerResilience.maxAttempts,streamingIdleTimeoutSeconds:provider.streamingIdleTimeoutSeconds??scenario.runDefaults.providerResilience.streamingIdleTimeoutSeconds},limits,messaging,diplomacy};if(mode==='provider'){await this.providerConfig.ensureProviderProbe(config);const profileIds=new Set<string>();for(const delegateProfile of scenario.delegateProfiles){const type=scenario.delegationTypes.find((entry)=>entry.id===delegateProfile?.delegationTypeId);if(type?.providerProfileId)profileIds.add(type.providerProfileId);}for(const profileId of profileIds)this.providerConfig.createProfileAdapter(profileId,config.provider);}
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

  private sourceSearchConfig(input: CreateRunInput, scenario: import('../../scenario/src/index.js').Scenario): import('../../contracts/src/index.js').SourceSearchRunConfig {
    const requested = input.sourceSearch ?? { mode: 'lexical_only' as const };
    if (requested.mode === 'lexical_only') return requested;
    if (!this.sourceIndex) return requested;
    if (requested.modelFingerprint !== this.sourceIndex.model.fingerprint) {
      throw new ConflictError('The requested embedding model does not match the active bundled model.', 'semantic_model_mismatch');
    }
    const status = this.sourceIndex.statusForScenario(scenario);
    if (status.state !== 'ready') {
      throw new ConflictError('The scenario source index is not ready. Index it first or start with lexical-only search.', 'semantic_index_incomplete');
    }
    return requested;
  }

  private engineFor(config:RunConfig, explicitApiKey?: string, runId?: string):SimulationEngine {
    if (this.engineFactory) return this.engineFactory(config);
    if (config.mode === 'mock') return new SimulationEngine(this.store, new DeterministicMockAdapter(config.mockProfile, { ...(config.mockScripting ?? {}), ...(process.env.MUN_E2E_HOLD_SEED ? { holdSeed: process.env.MUN_E2E_HOLD_SEED, holdMs: Number(process.env.MUN_E2E_HOLD_MS ?? 3000) } : {}) }), this.spine, undefined, this.extensions, this.providerConfig, this.sourceSearch);
    const fallback = this.providerConfig.createAdapter(config.provider, explicitApiKey);
    if (!runId) return new SimulationEngine(this.store, fallback, this.spine, undefined, this.extensions, this.providerConfig, this.sourceSearch);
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
    return new SimulationEngine(this.store, new DelegationRoutingAdapter(fallback, routes), this.spine, undefined, this.extensions, this.providerConfig, this.sourceSearch);
  }
  private engine(run:RunView):SimulationEngine { const cached=this.engines.get(run.id);if(cached)return cached;const engine=this.engineFor(run.config,undefined,run.id);this.engines.set(run.id,engine);return engine; }

  // §remediation §16: the review gate opens when every delegate is settled
  // (prepared, budget-exhausted, validation-flagged, blocked, paused,
  // coverage-met, or accepted); the automation approval mirrors the
  // operator's review decisions: settled-but-not-ready delegates are
  // marked `accepted_incomplete` (the same status change the operator's
  // accept_incomplete command performs) and then the same durable
  // `continue` intervention is queued. A delegate that is still working or
  // not started keeps the gate closed.
  private preparationSettleAndClear(runId: string): boolean {
    const overview = this.store.preparation.overview(runId);
    const settled = new Set(['ready', 'incomplete_budget_exhausted', 'accepted_incomplete', 'validation_flagged', 'blocked_provider', 'paused', 'coverage_met', 'prepared']);
    const notReady = overview.delegates.filter((delegate) => delegate.status !== 'ready' && delegate.status !== 'accepted_incomplete');
    if (notReady.some((delegate) => !settled.has(delegate.status))) return false;
    for (const delegate of notReady) this.store.preparation.setDelegateStatus(runId, delegate.delegateId, 'accepted_incomplete', null);
    return true;
  }

  /** Legacy CLI path: run until the next natural boundary (deprecated: use v2 control). */
  async runToPause(runId: string): Promise<RunView> {
    // §remediation §16: the automation path drives the run until it pauses
    // or completes. Two holds are operator decisions in the interactive
    // UI; automation (CLI smoke/verify, tests) resolves them explicitly
    // with the SAME durable commands the operator UI queues — the review
    // approval (kind 'continue') and the between-session Journey
    // continue/complete — never with `resume`. When the review hold is not
    // approvable (working/not-started delegates), the gate stays closed
    // and the run returns paused at preparation_review for the caller.
    // Every other pause is a genuine boundary and stops the loop.
    let guard = 0;
    for (;;) {
      // §remediation: a completed run (e.g. the Journey `complete` command
      // from the previous loop iteration) returns immediately — control
      // actions reject completed runs.
      if (this.getRun(runId).status === 'completed') return this.getRun(runId);
      this.applyControl(runId, 'start_auto', 'boundary');
      await this.coordinator.waitForIdle(runId);
      const run = this.getRun(runId);
      if (run.status !== 'paused') return run;
      if (run.phase === 'preparation_review') {
        if (!this.preparationSettleAndClear(runId)) return run;
        // Idempotent per (run, kind): one pending approval at a time.
        this.store.preparation.queueIntervention({ runId, delegateId: null, kind: 'continue', commandId: `runToPause-approve-${randomUUID()}` });
      } else if (run.phase === 'session_hold') {
        this.resolveSessionHold(runId, run);
      } else {
        return run;
      }
      if (++guard > 40) throw new Error('runToPause did not clear the automatable holds.');
    }
  }

  /** §remediation §16: resolve the between-session Journey hold with the
   * same durable TimelineCommandService command the operator Journey UI
   * queues — `continue` into the next scheduled session, or `complete`
   * after the last session. The guard is taken from the freshly committed
   * state (the hold commit is the current head). */
  private resolveSessionHold(runId: string, run: RunView): void {
    const state = this.store.state(runId) as { scheduleCursor?: number; scheduledSession?: { instanceId: string | null } | null };
    const schedule = this.store.scenario(runId).conferenceSchedule.sessions;
    const timeline = new TimelineCommandService(this.store);
    const guard: TimelineGuard = {
      expectedStepSeq: run.stepSeq,
      expectedPhase: run.phase,
      expectedActiveBranchId: run.activeBranchId ?? '',
      expectedScheduledSessionInstanceId: state.scheduledSession?.instanceId ?? null,
    };
    if ((state.scheduleCursor ?? 0) >= schedule.length) timeline.complete(runId, guard);
    else timeline.continue(runId, guard);
  }
  /** Legacy CLI path: pause after the current step (deprecated: use v2 control). */
  async requestPause(runId: string): Promise<RunView> { this.applyControl(runId, 'pause_after_step'); return this.getRun(runId); }
  /** Advance one step. The coordinator passes fencing opts (worker owner/epoch + abort signal); the raw path acquires a real ephemeral lease and stays busy-guarded for direct callers. The DIRECT path (automation: CLI smoke/verify, tests) additionally resolves the automatable operator holds — preparation review approval, the "Open conference" reset, and the between-session Journey hold — within the same call, so a loop of advance_one_step calls drives a run to completion exactly like the pre-observatory drivers did. The coordinator path never resolves holds itself: boundary-mode pausing (where runToPause stops) is decided by the coordinator loop, and the operator UI approves through its own commands. */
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
      const localSignal = new AbortController();
      opts = { workerOwner: owner, workerEpoch: acquired.epoch, signal: localSignal.signal };
      heartbeat = setInterval(() => {
        // §10.2: never ignore a failed heartbeat — the lease was lost to
        // another worker; abort the local signal so the attempt stops.
        const beat = this.control.heartbeat(runId, owner, acquired.epoch, new Date(Date.now() + 30_000).toISOString());
        if (!beat.ok) { if (heartbeat) clearInterval(heartbeat); if (!localSignal.signal.aborted) localSignal.abort(LEASE_LOST_REASON); }
      }, 5_000);
    }
    try {
      let levels = 0;
      let finished = false;
      // §remediation §16: with the conference-schedule machinery every session
      // ends in a Journey hold; the automation budget must cover the review
      // gate plus each scheduled session (reset + motion window + hold).
      const holdBudget = 6 + (this.store.scenario(runId)?.conferenceSchedule?.sessions?.length ?? 0) * 3;
      for (;;) {
        const run = this.store.getRun(runId); if (!run) throw new NotFoundError('Run not found');
        if (run.status === 'completed') return run;
        // §remediation §16: resolve the preparation-review hold explicitly
        // with the SAME durable intervention the operator UI queues on
        // approve_review (kind 'continue'), never `resume`. When delegates
        // remain unresolved the gate stays closed and the step surfaces the
        // operator-decision error visibly. The queue is idempotent per
        // (run, kind): one pending approval at a time — a stale queued
        // approval must never resolve a LATER review after a rollback
        // forks a fresh branch.
        if (run.phase === 'preparation_review') {
          if (this.preparationSettleAndClear(runId)) {
            this.store.preparation.queueIntervention({ runId, delegateId: null, kind: 'continue', commandId: `advanceOneStep-approve-${randomUUID()}` });
          }
        }
        const result = await this.engine(run).advance(runId, { ...(opts?.workerOwner === undefined ? {} : { workerOwner: opts.workerOwner }), ...(opts?.workerEpoch === undefined ? {} : { workerEpoch: opts.workerEpoch }), ...(opts?.signal === undefined ? {} : { signal: opts.signal }) });
        this.spine.catchUpFrom(runId);
        if (!direct) return result;
        const after = this.store.getRun(runId);
        if (after && after.status === 'paused' && levels < holdBudget) {
          const resumeAutomation = after.phase === 'preparation_review'
            ? (() => {
                if (!this.preparationSettleAndClear(runId)) return false;
                levels += 1;
                return true;
              })()
            // The "Open conference" hold spans two commits: the review
            // approval lands at conference_reset paused, and the reset step
            // lands at motion_window paused. Both are automatable; the reset
            // continuation is keyed to its step type so a genuine
            // motion_window pause (e.g. a deferred human-controlled
            // opportunity) is never auto-driven.
            : (after.phase === 'conference_reset' || this.store.lastStepType(runId) === 'conference.reset_completed')
              ? (levels += 1, true)
              // §remediation §16: the between-session Journey hold is resolved
              // with the SAME durable TimelineCommandService commands the
              // operator Journey UI queues — `continue` into the next
              // scheduled session, or `complete` after the last session — with
              // the guard taken from the freshly committed state (no staleness:
              // the hold commit is the current head). `complete` lands the run
              // in run_complete/completed, so the loop returns the completed
              // view instead of advancing again.
              : after.phase === 'session_hold' && (() => {
                levels += 1;
                const state = this.store.state(runId) as { scheduleCursor?: number; scheduledSession?: { instanceId: string | null } | null };
                const schedule = this.store.scenario(runId).conferenceSchedule.sessions;
                const timeline = new TimelineCommandService(this.store);
                const guard: TimelineGuard = {
                  expectedStepSeq: after.stepSeq,
                  expectedPhase: after.phase,
                  expectedActiveBranchId: after.activeBranchId ?? '',
                  expectedScheduledSessionInstanceId: state.scheduledSession?.instanceId ?? null,
                };
                if ((state.scheduleCursor ?? 0) >= schedule.length) {
                  timeline.complete(runId, guard);
                  finished = true;
                } else {
                  timeline.continue(runId, guard);
                }
                return true;
              })();
          if (resumeAutomation) {
            if (finished) return this.store.getRun(runId);
            // §16: the hold commits preserve the paused status; the next
            // continuation advance must run as a running step or every
            // subsequent commit stays paused.
            this.store.markRunRunning(runId);
            continue;
          }
        }
        return result;
      }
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
  async recoverRun(runId: string): Promise<RunView> {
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
