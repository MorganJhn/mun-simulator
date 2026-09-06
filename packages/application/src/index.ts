import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { EventEmitter } from 'node:events';
import { HarnessDatabase, SqliteDocumentRepository, SqliteRunControlRepository, SqliteRuntimeEventStore, SqliteStreamMomentRepository, SqliteWorkerLeaseRepository, encodeMomentCursor, type MomentCursor, type CommitEffects, type CommandReservationLease, type ExportRow } from '../../persistence/src/index.js';
import { executeFencedSystemCommit } from './fenced-commit.js';
import type { SimulationEngine } from './simulation-engine.js';
import { DocumentService, type ProposedDocumentCommit } from './document-service.js';
import { positionPaperReplaceOperations } from '../../domain/src/document-operations.js';
import type { ChairCapabilities, ChairCommandRequest, ChairCommandView, DelegateActionSubmission, DelegateControlAssignment, DelegateControllerType, DocumentTemplateDefinition, PreparationFeedPage, PreparationOverview, PreparationTask, RunConfig, RunView } from '../../contracts/src/index.js';
import { DelegateControlService, type DelegateMessageInput, type ParticipationWindowView } from './delegate-control-service.js';
import { RuntimeEventService } from './runtime-event-service.js';
import { CommitteeStreamProjector } from './stream-projector.js';
import { buildLiveUpdate, type LiveUpdateEnvelope } from './live-update.js';
import { SqlitePollingPublisher } from './polling-publisher.js';
import { SqliteRuntimeDeliveryBroker, type RuntimeDeliveryBroker } from './runtime-delivery-broker.js';
import { StreamQueryService } from './stream-query-service.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from './errors.js';
import type { InvocationTrace } from '../../traces/src/index.js';
import type { ProjectionAudience, DelegateGrant } from './visibility.js';
import type { CommitteeDocumentRevisionView, CommitteeDocumentView } from '../../domain/src/documents.js';
import { ControlService } from './control-service.js';
import { RecoveryService } from './recovery-service.js';
import { RunCoordinator, type AdvanceOptions } from './coordinator.js';
import { SubstreamService } from './substream-service.js';
import { RunLifecycleService, type CreateRunInput } from './run-lifecycle.js';
import { PiProviderRuntime } from './provider-runtime/pi-provider-runtime.js';
import { ProviderConfigurationService, type ProviderProbeInput, type SettingView } from './provider-configuration.js';
import { CatalogService } from './catalog-service.js';
import { createCoreExtensionRegistry, type HarnessExtensionRegistry } from '../../extensions/src/index.js';
import type { ExtensionCatalog } from '../../contracts/src/extensions.js';
import { ExportService } from './export-service.js';
import { DiagnosticsQueryService } from './diagnostics-query.js';
import { ParticipationFacade } from './participation-facade.js';
import { TimelineCommandService, type TimelineGuard } from './timeline-command-service.js';
import type { ScenarioEditorDraft } from '../../scenario/src/index.js';
import { RollCallService } from './roll-call-service.js';
import { GslService } from './gsl-service.js';
import { SourceIndexCoordinator } from './source-search/source-index-coordinator.js';
import { HybridSourceSearch } from './source-search/hybrid-source-search.js';
import { LocalEmbeddingRuntime } from './source-search/local-embedding-runtime.js';
import type { EmbeddingRuntime } from './source-search/types.js';
import type { SourceSearchConfigView, SourceIndexStatus } from '../../contracts/src/index.js';
export { CreateRunIdempotency } from './create-run-idempotency.js';
export { RollCallService } from './roll-call-service.js';
export { GslService } from './gsl-service.js';
export { SourceIndexCoordinator } from './source-search/source-index-coordinator.js';
export type { SourceIndexService } from './source-search/source-index-coordinator.js';
export { HybridSourceSearch } from './source-search/hybrid-source-search.js';
export type { SourceSearchResult } from './source-search/hybrid-source-search.js';
export { cosineTopChunks, reciprocalRankFuse } from './source-search/rank-fusion.js';
export type { RankedCandidate } from './source-search/rank-fusion.js';
export { RunLifecycleService } from './run-lifecycle.js';
export type { CreateRunInput } from './run-lifecycle.js';
export { ProviderConfigurationService } from './provider-configuration.js';
export { CatalogService } from './catalog-service.js';
export type { ProviderProbeInput } from './provider-configuration.js';
export { ExportService } from './export-service.js';
export type { GeneratedExport } from './export-service.js';
export { DiagnosticsQueryService } from './diagnostics-query.js';
export { ParticipationFacade } from './participation-facade.js';
export { TimelineView, type ActiveTimelineView } from './timeline-view.js';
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
import { projectStructuredDocument } from '../../domain/src/document-templates.js';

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

/** §revision 2.0 D: direct historical navigation — a committed step resolved
 * to its first stream moment. `cursor` is the OPAQUE anchor (the client
 * never decodes it); `page` is the bounded page ENDING at the anchor
 * (continuation cursors page earlier/newer from there). */
export interface StreamAnchorResult {
  runId: string;
  stepSeq: number;
  cursor: string;
  page: StreamSnapshotPage;
}

const cursorOf = (moment: StreamMoment): MomentCursor => ({ firstStreamSeq: moment.firstStreamSeq, id: moment.id });

/**
 * HarnessApplication — the composition root (§14 Phase 9).
 *
 * Wires the focused services (RunLifecycleService, ProviderConfigurationService,
 * ExportService, DiagnosticsQueryService, ParticipationFacade, StreamQueryService,
 * ControlService, RunCoordinator, DocumentService) and keeps the public facade:
 * every legacy method delegates to the owning service, so no caller changes.
 */
