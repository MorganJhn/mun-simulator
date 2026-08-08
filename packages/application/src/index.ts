import { createHash, randomUUID } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { activityView, attemptView, contextView, invocationView, randomDrawView, runtimeEventView, stepView } from './view-models.js';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { loadScenario } from '../../scenario/src/index.js';
import { HarnessDatabase, SqliteDocumentRepository, SqliteRunControlRepository, SqliteRuntimeEventStore, SqliteStreamMomentRepository, SqliteTraceRepository, SqliteWorkerLeaseRepository, encodeMomentCursor, type MomentCursor, type CommitEffects, type CreateReservationLease } from '../../persistence/src/index.js';
import { executeFencedSystemCommit } from './fenced-commit.js';
import { SimulationEngine, initialState } from '../../engine/src/index.js';
import { DeterministicMockAdapter, OpenCodeGoAdapter } from '../../providers/src/index.js';
import { isApprovedCredentialOrigin, normalizeProviderOrigin, resolveProviderProfile, type ProviderCredentialSource, type ResolvedProviderProfile } from '../../providers/src/origin-policy.js';
import { DocumentService, type ProposedDocumentCommit } from './document-service.js';
import { positionPaperReplaceOperations } from '../../domain/src/document-operations.js';
import type { ChairCapabilities, ChairCommandRequest, ChairCommandView, DelegateActionSubmission, DelegateControlAssignment, DelegateControllerType, MockProfile, RunConfig, RunView } from '../../contracts/src/index.js';
import { DelegateControlService, type DelegateMessageInput, type ParticipationWindowView } from './delegate-control-service.js';
import { createExports } from '../../export/src/index.js';
import { parseRunTraces, type InvocationTrace } from '../../traces/src/index.js';
import { RuntimeEventService } from './runtime-event-service.js';
import { CommitteeStreamProjector } from './stream-projector.js';
import { buildLiveUpdate, type LiveUpdateEnvelope } from './live-update.js';
import { SqlitePollingPublisher } from './polling-publisher.js';
import { SqliteRuntimeDeliveryBroker, type RuntimeDeliveryBroker } from './runtime-delivery-broker.js';
import { StreamQueryService } from './stream-query-service.js';
import {ConflictError, ForbiddenError, NotFoundError, ValidationError} from './errors.js';
import { CreateRunIdempotency } from './create-run-idempotency.js';
import type { MUNView } from './visibility.js';
import type { CommitteeDocumentRevisionView, CommitteeDocumentView } from '../../domain/src/documents.js';
import { ControlService } from './control-service.js';
import { RecoveryService } from './recovery-service.js';
import { toExecutionError } from './execution.js';
import { RunCoordinator, type AdvanceOptions } from './coordinator.js';
import { SubstreamService } from './substream-service.js';
export { SubstreamService };
export { CreateRunIdempotency };
export type {
  SubstreamAction,
  SubstreamActionBody,
  SubstreamBudget,
  SubstreamDetail,
  SubstreamDocument,
  SubstreamMember,
  SubstreamMessage,
  SubstreamOpportunity,
  SubstreamSession,
  SubstreamSubmissionBody,
  SubstreamSummary,
} from './substream-service.js';
export { buildLiveUpdate, signalsFor, LIVE_SIGNALS } from './live-update.js';
export type { LiveSignal, LiveUpdateEnvelope } from './live-update.js';
import type { WorkerLeaseRepository } from '../../ports/src/index.js';
import type { ControlAction, RunBlockingState, RunControlView, RunExecutionMode } from '../../domain/src/run-control.js';
import type { StreamMoment } from '../../domain/src/stream-moment.js';

/** §10.2: incremental stream feed paged by runtime-event sequence.
 * Each update is the canonical LiveUpdateEnvelope — one durable sequence,
 * one envelope, shared with the SSE /live edge. */
export interface StreamUpdatePage {
  runId: string;
  after: number;
  latestStreamSeq: number;
  updates: LiveUpdateEnvelope[];
  nextAfter: number;
  hasMore: boolean;
}

/** §corrective F2: one keyset-addressed page of the materialized stream. */
export interface StreamSnapshotPage {
  runId: string;
  moments: StreamMoment[];
  latestStreamSeq: number;
  olderCursor: string | null;
  newerCursor: string | null;
  hasEarlier: boolean;
  /** Display metadata only; never a pagination anchor. */
  total: number;
}

const cursorOf = (moment: StreamMoment): MomentCursor => ({ firstStreamSeq: moment.firstStreamSeq, id: moment.id });

export class HarnessApplication {
  private readonly engines = new Map<string,SimulationEngine>(); private readonly busy = new Set<string>();
  readonly events = new EventEmitter();
  /** Durable runtime event spine: append + in-process fanout (§10). */
  readonly spine: RuntimeEventService;
  /** §2: transactional recovery decisions (live-worker reject, dead-worker abandon, failed-run pause). */
  readonly recovery: RecoveryService;
  /** Materialized stream moments (§11). */
  readonly projector: CommitteeStreamProjector;
  /** §11: SQLite-polling cross-process live delivery (tail discovery). */
  readonly pollingPublisher: SqlitePollingPublisher;
  /** §8: the ONE process-local ordered delivery owner (cursor + fanout).
   * SSE subscribes to deliveries here; it never re-projects the live edge. */
  readonly liveDeliveries: RuntimeDeliveryBroker;
  /** §9.5: the ONLY read-path entry to stream projection — routes never
   * decide projection mutation behavior themselves. */
  readonly streamQuery: StreamQueryService;
  /** §audit PERF-05: explicit live-subscription (SSE clients keep their run
   * polled even after it completes). */
  subscribeLive(runId: string): void { this.pollingPublisher.subscribe(runId); }
  unsubscribeLive(runId: string): void { this.pollingPublisher.unsubscribe(runId); }
  /** §16.4: short-transaction control intent. */
  readonly control: ControlService;
  /** §16.1: per-run execution loops with worker fencing. */
  readonly coordinator: RunCoordinator;
  /** § Phase 3: committee document service (repository-mediated writes). */
  readonly documents: DocumentService;
  /** Fencing-token worker leases on run_control (§16.2). */
  readonly leases: WorkerLeaseRepository;
  private readonly engineFactory: ((config: RunConfig) => SimulationEngine) | undefined;
  constructor(readonly store: HarnessDatabase, private readonly scenarioRoot: string, private readonly exportRoot: string, delivery?: RuntimeDeliveryBroker, options?: { engineFactory?: (config: RunConfig) => SimulationEngine; pollIntervalMs?: number }) {
    // §11/§8: cross-process live delivery — the broker owns the delivery
    // cursor, projection application for delivery, and ordered fanout; the
    // polling service only discovers durable tails for active/subscribed
    // runs and asks the broker to catch them up.
    const eventStore = new SqliteRuntimeEventStore(store.db);
    this.liveDeliveries = delivery ?? new SqliteRuntimeDeliveryBroker(eventStore);
    this.spine = new RuntimeEventService(eventStore, this.liveDeliveries);
    this.projector = new CommitteeStreamProjector(store, this.spine);
    this.liveDeliveries.attachProjector?.(this.projector);
    this.streamQuery = new StreamQueryService(store, this.spine, this.projector);
    this.pollingPublisher = new SqlitePollingPublisher({
      broker: this.liveDeliveries,
      // §audit PERF-05: only executing runs are polled by default; completed
      // runs with live subscribers stay via explicit subscribe().
      listActiveRunIds: () => store.activeRunIds(),
      ...(options?.pollIntervalMs === undefined ? {} : { intervalMs: options.pollIntervalMs }),
    });
    this.pollingPublisher.start();
    this.leases = new SqliteWorkerLeaseRepository(store.db);
    this.recovery = new RecoveryService(store, this.spine, new SqliteRunControlRepository(store.db));
    this.control = new ControlService(store, this.spine, new SqliteRunControlRepository(store.db), this.recovery);
    this.engineFactory = options?.engineFactory;
    this.documents = new DocumentService(store, new SqliteDocumentRepository(store.db));
    this.createIdempotency = new CreateRunIdempotency(store, (input, lease) => this.createRun(input as CreateRunInput, lease.commandId, lease));
    this.coordinator = new RunCoordinator(store, this.control, this.leases, (runId, opts) => this.advanceOneStep(runId, opts));
  }
  /** §corrective F3: dispose the polling publisher BEFORE the database
   * closes — a poll against a closed store would otherwise trip the poll
   * error guard at teardown. The coordinator's per-run loops are
   * transactional and idempotent, so no extra drain is required here. */
  close(): void {
    this.pollingPublisher.stop();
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
  /** §audit CTRL-02: the authoritative blocking state. An open window with
   * an open opportunity for a human/assisted-controlled delegate who has
   * not responded means the run is waiting on delegate input — regardless
   * of the window's settlement policy. */
  blockingStateFor(runId: string): RunBlockingState {
    const windows = this.store.participationWindowRows(runId, 'open');
    if (windows.length === 0) return { kind: 'none' };
    const windowIds = windows.map((window) => String(window.id));
    // §corrective S9 (§11.2/§11.3): ONLY consumed responses for the OPEN
    // windows and ONLY open room opportunities for those windows — never a
    // full submission/history scan of the run.
    const responded = this.store.consumedResponderSets(runId, windowIds);
    const outstanding = this.store.openRoomOpportunityResponders(runId, windowIds);
    const waitingFor = (window: Record<string, unknown>): string[] => {
      const byWindow = new Set<string>(outstanding.get(String(window.id)) ?? []);
      let required: string[] = [];
      try { required = JSON.parse(String(window.required_delegate_ids ?? '[]')) as string[]; } catch { required = []; }
      for (const delegateId of required) byWindow.add(delegateId);
      const done = responded.get(String(window.id)) ?? new Set<string>();
      const candidates = [...byWindow].filter((delegateId) => !done.has(delegateId));
      if (candidates.length === 0) return [];
      // §corrective S9 (§11.4): controller types load ONCE per call — no
      // per-delegate service construction in the predicate.
      const controllers = this.store.effectiveControllers(runId, candidates);
      return candidates.filter((delegateId) => (controllers.get(delegateId) ?? 'agent') !== 'agent');
    };
    for (const window of windows) {
      const waiting = waitingFor(window);
      if (waiting.length === 0) continue;
      // The deferred attempt is abandoned at deferral; its row is the
      // durable anchor (intended step = the window's opening step + 1).
      const stepSeq = this.store.openedStepSeq(String(window.opened_step_id ?? ''));
      const attemptRow = stepSeq === undefined
        ? undefined
        : this.store.latestAbandonedAttempt(runId, stepSeq + 1);
      return {
        kind: 'awaiting_delegate_input',
        attemptId: attemptRow?.id ?? null,
        windowId: String(window.id),
        delegateIds: waiting,
        actionKind: String(window.kind),
      };
    }
    return { kind: 'none' };
  }

  /** Current persistent control view (§16). */
  /** §audit CTRL-04 (§14): the boundary predicate used by boundary-mode
   * execution — exposed for tests and diagnostics. */
  isNaturalBoundaryFor(runId: string): boolean {
    return this.control.isNaturalBoundary(runId);
  }
  controlView(runId: string): RunControlView {
    const control = this.control.view(runId);
    if (!control) throw new NotFoundError('Run not found');
    // §audit CTRL-02 (§12): the blocking state is derived from the
    // authoritative deferred-execution predicate, never from
    // settlementPolicy === 'all_required'.
    const blockingState = this.blockingStateFor(runId);
    return { ...control, blockingReason: blockingState.kind === 'awaiting_delegate_input' ? 'awaiting_delegate_input' : null, blockingState };
  }
  async createRun(input: CreateRunInput, commandId?: string, lease?: CreateReservationLease): Promise<RunView> { const scenarioId=input.scenarioId??'paros-2024';const scenario=loadScenario(this.scenarioRoot,scenarioId);const mode=input.mode??'mock';const mockProfile=input.mockProfile??'happy_path';const provider=input.provider??{};const defaults=this.runtimeSettings().provider;const limits=input.limits??{};const scripted=input.mockScripting?.motionByRosterPosition??{};const mockScripting=input.mockScripting?{motionByRosterPosition:Object.fromEntries(Object.entries(scripted).map(([key,value])=>[Number(key),value]))}:undefined;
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
    const profile=mode==='provider'?this.providerProfile(provider.endpoint,provider.credentialSource,undefined,provider.credentialProfileId):{endpoint:this.validateEndpointSyntax(provider.endpoint),apiKey:undefined as string|undefined,credentialSource:'none' as const};const config:RunConfig={scenarioId,seed:input.seed??scenario.defaultSeed,mode,mockProfile,rosterSize:scenario.delegations.length,...(mockScripting?{mockScripting}:{}),provider:{endpoint:profile.endpoint,credentialSource:profile.credentialSource,...(provider.credentialProfileId?{credentialProfileId:provider.credentialProfileId}:{}),model:provider.model??input.model??defaults.model,reasoningEffort:provider.reasoningEffort??input.reasoningEffort??defaults.reasoningEffort,timeoutSeconds:provider.timeoutSeconds??defaults.timeoutSeconds,opportunityTimeoutSeconds:provider.opportunityTimeoutSeconds??defaults.opportunityTimeoutSeconds,concurrency:provider.concurrency??defaults.concurrency},limits:{preparationContinuations:limits.preparationContinuations??16,sourceReads:limits.sourceReads??12,bankCodePoints:limits.bankCodePoints??16000,notebookCodePoints:limits.notebookCodePoints??8000,conferenceContinuations:limits.conferenceContinuations??8,speechRate:limits.speechRate??130}};if(mode==='provider')await this.ensureProviderProbe(config);const id=`run_${randomUUID().replaceAll('-','')}`;const snapshotId=`snap_${randomUUID().replaceAll('-','')}`;
    // §15.1: the ENTIRE bootstrap — run records, scenario sources + FTS,
    // preparation sessions, initial procedural snapshot, and (when given) the
    // create-run idempotency record — commits in ONE store transaction. No
    // run is visible before that transaction commits.
    const run=this.store.createRun({id,snapshotId,scenario,mode,seed:config.seed,config,countries:scenario.delegations,state:initialState(),...(commandId===undefined?{}:{commandId}),...(lease===undefined?{}:{lease})});
    // §15.2: post-commit — cache the engine and publish the initial status
    // event; a publish failure must NOT remove the durable run.
    this.engines.set(id,this.engineFor(config,profile.apiKey));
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
  private readonly createIdempotency: CreateRunIdempotency;
  async createRunIdempotent(commandId: string, input: CreateRunInput): Promise<RunView> {
    return this.createIdempotency.create(commandId, input);
  }
  /** §audit SEC-01: protocol/parseability check for display and mock-mode
   * endpoints (mock mode never sends a credential). Provider-mode
   * credentials go through resolveProviderProfile (origin allowlist). */
  private validateEndpointSyntax(endpoint?: string): string {
    const raw = endpoint ?? process.env.MUN_PROVIDER_ENDPOINT ?? 'https://opencode.ai/zen/go/v1';
    const normalized = raw.replace(/\/+$/, '');
    try {
      normalizeProviderOrigin(normalized);
    } catch (error) {
      throw error instanceof ValidationError ? error : new ValidationError(error instanceof Error ? error.message : 'Invalid provider endpoint.', 'invalid_request');
    }
    return normalized;
  }
  /** Resolve the effective provider profile (credential binding policy) for
   * provider-mode endpoints. Never throws for mock mode. */
  private providerProfile(endpoint: string | undefined, credentialSource: ProviderCredentialSource | undefined, apiKey: string | undefined, credentialProfileId?: string): ResolvedProviderProfile {
    return resolveProviderProfile({ endpoint, credentialSource, apiKey, credentialProfileId });
  }
  runtimeSettings(): {provider:{id:'opencode-go-v1';apiKeyConfigured:boolean;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};runtime:{host:string;port:number}} { const configuredConcurrency=Number(process.env.MUN_PROVIDER_CONCURRENCY??5);const concurrency=Number.isInteger(configuredConcurrency)&&configuredConcurrency>=1&&configuredConcurrency<=50?configuredConcurrency:5;const configuredPort=Number(process.env.MUN_PORT??4310);const port=Number.isInteger(configuredPort)&&configuredPort>=1&&configuredPort<=65535?configuredPort:4310;const endpoint=this.validateEndpointSyntax();return {provider:{id:'opencode-go-v1',apiKeyConfigured:Boolean(process.env.OPENCODE_GO_API_KEY?.trim())&&isApprovedCredentialOrigin(endpoint),endpoint,model:'deepseek-v4-flash',reasoningEffort:'high',timeoutSeconds:120,opportunityTimeoutSeconds:480,concurrency},runtime:{host:process.env.MUN_HOST??'127.0.0.1',port}};}
  private engineFor(config:RunConfig, explicitApiKey?: string):SimulationEngine { if (this.engineFactory) return this.engineFactory(config); const provider=config.mode==='mock'?new DeterministicMockAdapter(config.mockProfile, { ...(config.mockScripting ?? {}), ...(process.env.MUN_E2E_HOLD_SEED ? { holdSeed: process.env.MUN_E2E_HOLD_SEED, holdMs: Number(process.env.MUN_E2E_HOLD_MS ?? 3000) } : {}) }):new OpenCodeGoAdapter(this.providerProfile(config.provider.endpoint, config.provider.credentialSource, explicitApiKey, config.provider.credentialProfileId).apiKey??explicitApiKey,config.provider.endpoint,config.provider.model);return new SimulationEngine(this.store,provider,this.spine); }
  private engine(run:RunView):SimulationEngine { const cached=this.engines.get(run.id);if(cached)return cached;const engine=this.engineFor(run.config);this.engines.set(run.id,engine);return engine; }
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
  listScenarios():Array<{id:string;name:string;committee:string;agenda:string;delegates:number}>{return readdirSync(this.scenarioRoot,{withFileTypes:true}).filter((entry)=>entry.isDirectory()).map((entry)=>loadScenario(this.scenarioRoot,entry.name)).sort((left,right)=>left.id.localeCompare(right.id)).map((scenario)=>({id:scenario.id,name:scenario.name,committee:scenario.committee,agenda:scenario.agenda,delegates:scenario.delegations.length}));}
  integrity(runId:string):ReturnType<HarnessDatabase['integrity']>{return this.store.integrity(runId,this.exportRoot);}
  /** §audit PERF-09: cheap per-run health for interactive surfaces. */
  fastHealth(runId:string):ReturnType<HarnessDatabase['fastHealth']>{return this.store.fastHealth(runId);}
  createExports(runId:string,outputRoot=this.exportRoot,audience: 'public' | 'operator_audit' = 'operator_audit'):ReturnType<typeof createExports>{return createExports(this.store,runId,outputRoot,audience);}
  listExports(runId: string, audience?: 'public' | 'operator_audit' | 'delegate_private'): unknown[] { return this.store.listExports(runId, audience); }
  readExport(runId:string,artifact:string):Buffer{const root=resolve(this.exportRoot);const directory=resolve(root,runId);const target=resolve(directory,artifact);const path=relative(directory,target);if(path.startsWith('..')||path.includes(`..${String.fromCharCode(47)}`))throw new Error('Unsafe export path');if(!existsSync(target))throw new NotFoundError('Export not found');const actualRoot=realpathSync(root);const actualTarget=realpathSync(target);if(relative(actualRoot,actualTarget).startsWith('..'))throw new Error('Unsafe export path');return readFileSync(actualTarget);}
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
  // §Phase-7 controller-neutral delegate surface.
  delegateControl(runId: string): DelegateControlService {
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError('Run not found', 'not_found');
    return this.engine(run).delegateControlService();
  }
  /** §remediation: authoritative delegate grants for a principal (server-side
   * grant derivation — a request header can never supply grants). */
  delegateGrantsFor(principalId: string): import('./visibility.js').DelegateGrant[] {
    return this.delegateControlServiceGrants(principalId);
  }
  private delegateControlServiceGrants(principalId: string): import('./visibility.js').DelegateGrant[] {
    return new DelegateControlService(this.store, { currentStepId: (runId) => this.store.latestCommittedStepId(runId) }).delegateGrantsFor(principalId);
  }
  assignDelegateController(runId: string, delegateId: string, controllerType: DelegateControllerType, principalId?: string): DelegateControlAssignment {
    return this.delegateControl(runId).assignController(runId, delegateId, controllerType, principalId ?? null);
  }
  /** §audit CTRL-01 (§11): atomic controller transition (end current, insert
   * next, exactly-one-effective invariant, history preserved). Returns null
   * when the delegate is already agent-controlled (no-op). */
  changeDelegateController(runId: string, delegateId: string, controllerType: DelegateControllerType, expectedStepSeq: number, principalId?: string): DelegateControlAssignment | null {
    return this.delegateControl(runId).changeDelegateController({ runId, delegateId, controllerType, expectedStepSeq, principalId: principalId ?? null });
  }
  listControllerAssignments(runId: string): Array<Record<string, unknown>> { return this.delegateControl(runId).controlAssignmentRows(runId); }
  listParticipationWindows(runId: string, status?: string): ParticipationWindowView[] { return this.delegateControl(runId).windows(runId, status as ParticipationWindowView['status']); }
  submitDelegateAction(runId: string, actor: Parameters<DelegateControlService['submit']>[1], submission: Parameters<DelegateControlService['submit']>[2]): DelegateActionSubmission {
    const result = this.delegateControl(runId).submit(runId, actor, submission);
    // §remediation S4: live participation state — a validated/rejected
    // submission must reach open participation surfaces immediately, not on
    // the next commit. The payload carries no private data.
    if (result.status === 'validated' || result.status === 'rejected') {
      const raw = result as unknown as { delegate_id?: unknown };
      this.spine.emit({ runId, eventType: 'delegate.submission_updated', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', status: result.status, summary: `Submission ${result.status}.`, payload: { submissionId: result.id, delegateId: typeof raw.delegate_id === 'string' ? raw.delegate_id : null, windowId: submission.opportunityId, status: result.status } });
    }
    return result;
  }
  /** §remediation 6.2: resolve the trusted actor for a principal (server
   * derives identity; the active controller assignment is the authority). */
  delegateActorFor(runId: string, delegateId: string, principalId: string | null): ReturnType<DelegateControlService['resolveActor']> {
    return this.delegateControl(runId).resolveActor(runId, delegateId, principalId);
  }
  listDelegateSubmissions(runId: string): Array<Record<string, unknown>> { return this.delegateControl(runId).submissions(runId); }
  sendDirectNote(runId: string, input: Omit<DelegateMessageInput, 'runId'>): Record<string, unknown> { return this.delegateControl(runId).sendDirectNote(runId, { ...input, runId }); }
  listDirectNotes(runId: string): Array<Record<string, unknown>> { return this.delegateControl(runId).notes(runId); }

  // §Phase-7 position-paper workflow (Phase 3 document substrate). Each
  // proposal is committed as a fenced attempt — one bounded commit per
  // request, never a multi-LLM loop.
  commitDocumentProposal(runId: string, type: string, summary: string, events: ProposedDocumentCommit['events'], effects: CommitEffects, now = new Date().toISOString()): void {
    // §audit DOC-02 (§16): ONE reusable fenced-commit primitive owns lease
    // acquisition, the actual epoch/retry-ordinal attempt id, the active
    // attempt lifecycle, commit, failure terminalization, and finally-release.
    executeFencedSystemCommit(this.store, new SqliteWorkerLeaseRepository(this.store.db), { runId, resolutionType: type, summary, events, effects, now });
  }
  positionPaper(runId: string, delegateId: string): { document: import('../../domain/src/documents.js').CommitteeDocumentView; revisions: ReturnType<DocumentService['listRevisions']> } | null {
    const document = this.documents.listVisible(runId, null, true).find((item) => item.documentType === 'position_paper' && item.ownerDelegateId === delegateId);
    if (!document) return null;
    return { document, revisions: this.documents.listRevisions(runId, document.id) };
  }
  revisePositionPaper(runId: string, delegateId: string, input: { title: string; topic: string; clauses: Array<{ section: 'preambulatory' | 'operative'; text: string }> }): { documentId: string; revision: number; changed: boolean } {
    // §corrective S8 (§10.2): whole-paper replacement requires ALL three
    // fields — omitted clauses/topic are invalid requests, while
    // `clauses: []` deliberately clears the paper. Topic is editable as a
    // canonical `set_topic` operation (§10.3), never silently ignored.
    if (input.topic.trim().length === 0) throw new ValidationError('The topic must not be empty.', 'invalid_request');
    let documentId = this.positionPaper(runId, delegateId)?.document.id;
    if (!documentId) {
      const created = this.documents.createDocument({ runId, delegateId, documentType: 'position_paper', title: input.title, topic: input.topic, context: 'preparation' });
      this.commitDocumentProposal(runId, 'document.created', 'document.created', created.events, created.effects);
      documentId = created.effects.documentCreates?.[0]?.id;
      if (!documentId) throw new Error('Position paper was not created');
    }
    const document = this.documents.get(runId, documentId);
    if (!document) throw new NotFoundError('Position paper not found');
    const revision = document.currentRevision;
    // §audit DOC-01 (§15): a whole-paper revision REPLACES the prior draft.
    // The operations are a document-diff against the current content — edit
    // matching clauses, delete removed clauses, insert new clauses, move
    // reordered clauses — never an additive replay that duplicates ids.
    const currentRevisionView = this.documents.getRevision(runId, documentId, revision);
    if (!currentRevisionView) throw new NotFoundError(`Position paper revision ${revision} not found`);
    const operations = positionPaperReplaceOperations(currentRevisionView.content, input, documentId, revision);
    // §corrective S8 (§10.4): identical content → NO operations → no staged
    // rows, no revision, no fake commit. Return the persisted head unchanged.
    if (operations.length === 0) {
      return { documentId, revision, changed: false };
    }
    const proposal = this.documents.settleAndStageDocumentOperations({ runId, delegateId, documentId, opportunityId: `opp_pos_${runId}_${delegateId}_${revision}`, rationale: 'Position paper revision', operations, context: 'preparation', controllerType: 'delegate' });
    this.commitDocumentProposal(runId, 'document.operations', 'document.operations', proposal.events, proposal.effects);
    // §corrective S8 (§10.5): return the PERSISTED head after the fenced
    // commit — never the predicted `revision + 1`.
    const persisted = this.documents.get(runId, documentId);
    if (!persisted) throw new NotFoundError('Position paper not found after revision');
    return { documentId, revision: persisted.currentRevision, changed: persisted.currentRevision !== revision };
  }
  submitPositionPaper(runId: string, delegateId: string): void {
    const current = this.positionPaper(runId, delegateId);
    if (!current) throw new NotFoundError('No position paper to submit.', 'not_found');
    const revision = current.revisions.find((item) => item.revision === current.document.currentRevision);
    if (!revision) throw new Error('No current revision');
    const submitted = this.documents.submitDocument({ runId, documentId: current.document.id, delegateId, opportunityId: `opp_pos_submit_${runId}_${delegateId}`, submittedRevision: current.document.currentRevision, contentHash: revision.contentHash });
    this.commitDocumentProposal(runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
  }
  async executeCommand(runId: string, commandId: string, type: 'advance_one_step'|'run_to_pause'|'pause'|'resume'|'export'): Promise<unknown> {
    // An unknown run is a 404, never an FK-constraint 500 from the command row.
    if (!this.getRun(runId)) throw new NotFoundError('Run not found');
    // §17: command records with canonical request hash; repeats replay.
    const request = { runId, type };
    const record = this.store.getCommandRecord(commandId);
    if (record) {
      const requestHash = sha256Canonical(request);
      if (record.runId !== runId || record.type !== type || record.requestHash !== requestHash) {
        throw new ConflictError('The Idempotency-Key belongs to a different request.', 'idempotency_conflict');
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
      else if (type === 'resume') { this.applyControl(runId, 'resume'); result = this.getRun(runId); }
      else result = this.createExports(runId);
      this.spine.catchUpFrom(runId);
      this.store.completeCommand(commandId, result);
      const run = this.getRun(runId);
      this.events.emit('run_committed', runId);
      this.events.emit('run_progress', { runId, requestId: commandId, eventType: type === 'export' ? 'export.ready' : type === 'pause' ? 'pause.requested' : type === 'resume' ? 'run.status_changed' : 'step.committed', stepSeq: run.stepSeq, streamSeq: this.spine.latestSeq(runId) });
      return result;
    } catch (error) {
      this.spine.catchUpFrom(runId);
      const message = error instanceof Error ? error.message : String(error);
      this.store.failCommand(commandId, { message, code: (error as Error & { code?: string }).code ?? null });
      this.events.emit('run_progress', { runId, requestId: commandId, eventType: 'run.error', stepSeq: this.store.getRun(runId)?.stepSeq ?? 0, streamSeq: this.spine.latestSeq(runId) });
      throw error;
    }
  }
  getState(runId:string,stepSeq?:number):Record<string,unknown>{if(!this.store.getRun(runId))throw new NotFoundError('Run not found');if(stepSeq===undefined)return this.store.state(runId);return this.store.stateAtStep(runId,stepSeq);}
  listSteps(runId:string):unknown[]{return this.store.listSteps(runId);}
  listInvocations(runId:string):unknown[]{return this.store.listInvocations(runId);}
  listProviderCalls(runId:string):unknown[]{return this.store.listProviderMessages(runId);}
  listToolCalls(runId:string):unknown[]{return this.store.listToolCalls(runId);}
  listContext(runId:string):unknown[]{return this.store.listContext(runId);}
  /** §corrective F2: full-state snapshot with STABLE keyset pagination.
   * The live tail can grow while older pages are loaded; an offset anchor
   * would shift underneath retained pages, so pages are addressed by an
   * opaque (first_stream_seq, last_stream_seq, id) cursor. `total` is
   * display metadata only — never a pagination anchor. */
  streamSnapshot(runId: string, options: { limit: number; before?: MomentCursor; after?: MomentCursor }, view: MUNView = 'omniscient'): StreamSnapshotPage {
    // Sync first: a projection-version mismatch triggers a rebuild, which
    // emits a technical notice and advances the stream — read latest after.
    this.projector.syncTo(runId, this.spine.latestSeq(runId));
    const latest = this.spine.latestSeq(runId);
    const publicOnly = view === 'public';
    const repo = new SqliteStreamMomentRepository(this.store.db);
    const limit = Math.max(1, Math.min(200, options.limit));
    let moments: StreamMoment[];
    if (options.before !== undefined) moments = repo.listBefore(runId, options.before, limit, publicOnly);
    else if (options.after !== undefined) moments = repo.listAfter(runId, options.after, limit, publicOnly);
    else moments = repo.listTail(runId, limit, publicOnly);
    // Both continuation cursors are computed for every page: the page can be
    // entered from either side (before/after), so it must advertise the way
    // out in both directions.
    const oldest = moments[0];
    const newest = moments[moments.length - 1];
    const olderCursor = oldest !== undefined && repo.hasBefore(runId, cursorOf(oldest), publicOnly)
      ? encodeMomentCursor(cursorOf(oldest))
      : null;
    const newerCursor = newest !== undefined && repo.hasAfter(runId, cursorOf(newest), publicOnly)
      ? encodeMomentCursor(cursorOf(newest))
      : null;
    const total = repo.countForRun(runId, publicOnly);
    return { runId, moments, latestStreamSeq: latest, olderCursor, newerCursor, hasEarlier: olderCursor !== null, total };
  }

  /** §10.2: incremental stream updates paged by the runtime-event sequence. */
  /** §corrective F1: incremental stream updates paged by the runtime-event
   * sequence. One runtime event → one LiveUpdateEnvelope (moment delta +
   * signals), identical to the SSE /live projection. */
  streamUpdates(runId: string, after: number, limit: number, view: MUNView = 'omniscient'): StreamUpdatePage {
    const latest = this.spine.latestSeq(runId);
    const events = this.spine.store.list(runId, after, limit);
    const updates: LiveUpdateEnvelope[] = [];
    for (const event of events) {
      const envelope = buildLiveUpdate(event, this.projector.applyForSse(event), (id) => this.projector.moment(id), view);
      if (envelope !== null) updates.push(envelope);
    }
    // The cursor advances past EVERY event in the page (included or
    // visibility-filtered) so a private tail never stalls pagination.
    const nextAfter = events.length > 0 ? events[events.length - 1]!.streamSeq : after;
    return { runId, after, latestStreamSeq: latest, updates, nextAfter, hasMore: latest > nextAfter };
  }
  /** § Phase 3: v2 document reads — private scope is visible to the
   * Chair/operator only (never to a public viewer). */
  listDocuments(runId: string, view: MUNView): CommitteeDocumentView[] {
    const operator = view === 'omniscient';
    // §audit PRIV-01: non-operator views see public-scope documents only
    // (committee scope is not a spectator surface).
    return this.documents.listVisible(runId, null, operator).filter((document) => operator || document.visibilityScope === 'public');
  }
  getDocument(runId: string, documentId: string, view: MUNView): CommitteeDocumentView | undefined {
    const operator = view === 'omniscient';
    const document = this.documents.get(runId, documentId);
    if (!document) return undefined;
    // §audit PRIV-01: only public-scope documents are readable outside the
    // operator view; committee and private documents are not spectator data.
    if (!operator && document.visibilityScope !== 'public') throw new ForbiddenError('The document is not public.', 'visibility_forbidden');
    return document;
  }
  listDocumentRevisions(runId: string, documentId: string, view: MUNView): CommitteeDocumentRevisionView[] {
    if (!this.getDocument(runId, documentId, view)) throw new NotFoundError(`Document ${documentId} not found`);
    return this.documents.listRevisions(runId, documentId);
  }
  getDocumentRevision(runId: string, documentId: string, revision: number, view: MUNView): CommitteeDocumentRevisionView | undefined {
    this.getDocument(runId, documentId, view);
    return this.documents.getRevision(runId, documentId, revision);
  }
  /** §Phase-6: presentation history for a document — every presentation
   * session that opened for it, its committed presentation facts, and the
   * persisted question lifecycle. Public viewers get the same rows the
   * public trace carries (question text, requester, answer). */
  presentationHistory(runId: string, documentId: string, view: MUNView): Array<{
    sessionId: string;
    status: string;
    stage: string;
    committed: Array<{ revision: number; highlightedClauseIds: string[]; presentedBy: string | null }>;
    questions: Array<Record<string, unknown>>;
  }> {
    this.getDocument(runId, documentId, view);
    // §audit DOC-03 (§17): only the presentation sessions FOR THIS DOCUMENT.
    // The session's committed configuration carries the presented document
    // id (draftResolutionId), so the join is explicit, never "all
    // presentation sessions in the run".
    const sessions = this.store.presentationSessionsForDocument(runId, documentId);
    // Committed events are attached PER SESSION (the payload names the
    // session that produced them) — never the same full collection on
    // every returned session.
    const committedBySession = new Map<string, Array<{ revision: number; highlightedClauseIds: string[]; presentedBy: string | null }>>();
    for (const event of this.store.events(runId, 'public')) {
      if (event.type !== 'document.presentation_committed') continue;
      const payload = event.payload as { documentId?: string; sessionId?: string; revision?: number; highlightedClauseIds?: string[]; actorId?: string | null };
      if (payload.documentId !== documentId) continue;
      const list = committedBySession.get(payload.sessionId ?? '') ?? [];
      list.push({ revision: payload.revision ?? 0, highlightedClauseIds: payload.highlightedClauseIds ?? [], presentedBy: event.actorId ?? payload.actorId ?? null });
      committedBySession.set(payload.sessionId ?? '', list);
    }
    return sessions.map((session) => ({
      sessionId: session.id,
      status: session.status,
      stage: session.stage,
      committed: committedBySession.get(session.id) ?? [],
      questions: this.store.draftQuestionRows(runId, session.id),
    }));
  }
  /** §20.3: activity detail with attempt, invocations, effects, outcome. */
  /** §19.1/§19.2: typed camelCase activity detail (never raw snake_case rows). */
  activityDetail(runId: string, activityId: string): {
    activity: ReturnType<typeof activityView>;
    attempt: ReturnType<typeof attemptView> | undefined;
    committedStep: ReturnType<typeof stepView> | undefined;
    invocations: ReturnType<typeof invocationView>[];
    context: ReturnType<typeof contextView>[];
    artifactEffects: unknown[];
    failure: { message: string } | null;
  } {
    const activity = this.store.activityRow(runId, activityId);
    if (!activity) throw new NotFoundError('Activity not found');
    const attempt = activity.step_attempt_id ? this.store.attemptRow(runId, activity.step_attempt_id as string) : undefined;
    const committedStep = activity.committed_step_id ? this.store.stepRow(runId, activity.committed_step_id as string) : undefined;
    const effects = committedStep ? (JSON.parse((committedStep.effects_json as string) ?? '{}') as Record<string, unknown>) : {};
    const artifactEffects = Array.isArray(effects.memoryWrites) ? (effects.memoryWrites as unknown[]) : [];
    return {
      activity: activityView(activity),
      attempt: attempt ? attemptView(attempt) : undefined,
      committedStep: committedStep ? stepView(committedStep) : undefined,
      invocations: (this.store.invocationByActivity(runId, activityId) as Array<Record<string, unknown>>).map(invocationView),
      context: (this.store.contextByActivity(runId, activityId) as Array<Record<string, unknown>>).map(contextView),
      artifactEffects,
      failure: activity.status === 'failed' ? { message: activity.summary === null || activity.summary === undefined ? '' : String(activity.summary) } : null,
    };
  }
  /** §20.4: persisted trace tree as a flat node list with self-contained refs. */
  activityTrace(runId: string, activityId: string): { runId: string; activityId: string; nodes: unknown[]; refs: Record<string, Record<string, unknown>> } {
    const nodes = new SqliteTraceRepository(this.store.db).tree(runId, activityId);
    if (!nodes.length && !this.store.activityExists(runId, activityId)) throw new NotFoundError('Activity not found');
    const refs: Record<string, Record<string, unknown>> = {};
    for (const node of nodes) {
      const metadata = node.metadata;
      const ref: Record<string, unknown> = {};
      if (typeof metadata.invocationId === 'string') {
        ref.invocation = this.store.invocationById(runId, metadata.invocationId);
        ref.context = this.store.contextByInvocation(runId, metadata.invocationId);
      }
      if (typeof metadata.providerCallId === 'string') {
        ref.toolCall = this.store.toolCallByProviderCallId(runId, metadata.providerCallId);
      }
      if (Object.keys(ref).length) refs[node.id] = ref;
    }
    return { runId, activityId, nodes, refs };
  }
  /** §20.5: committed step detail with attempt, range, events, effects, draws. */
  /** §19.1/§19.2: typed camelCase step detail; §19.3 draws are parsed records. */
  stepDetail(runId: string, stepId: string): {
    step: ReturnType<typeof stepView>;
    attempt: ReturnType<typeof attemptView> | undefined;
    streamRange: { first: number; last: number };
    activities: ReturnType<typeof activityView>[];
    events: ReturnType<typeof runtimeEventView>[];
    effects: Record<string, unknown>;
    stateBeforeHash: string | null;
    stateAfterHash: string | null;
    randomDraws: ReturnType<typeof randomDrawView>[];
  } {
    const step = this.store.stepRow(runId, stepId);
    if (!step) throw new NotFoundError('Step not found');
    const row = step;
    const stepSeq = Number(row.step_seq);
    const attemptId = this.store.attemptIdForCommittedStep(runId, stepId);
    const attempt = attemptId ? this.store.attemptRow(runId, attemptId) : undefined;
    const streamRange = { first: Number(row.first_stream_seq) || 0, last: Number(row.last_stream_seq) || 0 };
    const effects = JSON.parse((row.effects_json as string) ?? '{}') as Record<string, unknown>;
    const previous = this.store.previousStateHash(runId, stepSeq - 1);
    return {
      step: stepView(step),
      attempt: attempt ? attemptView(attempt) : undefined,
      streamRange,
      activities: (this.store.activitiesForStep(runId, stepId) as Array<Record<string, unknown>>).map(activityView),
      events: (this.store.runtimeEventsRange(runId, streamRange.first - 1, streamRange.last) as Array<Record<string, unknown>>).map(runtimeEventView),
      effects,
      stateBeforeHash: previous ?? null,
      stateAfterHash: row.state_after_hash === null || row.state_after_hash === undefined ? null : String(row.state_after_hash),
      randomDraws: (this.store.randomDraws(runId, stepSeq) as Array<{ id: string; purpose: string; algorithm: string; seed: string; candidatesJson: string; resultJson: string }>).map(randomDrawView),
    };
  }
  /** §11.3: rebuild the projection for one run. */
  rebuildProjection(runId: string): { appliedEvents: number; lastStreamSeq: number; projectionVersion: number; alreadyInProgress: boolean } { return this.projector.rebuild(runId); }
  traces(runId:string):InvocationTrace[]{return parseRunTraces({messages:this.store.traceMessages(runId) as never, toolCalls:this.store.traceToolCalls(runId) as never, invocations:this.store.traceInvocations(runId) as never, context:this.store.traceContext(runId) as never, sessions:this.store.traceSessions(runId) as never});}
  listProviderProbes():unknown[]{return this.store.listProviderProbes();}
  async probeProvider(input: ProviderProbeInput = {}): Promise<Record<string,unknown>> { const mode=input.mode??'mock'; const profile=input.mockProfile??'happy_path'; const model=input.model??'deepseek-v4-flash'; const reasoningEffort=input.reasoningEffort??'high'; const resolved=mode==='mock'?{endpoint:this.validateEndpointSyntax(input.endpoint),apiKey:undefined as string|undefined,credentialSource:'none' as const}:this.providerProfile(input.endpoint,input.credentialSource,input.apiKey,input.credentialProfileId);const endpoint=resolved.endpoint;const adapter=mode==='mock'?new DeterministicMockAdapter(profile):new OpenCodeGoAdapter(resolved.apiKey,endpoint,model); const capability=await adapter.probe({reasoningEffort}); const configHash=this.providerConfigHash(adapter.id,mode,profile,endpoint,model,reasoningEffort,resolved.credentialSource); this.store.saveProviderProbe(`probe_${createHash('sha256').update(configHash).digest('hex').slice(0,20)}`,adapter.id,model,configHash,mode==='mock'?'local':new URL(endpoint).origin,JSON.stringify(capability),new Date().toISOString()); return capability; }
  private providerConfigHash(providerId:string,mode:'mock'|'provider',mockProfile:MockProfile,endpoint:string,model:string,reasoningEffort:string,credentialSource?:string,credentialProfileId?:string):string{return createHash('sha256').update(JSON.stringify({providerId,mode,mockProfile,endpoint,model,reasoningEffort,credentialSource:credentialSource??'opencode_go',credentialProfileId:credentialProfileId??null,timeoutSeconds:120})).digest('hex');}
  private async ensureProviderProbe(config:RunConfig):Promise<void>{const providerId='opencode-go-v1';const hash=this.providerConfigHash(providerId,'provider',config.mockProfile,config.provider.endpoint,config.provider.model,config.provider.reasoningEffort,config.provider.credentialSource,config.provider.credentialProfileId);try{const capability=this.store.providerProbe(providerId,config.provider.model,hash)??await this.probeProvider({mode:'provider',mockProfile:config.mockProfile,endpoint:config.provider.endpoint,credentialSource:config.provider.credentialSource,credentialProfileId:config.provider.credentialProfileId,model:config.provider.model,reasoningEffort:config.provider.reasoningEffort});const efforts=capability.reasoningEfforts;if(!efforts||typeof efforts!=='object'||Array.isArray(efforts)||(efforts as Record<string,unknown>)[config.provider.reasoningEffort]!==true)throw new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`);}catch(error){throw Object.assign(new Error(error instanceof Error?error.message:'Provider capability probe failed.'),{code:'provider_capability_error'});}}
}

type ProviderOverride = Partial<RunConfig['provider']> & { /** §audit SEC-01: explicit credential for credentialSource 'explicit_dev' only. Never persisted. */ apiKey?: string };
type LimitOverride = Partial<RunConfig['limits']>;
type CreateRunInput = { scenarioId?: string; seed?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; model?: string; reasoningEffort?: string; provider?:ProviderOverride; limits?:LimitOverride; /** §Phase-4: deterministic mock scripting for API/CLI runs. */ mockScripting?: RunConfig['mockScripting'] };
type ProviderProbeInput = { mode?: 'mock'|'provider'; mockProfile?: MockProfile; endpoint?: string | undefined; credentialSource?: ProviderCredentialSource | undefined; apiKey?: string | undefined; credentialProfileId?: string | undefined; model?: string | undefined; reasoningEffort?: string | undefined };