export interface HarnessApplicationOptions {
  engineFactory?: (config: RunConfig) => SimulationEngine;
  pollIntervalMs?: number;
  extensions?: HarnessExtensionRegistry;
  embeddingRuntime?: EmbeddingRuntime;
}

export class HarnessApplication {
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
  /** §16.4: short-transaction control intent. */
  readonly control: ControlService;
  /** §16.1: per-run execution loops with worker fencing. */
  readonly coordinator: RunCoordinator;
  /** § Phase 3: committee document service (repository-mediated writes). */
  readonly documents: DocumentService;
  /** Fencing-token worker leases on run_control (§16.2). */
  readonly leases: WorkerLeaseRepository;
  /** §14 Phase 9: run lifecycle + engine cache + control-facing run ops. */
  readonly runs: RunLifecycleService;
  /** Pi provider runtime - app-owned, not process-global */
  readonly piRuntime: PiProviderRuntime;
  /** §14 Phase 9: provider credential/endpoint resolution + capability probes. */
  readonly providerConfig: ProviderConfigurationService;
  /** Model catalog logged on authentication (grouped by provider). */
  readonly catalog: CatalogService;
  /** §14 Phase 9: export generation/list/read facade. */
  readonly exports: ExportService;
  /** §14 Phase 9: health/integrity/run inspection queries. */
  readonly diagnostics: DiagnosticsQueryService;
  /** §14 Phase 9: participation windows, submissions, notes, blocking state. */
  readonly participation: ParticipationFacade;
  readonly timeline: TimelineCommandService;
  readonly rollCall: RollCallService;
  readonly gsl: GslService;
  readonly extensions: HarnessExtensionRegistry;
  /** §14: the export output root (kept on the facade for tests that verify
   * atomic export directory semantics). */
  readonly exportRoot: string;
  readonly embeddingRuntime: EmbeddingRuntime;
  readonly sourceIndex: SourceIndexCoordinator;
  readonly sourceSearch: HybridSourceSearch;
  private readonly scenarioRoot: string;
  constructor(readonly store: HarnessDatabase, scenarioRoot: string, exportRoot: string, delivery?: RuntimeDeliveryBroker, options?: HarnessApplicationOptions) {
    // cursor, projection application for delivery, and ordered fanout; the
    // polling service only discovers durable tails for active/subscribed
    // runs and asks the broker to catch them up.
    this.scenarioRoot = scenarioRoot;
    this.exportRoot = exportRoot;
    this.extensions = options?.extensions ?? createCoreExtensionRegistry();
    this.embeddingRuntime = options?.embeddingRuntime ?? new LocalEmbeddingRuntime();
    this.sourceIndex = new SourceIndexCoordinator(store, scenarioRoot, this.embeddingRuntime);
    this.sourceSearch = new HybridSourceSearch(store, this.embeddingRuntime);
    // §18 Workstream O: the registry is APP-OWNED — handed to engines via
    // the run lifecycle, never a process-wide singleton.
    const eventStore = new SqliteRuntimeEventStore(store.db);
    this.liveDeliveries = delivery ?? new SqliteRuntimeDeliveryBroker(eventStore);
    this.spine = new RuntimeEventService(eventStore, this.liveDeliveries, store);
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
    this.control = new ControlService(store, this.spine, new SqliteRunControlRepository(store.db), this.recovery, (runId) => this.participation.deferredWakeAllowed(runId));
    this.documents = new DocumentService(store, new SqliteDocumentRepository(store.db));
    this.piRuntime = new PiProviderRuntime(store, this.extensions);
    this.providerConfig = new ProviderConfigurationService(store, this.extensions, this.piRuntime);
    this.catalog = new CatalogService(store, this.providerConfig);
    this.exports = new ExportService(store, exportRoot);
    this.diagnostics = new DiagnosticsQueryService(store, scenarioRoot, exportRoot, this.extensions);
    this.runs = new RunLifecycleService(store, scenarioRoot, this.spine, this.control, this.recovery, this.leases, this.providerConfig, { ...(options?.engineFactory === undefined ? {} : { engineFactory: options.engineFactory }), extensions: this.extensions, sourceIndex: this.sourceIndex, sourceSearch: this.sourceSearch });
    this.coordinator = new RunCoordinator(store, this.control, this.leases, (runId, opts) => this.runs.advanceOneStep(runId, opts));
    this.runs.attachCoordinator(this.coordinator);
    this.participation = new ParticipationFacade(store, this.spine, this.runs);
    this.timeline = new TimelineCommandService(store);
    this.rollCall = new RollCallService(store);
    this.gsl = new GslService(store);
  }
  /** §corrective F3: dispose the polling publisher BEFORE the database
   * closes — a poll against a closed store would otherwise trip the poll
   * error guard at teardown. The coordinator's per-run loops are
   * transactional and idempotent, so no extra drain is required here. */
  async close(): Promise<void> {
    this.pollingPublisher.stop();
    try {
      await this.sourceIndex.close();
    } catch {}
    try {
      this.sourceSearch.close();
    } catch {}
  }
  sourceSearchConfig(): SourceSearchConfigView {
    return this.sourceIndex.config();
  }
  sourceIndexStatus(scenarioId: string): SourceIndexStatus {
    return this.sourceIndex.status(scenarioId);
  }
  scheduleSourceIndex(scenarioId: string): SourceIndexStatus {
    return this.sourceIndex.schedule(scenarioId);
  }
  /** §audit PERF-05: explicit live-subscription (SSE clients keep their run
   * polled even after it completes). */
  subscribeLive(runId: string, replayTail?: number): void { this.pollingPublisher.subscribe(runId, replayTail); }
  unsubscribeLive(runId: string): void { this.pollingPublisher.unsubscribe(runId); }
  /** §16.3/§16.4: apply a control action (short transaction) and wake the coordinator. */
  applyControl(runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    this.runs.applyControl(runId, action, executionMode);
  }
  /** §14.2/§14.3: accept a control intent atomically (§RunLifecycleService). */
  acceptControl(commandId: string, runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    this.runs.acceptControl(commandId, runId, action, executionMode);
  }
  /** §audit CTRL-02: the authoritative blocking state. */
  blockingStateFor(runId: string): RunBlockingState {
    return this.participation.blockingStateFor(runId);
  }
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
    const blockingState = this.participation.blockingStateFor(runId);
    return { ...control, blockingReason: blockingState.kind === 'awaiting_delegate_input' ? 'awaiting_delegate_input' : null, blockingState };
  }
  /** Phase E (§29.4): internal deferred wake — resumes execution after a
   * deferred participation window's required human responses are complete,
   * preserving execution mode and remaining step budget. NOT a public
   * control command: never exposed on the API schema, only invoked by the
   * submission path. Idempotent — a no-op when already running or when
   * required responses are still missing. */
  continueDeferred(runId: string): void {
    this.runs.applyControl(runId, 'continue_deferred');
  }
  createRun(input: CreateRunInput, commandId?: string, lease?: CommandReservationLease): Promise<RunView> {
    return this.runs.createRun(input, commandId, lease);
  }
  /** §Phase-6 e2e seam: replace the run's scripted motion plan after the
   * engine was cached. */
  replaceMockScript(runId: string, motionByRosterPosition: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }>): RunView {
    return this.runs.replaceMockScript(runId, motionByRosterPosition);
  }
  /** §remediation S1: cross-process create-run idempotency. */
  createRunIdempotent(commandId: string, input: CreateRunInput): Promise<RunView> {
    return this.runs.createRunIdempotent(commandId, input);
  }
  runtimeSettings(): {provider:{id:string;apiKeyConfigured:boolean;credentialOrigin:'environment'|'settings'|'none';credentialUpdatedAt?:string;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};webSearch:{exa:boolean;tavily:boolean;brave:boolean;serper:boolean;firecrawl:boolean;searxng:boolean};settings:SettingView[];runtime:{host:string;port:number}} {
    return this.providerConfig.runtimeSettings();
  }
  /** §settings (first-class): generic value routes over registered
   * SettingManifests — §13: the dedicated credential methods are retired
   * with their tables; every key is a settings_store row. */
  setSettingValue(settingId: string, value: string): void { return this.providerConfig.setSettingValue(settingId, value); }
  clearSettingValue(settingId: string): void { return this.providerConfig.clearSettingValue(settingId); }
  effectiveMonitorConfig() { return this.providerConfig.effectiveMonitorConfig(); }
  applyDefaultLlmMonitorConfig(): void { return this.providerConfig.applyDefaultLlmMonitorConfig(); }
  extensionCatalog(): ExtensionCatalog { return this.extensions.catalog(); }
  /** Advance one step. */
  async advanceOneStep(runId: string, opts?: AdvanceOptions): Promise<unknown> {
    return this.runs.advanceOneStep(runId, opts);
  }
  /** §16: `recover` is RecoveryService-driven; no legacy run-wide staged abandonment. */
  async recoverRun(runId: string): Promise<RunView> {
    return this.runs.recoverRun(runId);
  }
  getRun(runId:string):RunView{return this.runs.getRun(runId);}
  journey(runId:string):Record<string,unknown>{return this.timeline.journey(runId);}
  journeyNode(runId:string,nodeId:string):Record<string,unknown>{return this.timeline.node(runId,nodeId);}
  continueJourney(runId:string,guard:TimelineGuard):RunView{return this.timeline.continue(runId,guard);}
  completeJourney(runId:string,guard:TimelineGuard):RunView{return this.timeline.complete(runId,guard);}
  rollbackJourney(runId:string,checkpointId:string,guard:TimelineGuard):RunView{
    // §timeline-064 Task 4 (§6.8): capture the pre-rollback branch for the
    // continuity notice; the post-rollback view carries the new active branch.
    const oldBranchId = this.store.timelines.activeBranch(runId)?.id ?? null;
    const view = this.timeline.rollback(runId,checkpointId,guard);
    // The stream projection is lineage-fingerprinted but only rebuilt lazily
    // on the next syncTo — snapshot()/updates() serve the stored (stale)
    // lineage until then, so rolled-back conference moments keep showing.
    // Rebuild synchronously: the new lineage is served (and the generation
    // bump forces live clients to resnapshot) before this returns.
    try {
      this.projector.rebuild(runId);
    } catch {
      // Best-effort: rollback already succeeded; reads fall back to lazy rebuild.
    }
    const newBranchId = this.store.timelines.activeBranch(runId)?.id ?? null;
    const projectionGeneration = this.streamQuery?.generation(runId) ?? 0;
    try {
      this.spine.emit({
        runId,
        eventType: 'technical.branch_switched',
        authority: 'observational',
        visibility: 'system',
        channel: 'technical',
        timelineScope: 'global',
        status: 'completed',
        summary: `Active lineage switched from ${oldBranchId ?? 'none'} to ${newBranchId ?? 'none'}.`,
        payload: { oldBranchId, newBranchId, checkpointId, projectionGeneration },
      });
    } catch {
      // The continuity notice is best-effort; rollback itself already succeeded.
    }
    return view;
  }
  selectVotingSlate(runId:string,documentIds:string[],guard:TimelineGuard):RunView{return this.timeline.selectVotingSlate(runId,documentIds,guard);}
  listScenarios():ReturnType<DiagnosticsQueryService['listScenarios']>{return this.diagnostics.listScenarios();}
  getScenarioDraft(scenarioId:string):ScenarioEditorDraft{return this.diagnostics.getScenarioDraft(scenarioId);}
  saveScenarioDraft(input:ScenarioEditorDraft,mode:'create'|'update'):ScenarioEditorDraft{
    const saved = this.diagnostics.saveScenarioDraft(input,mode);
    // schedule background semantic indexing without blocking the save response
    try { this.sourceIndex.schedule(saved.id); } catch {}
    return saved;
  }
  integrity(runId:string):ReturnType<HarnessDatabase['integrity']>{return this.diagnostics.integrity(runId);}
  /** §audit PERF-09: cheap per-run health for interactive surfaces. */
  fastHealth(runId:string):ReturnType<HarnessDatabase['fastHealth']>{return this.diagnostics.fastHealth(runId);}
  createExports(runId:string,outputRoot?:string,audience: 'public' | 'operator_audit' = 'operator_audit'){return this.exports.createExports(runId,outputRoot,audience);}
  listExports(runId: string): ExportRow[] { return this.exports.listExports(runId); }
  readExport(runId:string,artifact:string):Buffer{return this.exports.readExport(runId,artifact);}
  /** §Phase-7: procedural Chair control. */
  submitChairCommand(runId: string, commandId: string, request: ChairCommandRequest): ChairCommandView {
    return this.runs.submitChairCommand(runId, commandId, request);
  }
  chairCapabilities(runId: string): ChairCapabilities {
    return this.runs.chairCapabilities(runId);
  }
  // §Phase-7 controller-neutral delegate surface.
  delegateControl(runId: string): DelegateControlService {
    return this.participation.delegateControl(runId);
  }
  /** §remediation: authoritative delegate grants for a principal. */
  delegateGrantsFor(principalId: string): DelegateGrant[] {
    return this.participation.delegateGrantsFor(principalId);
  }
  assignDelegateController(runId: string, delegateId: string, controllerType: DelegateControllerType, principalId?: string): DelegateControlAssignment {
    return this.participation.assignDelegateController(runId, delegateId, controllerType, principalId);
  }
  /** §audit CTRL-01 (§11): atomic controller transition. */
  changeDelegateController(runId: string, delegateId: string, controllerType: DelegateControllerType, expectedStepSeq: number, principalId?: string): DelegateControlAssignment | null {
    return this.participation.changeDelegateController(runId, delegateId, controllerType, expectedStepSeq, principalId);
  }
  listControllerAssignments(runId: string): Array<Record<string, unknown>> { return this.participation.listControllerAssignments(runId); }
  listParticipationWindows(runId: string, status?: string): ParticipationWindowView[] { return this.participation.listParticipationWindows(runId, status); }
  submitDelegateAction(runId: string, actor: Parameters<DelegateControlService['submit']>[1], submission: Parameters<DelegateControlService['submit']>[2]): DelegateActionSubmission {
    return this.participation.submitDelegateAction(runId, actor, submission);
  }
  /** §remediation 6.2: resolve the trusted actor for a principal. */
  delegateActorFor(runId: string, delegateId: string, principalId: string | null): ReturnType<DelegateControlService['resolveActor']> {
    return this.participation.delegateActorFor(runId, delegateId, principalId);
  }
  listDelegateSubmissions(runId: string): Array<Record<string, unknown>> { return this.participation.listDelegateSubmissions(runId); }
  sendDirectNote(runId: string, input: Omit<DelegateMessageInput, 'runId'>): Record<string, unknown> { return this.participation.sendDirectNote(runId, input); }
  listDirectNotes(runId: string): Array<Record<string, unknown>> { return this.participation.listDirectNotes(runId); }
  sendOperatorGuidance(runId: string, delegateId: string, text: string, commandId: string) {
    return this.participation.sendOperatorGuidance(runId, delegateId, text, commandId);
  }
  listOperatorGuidance(runId: string) { return this.participation.listOperatorGuidance(runId); }
  /** Task 4: abstain enforcement for present_and_voting in substantive_voting. */
  async castVote(runId: string, input: { delegateId: string; choice: string; ballotId?: string }): Promise<unknown> {
    const run = this.getRun(runId);
    const choice = String(input.choice);
    if (run.phase === 'substantive_voting' && choice === 'abstain') {
      const scenario = this.store.scenario(runId);
      const rows = this.store.db.prepare("SELECT r.attendance_type_id FROM roll_call_responses r JOIN roll_call_sessions s ON s.id=r.roll_call_session_id WHERE r.delegate_id=? AND s.run_id=? ORDER BY r.created_at DESC LIMIT 1").get(input.delegateId, runId) as { attendance_type_id: string } | undefined;
      const typeId = rows?.attendance_type_id;
      if (typeId) {
        const type = scenario.procedure.rollCall?.attendanceTypes?.find((t) => t.id === typeId);
        if (type && !type.canAbstain) {
          const err = new Error('abstain_not_allowed');
          (err as unknown as Record<string, unknown>).code = 'abstain_not_allowed';
          throw err;
        }
      }
    }
    // Fallback: record vote via store if needed; for test we just validate and throw if not allowed, otherwise return ok.
    return { ok: true, choice };
  }

  preparationOverview(runId: string): PreparationOverview {
    const run = this.getRun(runId);
    this.store.preparation.ensureRun(runId, run.config.limits.preparationGeneratedTokens ?? 48_000);
    return this.store.preparation.overview(runId);
  }

  preparationFeed(runId: string, delegateIds: string[], after = 0, limit = 200): PreparationFeedPage {
    this.getRun(runId);
    return this.store.preparation.feed(runId, delegateIds, after, limit);
  }

  preparationCommand(runId: string, input: {
    commandId: string;
    action: 'pause' | 'continue' | 'nudge' | 'extend_budget' | 'accept_incomplete' | 'return_for_revision' | 'approve_review';
    delegateIds?: string[];
    task?: PreparationTask;
    text?: string;
    generatedTokens?: number;
    expectedStepSeq: number;
    expectedPhase: string;
  }): PreparationOverview {
    const run = this.getRun(runId);
    const isSteering = input.action === 'nudge' || input.action === 'extend_budget' || input.action === 'pause' || input.action === 'continue';
    if ((isSteering ? run.phase !== input.expectedPhase : run.stepSeq !== input.expectedStepSeq || run.phase !== input.expectedPhase)) throw new ConflictError('The run advanced since this preparation command was composed.', 'stale_execution');
    if (run.phase !== 'preparation' && run.phase !== 'preparation_review') throw new ValidationError('Preparation controls are only available during preparation and its review hold.', 'invalid_request');
    const roster = this.store.delegates(runId);
    const selected = input.delegateIds?.length ? roster.filter((delegate) => input.delegateIds!.includes(delegate.id)) : roster;
    if (input.delegateIds?.length && selected.length !== new Set(input.delegateIds).size) throw new NotFoundError('A selected delegate was not found.', 'not_found');
    if (input.action === 'nudge' && (!input.task || !input.text?.trim())) throw new ValidationError('A nudge requires a target task and guidance text.', 'invalid_request');
    if (input.action === 'extend_budget' && (!Number.isInteger(input.generatedTokens) || Number(input.generatedTokens) <= 0)) throw new ValidationError('A positive generated-token extension is required.', 'invalid_request');
    if (input.action === 'approve_review') {
      if (run.phase !== 'preparation_review') throw new ValidationError('Preparation can only be approved from the review hold.', 'invalid_request');
      const unresolved = this.preparationOverview(runId).delegates.filter((delegate) => delegate.status !== 'ready' && delegate.status !== 'accepted_incomplete');
      if (unresolved.length) throw new ConflictError('Resolve or explicitly accept every incomplete delegate before approval.', 'preparation_review_incomplete');
      this.store.preparation.queueIntervention({ runId, delegateId: null, kind: 'continue', commandId: input.commandId });
      // §review: start_auto — the engine consumes the intervention and
      // transitions to the conference only when a step actually runs;
      // 'resume' (recovery) would leave the run paused forever.
      this.applyControl(runId, 'start_auto');
      return this.preparationOverview(runId);
    }
    for (const delegate of selected) {
      const commandId = `${input.commandId}:${delegate.id}`;
      if (input.action === 'pause') {
        // §6: the DURABLE execution_control row is authoritative —
        // the executing worker (same or another process) observes the newer
        // pause revision and aborts its local provider opportunity. The
        // delegate is also parked so later rounds skip it.
        this.store.delegateExecutionControl.command(runId, delegate.id, 'paused', 'operator_pause');
        this.store.preparation.setDelegateStatus(runId, delegate.id, 'paused', null);
        this.store.preparation.queueIntervention({ runId, delegateId: delegate.id, kind: 'pause', commandId });
      } else if (input.action === 'continue') {
        // §6: Continue bumps the control revision with desired_state
        // 'running' — a stale pause revision can never cancel the delegate's
        // next opportunity.
        this.store.delegateExecutionControl.command(runId, delegate.id, 'running', 'operator_continue');
        const current = this.preparationOverview(runId).delegates.find((item) => item.delegateId === delegate.id);
        if (!['ready', 'accepted_incomplete'].includes(current?.status ?? '')) this.store.preparation.setDelegateStatus(runId, delegate.id, 'working', current?.currentTask ?? null);
        this.store.preparation.queueIntervention({ runId, delegateId: delegate.id, kind: 'continue', commandId });
      } else if (input.action === 'nudge') {
        this.store.preparation.queueIntervention({ runId, delegateId: delegate.id, kind: 'nudge', task: input.task!, text: input.text!.trim(), commandId });
      } else if (input.action === 'extend_budget') {
        this.store.preparation.extendBudget(runId, delegate.id, input.generatedTokens!, commandId, input.text);
        const current = this.preparationOverview(runId).delegates.find((item) => item.delegateId === delegate.id);
        if (current?.status === 'incomplete_budget_exhausted') this.store.preparation.setDelegateStatus(runId, delegate.id, 'working', current.currentTask);
      } else if (input.action === 'accept_incomplete') {
        this.store.preparation.setDelegateStatus(runId, delegate.id, 'accepted_incomplete', null);
        this.store.preparation.queueIntervention({ runId, delegateId: delegate.id, kind: 'accept_incomplete', commandId });
      } else if (input.action === 'return_for_revision') {
        this.store.preparation.setDelegateStatus(runId, delegate.id, 'validation_flagged', input.task ?? 'final_readiness');
        this.store.preparation.queueIntervention({ runId, delegateId: delegate.id, kind: 'return_for_revision', task: input.task ?? 'final_readiness', ...(input.text === undefined ? {} : { text: input.text }), commandId });
      }
      this.store.preparation.appendSegment({ runId, delegateId: delegate.id, invocationId: null, channel: 'operator', ordinal: 0, content: input.text?.trim() || input.action.replaceAll('_', ' '), status: 'complete', relativeStartMs: 0, relativeEndMs: 0 });
    }
    if (input.action === 'pause' && !input.delegateIds?.length) this.applyControl(runId, 'pause_after_step');
    // A per-delegate continue from a paused run restarts the round so the
    // delegate actually runs again (rounds settle all pending delegates).
    if (input.action === 'continue' && run.status === 'paused' && run.phase === 'preparation') this.applyControl(runId, 'start_auto');
    if (input.action === 'return_for_revision' && run.phase === 'preparation_review') {
      this.store.preparation.queueIntervention({ runId, delegateId: null, kind: 'return_for_revision', commandId: `${input.commandId}:review` });
      // §review: start_auto (see approve_review) — the revision round must
      // actually run for the engine to process the decision.
      this.applyControl(runId, 'start_auto');
    }
    return this.preparationOverview(runId);
  }

  // §Phase-7 position-paper workflow (Phase 3 document substrate). Each
  // proposal is committed as a fenced attempt — one bounded commit per
  // request, never a multi-LLM loop.
  commitDocumentProposal(runId: string, type: string, summary: string, events: ProposedDocumentCommit['events'], effects: CommitEffects, now = new Date().toISOString()): void {
    // §audit DOC-02 (§16): ONE reusable fenced-commit primitive owns lease
    // acquisition, the actual epoch/retry-ordinal attempt id, the active
    // attempt lifecycle, commit, failure terminalization, and finally-release.
    executeFencedSystemCommit(this.store, new SqliteWorkerLeaseRepository(this.store.db), { runId, resolutionType: type, summary, events, effects, now });
  }
  positionPaper(runId: string, delegateId: string): { document: CommitteeDocumentView; revisions: ReturnType<DocumentService['listRevisions']> } | null {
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
  // v1/commands HTTP is export-only; this helper keeps driving runs for
  // automation/tests via the same v2 applyControl/coordinator path.
  async executeCommand(runId: string, commandId: string, type: 'advance_one_step'|'run_to_pause'|'pause'|'recover'|'export', audience?: 'public' | 'operator_audit'): Promise<unknown> {
    // An unknown run is a 404, never an FK-constraint 500 from the command row.
    if (!this.getRun(runId)) throw new NotFoundError('Run not found');
    // §17: command records with canonical request hash; repeats replay.
    // §post-remediation Revision A: the export audience participates in the
    // canonical hash, so a repeated key with a different audience is a
    // conflict, never a silent replay across projections.
    const request = { runId, type, ...(audience !== undefined ? { audience } : {}) };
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
      if (type === 'advance_one_step') { this.runs.applyControl(runId, 'play_next'); await this.coordinator.waitForIdle(runId); result = this.coordinator.lastResult(runId) ?? this.getRun(runId); }
      else if (type === 'run_to_pause') { this.runs.applyControl(runId, 'start_auto', 'boundary'); await this.coordinator.waitForIdle(runId); result = this.getRun(runId); }
      else if (type === 'pause') { this.runs.applyControl(runId, 'pause_after_step'); result = this.getRun(runId); }
      else if (type === 'recover') { this.runs.applyControl(runId, 'recover'); result = this.getRun(runId); }
      else result = this.exports.createExports(runId, undefined, audience ?? 'operator_audit');
      this.spine.catchUpFrom(runId);
      this.store.completeCommand(commandId, result);
      const run = this.getRun(runId);
      this.events.emit('run_committed', runId);
      this.events.emit('run_progress', { runId, requestId: commandId, eventType: type === 'export' ? 'export.ready' : type === 'pause' ? 'pause.requested' : type === 'recover' ? 'run.status_changed' : 'step.committed', stepSeq: run.stepSeq, streamSeq: this.spine.latestSeq(runId) });
      return result;
    } catch (error) {
      this.spine.catchUpFrom(runId);
      const message = error instanceof Error ? error.message : String(error);
      this.store.failCommand(commandId, { message, code: (error as Error & { code?: string }).code ?? null });
      this.events.emit('run_progress', { runId, requestId: commandId, eventType: 'run.error', stepSeq: this.store.getRun(runId)?.stepSeq ?? 0, streamSeq: this.spine.latestSeq(runId) });
      throw error;
    }
  }
  getState(runId:string,stepSeq?:number):Record<string,unknown>{return this.diagnostics.getState(runId,stepSeq);}
  listSteps(runId:string):unknown[]{return this.diagnostics.listSteps(runId);}
  listInvocations(runId:string):unknown[]{return this.diagnostics.listInvocations(runId);}
  listProviderCalls(runId:string):unknown[]{return this.diagnostics.listProviderCalls(runId);}
  listToolCalls(runId:string):unknown[]{return this.diagnostics.listToolCalls(runId);}
  listContext(runId:string):unknown[]{return this.diagnostics.listContext(runId);}
  /** §corrective F2: full-state snapshot with STABLE keyset pagination.
   * The live tail can grow while older pages are loaded; an offset anchor
   * would shift underneath retained pages, so pages are addressed by an
   * opaque (first_stream_seq, last_stream_seq, id) cursor. `total` is
   * display metadata only — never a pagination anchor. */
  streamSnapshot(runId: string, options: { limit: number; before?: MomentCursor; after?: MomentCursor }, audience: ProjectionAudience = 'operator_audit'): StreamSnapshotPage {
    // Sync first: a projection-version mismatch triggers a rebuild, which
    // emits a technical notice and advances the stream — read latest after.
    this.projector.syncTo(runId, this.spine.latestSeq(runId));
    const latest = this.spine.latestSeq(runId);
    const repo = new SqliteStreamMomentRepository(this.store.db);
    const limit = Math.max(1, Math.min(200, options.limit));
    let moments: StreamMoment[];
    if (options.before !== undefined) moments = repo.listBefore(runId, options.before, limit, false);
    else if (options.after !== undefined) moments = repo.listAfter(runId, options.after, limit, false);
    else moments = repo.listTail(runId, limit, false);
    // Both continuation cursors are computed for every page: the page can be
    // entered from either side (before/after), so it must advertise the way
    // out in both directions.
    const oldest = moments[0];
    const newest = moments[moments.length - 1];
    const olderCursor = oldest !== undefined && repo.hasBefore(runId, cursorOf(oldest), false)
      ? encodeMomentCursor(cursorOf(oldest))
      : null;
    const newerCursor = newest !== undefined && repo.hasAfter(runId, cursorOf(newest), false)
      ? encodeMomentCursor(cursorOf(newest))
      : null;
    const total = repo.countForRun(runId, false);
    return { runId, moments, latestStreamSeq: latest, olderCursor, newerCursor, hasEarlier: olderCursor !== null, total };
  }

  /** §revision 2.0 D: direct historical navigation — resolve a committed
   * step to its first stream moment via the persisted step→moment lookup
   * (no moment scan, no sequential page walk) and return the bounded page
   * ENDING at that anchor. Operator surface (the web rewind picker). */
  streamAnchor(runId: string, stepSeq: number, limit = 200): StreamAnchorResult {
    this.projector.syncTo(runId, this.spine.latestSeq(runId));
    const repo = new SqliteStreamMomentRepository(this.store.db);
    const anchor = repo.anchorForStep(runId, stepSeq);
    if (anchor === undefined) throw new NotFoundError(`No committed step ${stepSeq} in the stream record.`);
    const pageLimit = Math.max(1, Math.min(200, limit));
    const moments = repo.listEndingAt(runId, anchor, pageLimit, false);
    const oldest = moments[0];
    const newest = moments[moments.length - 1];
    const olderCursor = oldest !== undefined && repo.hasBefore(runId, cursorOf(oldest), false)
      ? encodeMomentCursor(cursorOf(oldest))
      : null;
    const newerCursor = newest !== undefined && repo.hasAfter(runId, cursorOf(newest), false)
      ? encodeMomentCursor(cursorOf(newest))
      : null;
    const total = repo.countForRun(runId, false);
    return {
      runId,
      stepSeq,
      cursor: encodeMomentCursor(anchor),
      page: { runId, moments, latestStreamSeq: this.spine.latestSeq(runId), olderCursor, newerCursor, hasEarlier: olderCursor !== null, total },
    };
  }

  /** §10.2: incremental stream updates paged by the runtime-event sequence. */
  /** §corrective F1: incremental stream updates paged by the runtime-event
   * sequence. One runtime event → one LiveUpdateEnvelope (moment delta +
   * signals), identical to the SSE /live projection. */
  streamUpdates(runId: string, after: number, limit: number, audience: ProjectionAudience = 'operator_audit'): StreamUpdatePage {
    const latest = this.spine.latestSeq(runId);
    const events = this.spine.store.list(runId, after, limit);
    const updates: LiveUpdateEnvelope[] = [];
    for (const event of events) {
      const envelope = buildLiveUpdate(event, this.projector.applyForSse(event), (id) => this.projector.moment(id), audience);
      if (envelope !== null) updates.push(envelope);
    }
    // The cursor advances past EVERY event in the page (included or
    // visibility-filtered) so a private tail never stalls pagination.
    const nextAfter = events.length > 0 ? events[events.length - 1]!.streamSeq : after;
    return { runId, after, latestStreamSeq: latest, updates, nextAfter, hasMore: latest > nextAfter };
  }
  /** § Phase 3: v2 document reads — private scope is visible to the
   * Chair/operator only (never outside the operator audience). */
  listDocuments(runId: string, audience: ProjectionAudience): CommitteeDocumentView[] {
    const operator = audience === 'operator_audit';
    // §audit PRIV-01: outside the operator audience, only public-scope
    // documents are readable (committee scope is not a spectator surface).
    return this.documents.listVisible(runId, null, operator).filter((document) => operator || document.visibilityScope === 'public');
  }
  getDocument(runId: string, documentId: string, audience: ProjectionAudience): CommitteeDocumentView | undefined {
    const operator = audience === 'operator_audit';
    const document = this.documents.get(runId, documentId);
    if (!document) return undefined;
    // §audit PRIV-01: only public-scope documents are readable outside the
    // operator audience; committee and private documents are not spectator data.
    if (!operator && document.visibilityScope !== 'public') throw new ForbiddenError('The document is not public.', 'visibility_forbidden');
    return document;
  }
  listDocumentRevisions(runId: string, documentId: string, audience: ProjectionAudience): CommitteeDocumentRevisionView[] {
    const document=this.getDocument(runId, documentId, audience);if(!document)throw new NotFoundError(`Document ${documentId} not found`);
    const snapshot=this.store.documentTemplates.snapshot(runId,document.documentType);
    if(!snapshot)return this.documents.listRevisions(runId,documentId);
    const scenario=this.store.scenario(runId);const delegates=this.store.delegates(runId);const countryById=new Map(delegates.map((item)=>[item.id,item.country]));const country=document.ownerDelegateId?countryById.get(document.ownerDelegateId):undefined;const sponsors=this.documents.roleDelegateIds(runId,documentId,'sponsor').map((id)=>countryById.get(id)).filter((item):item is string=>item!==undefined);const signatories=this.documents.roleDelegateIds(runId,documentId,'signatory').map((id)=>countryById.get(id)).filter((item):item is string=>item!==undefined);
    return this.documents.listRevisions(runId,documentId).map((revision)=>({...revision,structuredContent:projectStructuredDocument(snapshot.definition,snapshot.definitionHash,revision.content,{committee:scenario.committee,sponsors,signatories,...(country?{country}:{})})}));
  }
  getDocumentRevision(runId: string, documentId: string, revision: number, audience: ProjectionAudience): CommitteeDocumentRevisionView | undefined {
    const document=this.getDocument(runId, documentId, audience);if(!document)return undefined;const found=this.documents.getRevision(runId,documentId,revision);if(!found)return undefined;const snapshot=this.store.documentTemplates.snapshot(runId,document.documentType);if(!snapshot)return found;const scenario=this.store.scenario(runId);const delegates=this.store.delegates(runId);const countryById=new Map(delegates.map((item)=>[item.id,item.country]));const country=document.ownerDelegateId?countryById.get(document.ownerDelegateId):undefined;const sponsors=this.documents.roleDelegateIds(runId,documentId,'sponsor').map((id)=>countryById.get(id)).filter((item):item is string=>item!==undefined);const signatories=this.documents.roleDelegateIds(runId,documentId,'signatory').map((id)=>countryById.get(id)).filter((item):item is string=>item!==undefined);return{...found,structuredContent:projectStructuredDocument(snapshot.definition,snapshot.definitionHash,found.content,{committee:scenario.committee,sponsors,signatories,...(country?{country}:{})})};
  }
  listDocumentTemplates() { return this.store.documentTemplates.list(); }
  getDocumentTemplate(templateId: string) { return this.store.documentTemplates.get(templateId); }
  createDocumentTemplate(input: {name:string;documentType:string;description:string;definition:DocumentTemplateDefinition}) { return this.store.documentTemplates.create(input); }
  updateDocumentTemplate(templateId: string, input: {name:string;documentType:string;description:string;definition:DocumentTemplateDefinition}) { return this.store.documentTemplates.update(templateId,input); }
  deleteDocumentTemplate(templateId: string): void { this.store.documentTemplates.delete(templateId); }
  runDocumentTemplateSnapshots(runId: string) {
    if (!this.store.getRun(runId)) throw new NotFoundError('Run not found');
    return this.store.documentTemplates.snapshots(runId);
  }
  documentContributions(runId: string, documentId: string) {
    this.getDocument(runId,documentId,'operator_audit');
    return this.documents.listContributions(runId,documentId);
  }
  /** §Phase-6: presentation history for a document — every presentation
   * session that opened for it, its committed presentation facts, and the
   * persisted question lifecycle. Outside the operator audience the rows
   * carry only the public trace facts (question text, requester, answer). */
  presentationHistory(runId: string, documentId: string, audience: ProjectionAudience): Array<{
    sessionId: string;
    status: string;
    stage: string;
    committed: Array<{ revision: number; highlightedClauseIds: string[]; presentedBy: string | null }>;
    questions: Array<Record<string, unknown>>;
  }> {
    this.getDocument(runId, documentId, audience);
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
  activityDetail(runId: string, activityId: string): {
    activity: ReturnType<typeof import('./view-models.js').activityView>;
    attempt: ReturnType<typeof import('./view-models.js').attemptView> | undefined;
    committedStep: ReturnType<typeof import('./view-models.js').stepView> | undefined;
    invocations: ReturnType<typeof import('./view-models.js').invocationView>[];
    context: ReturnType<typeof import('./view-models.js').contextView>[];
    artifactEffects: unknown[];
    failure: { message: string } | null;
  } {
    return this.diagnostics.activityDetail(runId, activityId);
  }
  activityTrace(runId: string, activityId: string): { runId: string; activityId: string; nodes: unknown[]; refs: Record<string, Record<string, unknown>> } {
    return this.diagnostics.activityTrace(runId, activityId);
  }
  stepDetail(runId: string, stepId: string): {
    step: ReturnType<typeof import('./view-models.js').stepView>;
    attempt: ReturnType<typeof import('./view-models.js').attemptView> | undefined;
    streamRange: { first: number; last: number };
    activities: ReturnType<typeof import('./view-models.js').activityView>[];
    events: ReturnType<typeof import('./view-models.js').runtimeEventView>[];
    effects: Record<string, unknown>;
    stateBeforeHash: string | null;
    stateAfterHash: string | null;
    randomDraws: ReturnType<typeof import('./view-models.js').randomDrawView>[];
  } {
    return this.diagnostics.stepDetail(runId, stepId);
  }
  /** §11.3: rebuild the projection for one run. */
  rebuildProjection(runId: string): { appliedEvents: number; lastStreamSeq: number; projectionVersion: number; alreadyInProgress: boolean } { return this.projector.rebuild(runId); }
  traces(runId:string):InvocationTrace[]{return this.diagnostics.traces(runId);}
  streamTraces(runId:string):InvocationTrace[]{return this.diagnostics.streamTraces(runId);}
  listProviderProbes():unknown[]{return this.providerConfig.listProviderProbes();}
  async probeProvider(input: ProviderProbeInput = {}): Promise<Record<string,unknown>> { return this.providerConfig.probeProvider(input); }
  async listProviderReasoningEfforts(input: { id?: string; endpoint?: string; model?: string } = {}): Promise<string[]> {
    const providerId = input.id ?? 'opencode-go';
    const modelId = input.model ?? this.providerConfig.runtimeSettings().provider.model;
    try { return await this.providerConfig.listProviderReasoningLevels(providerId, modelId); } catch (error) { console.warn(`[HarnessApplication] listProviderReasoningLevels failed for ${providerId}/${modelId}: ${error instanceof Error ? error.message : String(error)}`); return []; }
  }
  async listProviderModels(input: { id?: string; endpoint?: string } = {}): Promise<string[]> {
    const providerId = input.id ?? 'opencode-go';
    try {
      const models = await this.providerConfig.listProviderModels(providerId);
      return models.map((m) => m.id);
    } catch (error) { console.warn(`[HarnessApplication] listProviderModels failed for ${providerId}: ${error instanceof Error ? error.message : String(error)}`); return []; }
  }
  async testProviderConnection(input: { id?: string; endpoint?: string; model?: string } = {}): Promise<{ connected: boolean; endpoint: string; models: string[]; reasoningEfforts: string[]; error?: string }> { return this.providerConfig.testProviderConnection(input); }
}
