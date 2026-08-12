/**
 * §13: HarnessDatabase — thin compatibility facade over the decomposed
 * persistence layer.
 *
 * The DB kernel (connection, PRAGMAs, migrations) lives in database.ts;
 * every method body moved into the focused repositories (run/scenario/step/
 * attempt/activity/invocation/event/memory/control/participation/substream/
 * chair/motion/export-row-source/integrity-verifier). This class keeps the
 * exact public surface the rest of the repository constructs (~90 call
 * sites): same class name, same method names, same `db` (the raw
 * better-sqlite3 connection) and `name` (the connection path). No caller
 * outside packages/persistence changes.
 */
import Database from 'better-sqlite3';
import { SqliteDatabaseKernel } from './database.js';
import { RunRepository } from './run-repository.js';
import { ScenarioRepository } from './scenario-repository.js';
import { StepRepository } from './step-repository.js';
import { AttemptRepository } from './attempt-repository.js';
import { ActivityRepository } from './activity-repository.js';
import { InvocationRepository } from './invocation-repository.js';
import { EventRepository } from './event-repository.js';
import { MemoryRepository } from './memory-repository.js';
import { ControlRepository, type CreateReservationLease, type CreateRequestRecord } from './control-repository.js';
import { ParticipationRepository } from './participation-repository.js';
import { SubstreamRepository } from './substream-repository.js';
import { ChairRepository } from './chair-repository.js';
import { MotionRepository } from './motion-repository.js';
import { ExportRowSource, type ExportRow } from './export-row-source.js';
import { IntegrityVerifier } from './integrity-verifier.js';
import { IdentityRepository } from './identity-repository.js';
import { DelegateExecutionControlRepository } from './delegate-execution-control-repository.js';
import { SqliteConferenceOperationsRepository, type ConferenceOperationsRepository, type CrisisUpdateRow } from './conference-operations-repository.js';
import { DocumentTemplateRepository } from './document-template-repository.js';
import { TimelineRepository, type NewPhaseCheckpoint, type PhaseCheckpointView, type ScheduledSessionInstanceView, type TimelineBranchView } from './timeline-repository.js';
import { PreparationRepository } from './preparation-repository.js';
import type { ExportTableKey } from './export-registry.js';
import type { DelegateView, MotionView, ProceduralPhase, RunConfig, RunStatus, RunView, TraceEvent, Visibility } from '../../contracts/src/index.js';
import type { Scenario } from '../../scenario/src/index.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';

export type Sqlite = InstanceType<typeof Database>;
export type { CommitEffects } from '../../domain/src/resolution-outcome.js';
export type { NewPhaseCheckpoint, PhaseCheckpointView, ScheduledSessionInstanceView, TimelineBranchView } from './timeline-repository.js';

export function migrate(path: string): HarnessDatabase { return new HarnessDatabase(path); }

export class HarnessDatabase {
  /** §13.1: the DB kernel owns the connection, PRAGMAs, and migrations. */
  readonly kernel: SqliteDatabaseKernel;
  /** The raw better-sqlite3 connection (byte-compatible with the legacy field). */
  get db(): Sqlite { return this.kernel.db; }
  /** The connection's file path (byte-compatible with better-sqlite3 `Database.name`). */
  get name(): string { return this.kernel.name; }

  readonly runs: RunRepository;
  readonly scenarios: ScenarioRepository;
  readonly steps: StepRepository;
  readonly attempts: AttemptRepository;
  readonly activities: ActivityRepository;
  readonly invocations: InvocationRepository;
  readonly eventRepository: EventRepository;
  readonly memory: MemoryRepository;
  readonly control: ControlRepository;
  readonly participation: ParticipationRepository;
  readonly substream: SubstreamRepository;
  readonly chair: ChairRepository;
  readonly motions: MotionRepository;
  readonly exportRows: ExportRowSource;
  readonly integrityVerifier: IntegrityVerifier;
  /** Phase D: conference-operations persistence (diplomatic channels,
   * crisis updates/responses). The application layer consumes this port. */
  readonly conferenceOps: ConferenceOperationsRepository;
  readonly documentTemplates: DocumentTemplateRepository;
  readonly timelines: TimelineRepository;
  readonly preparation: PreparationRepository;
  readonly identities: IdentityRepository;
  /** §6: durable per-delegate execution control (pause/resume). */
  readonly delegateExecutionControl: DelegateExecutionControlRepository;

  constructor(path: string) {
    this.kernel = new SqliteDatabaseKernel(path);
    const db = this.kernel.db;
    this.documentTemplates = new DocumentTemplateRepository(db);
    this.timelines = new TimelineRepository(db);
    this.identities = new IdentityRepository(db);
    this.delegateExecutionControl = new DelegateExecutionControlRepository(db);
    this.preparation = new PreparationRepository(db);
    this.memory = new MemoryRepository(db);
    this.control = new ControlRepository(db);
    this.runs = new RunRepository(db, this.memory, this.control, this.documentTemplates, this.timelines);
    this.substream = new SubstreamRepository(db);
    this.motions = new MotionRepository(db);
    this.steps = new StepRepository(db, this.runs, this.substream, this.motions, this.timelines);
    this.attempts = new AttemptRepository(db);
    this.activities = new ActivityRepository(db);
    this.invocations = new InvocationRepository(db);
    this.eventRepository = new EventRepository(db);
    this.scenarios = new ScenarioRepository(db);
    this.participation = new ParticipationRepository(db);
    this.chair = new ChairRepository(db);
    this.exportRows = new ExportRowSource(db);
    this.integrityVerifier = new IntegrityVerifier(db);
    this.conferenceOps = new SqliteConferenceOperationsRepository(db);
  }

  transaction<T>(work: () => T): T { return this.kernel.transaction(work); }
  afterCommit(callback: () => void): void { this.kernel.afterCommit(callback); }
  close(): void { this.kernel.close(); }
  schemaVersion(): number { return this.kernel.schemaVersion(); }

  createRun(input: { id: string; snapshotId: string; scenario: Scenario; mode: 'mock' | 'provider'; seed: string; config: RunConfig; countries: string[]; state: unknown; documentTemplateIds?: Record<string,string>; commandId?: string; lease?: CreateReservationLease }): RunView  { return this.runs.createRun(input); }
  getRun(id: string): RunView | undefined  { return this.runs.getRun(id); }
  listRuns(): RunView[]  { return this.runs.listRuns(); }
  state(runId: string): Record<string, unknown>  { return this.runs.state(runId); }
  scenario(runId:string):Scenario  { return this.scenarios.scenario(runId); }
  activeTimelineBranch(runId:string):TimelineBranchView|undefined { return this.timelines.activeBranch(runId); }
  timelineBranch(id:string):TimelineBranchView|undefined { return this.timelines.branch(id); }
  timelineLineage(runId:string,branchId:string):TimelineBranchView[] { return this.timelines.lineage(runId,branchId); }
  timelineTopology(runId:string):Array<Record<string,unknown>> { return this.timelines.topology(runId); }
  createTimelineBranch(input:{runId:string;parentBranchId:string;forkCheckpointId:string;seed:string}):TimelineBranchView { return this.timelines.createBranch(input); }
  activateTimelineBranch(runId:string,branchId:string,checkpointId:string|null):void { return this.timelines.activateBranch(runId,branchId,checkpointId); }
  openScheduledSession(input:{runId:string;branchId:string;definitionId:string;ordinal:number;title:string;blockLimit:number;openedStepId?:string|null}):ScheduledSessionInstanceView { return this.timelines.openScheduledSession(input); }
  activeScheduledSession(runId:string,branchId:string):ScheduledSessionInstanceView|undefined { return this.timelines.activeScheduledSession(runId,branchId); }
  incrementScheduledSessionBlocks(instanceId:string):ScheduledSessionInstanceView { return this.timelines.incrementScheduledSessionBlocks(instanceId); }
  completeScheduledSession(input:{instanceId:string;closedStepId:string}):ScheduledSessionInstanceView { return this.timelines.completeScheduledSession(input); }
  insertPhaseCheckpoint(input:NewPhaseCheckpoint):PhaseCheckpointView { return this.timelines.insertCheckpoint(input); }
  phaseCheckpoint(id:string):PhaseCheckpointView|undefined { return this.timelines.checkpoint(id); }
  delegates(runId: string): DelegateView[]  { return this.runs.delegates(runId); }
  preflightCommit(runId: string, attemptId: string, expectedPhase: string, expectedStepSeq: number, expectedStateBeforeHash: string): void  { return this.steps.preflightCommit(runId, attemptId, expectedPhase, expectedStepSeq, expectedStateBeforeHash); }
  commitStep(runId: string, type: string, summary: string, next: { status?: RunStatus; phase: ProceduralPhase; state: unknown; events: Array<Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>>; effects?: CommitEffects; attempt?: { id: string } }): { stepId: string; stepSeq: number }  { return this.steps.commitStep(runId, type, summary, next); }
  latestPublicSeq(runId: string): number  { return this.eventRepository.latestPublicSeq(runId); }
  publicEventLines(runId: string): Array<{ type: string; content: string }>  { return this.eventRepository.publicEventLines(runId); }
  eventSummary(runId: string): { noAction: number; speeches: number; listenerBatches: number; failures: number }  { return this.eventRepository.eventSummary(runId); }
  countEvents(runId: string): number  { return this.eventRepository.countEvents(runId); }
  publicEventsAfter(runId: string, publicSeq: number, limit: number): TraceEvent[]  { return this.eventRepository.publicEventsAfter(runId, publicSeq, limit); }
  latestPublicEvents(runId: string, limit: number): TraceEvent[]  { return this.eventRepository.latestPublicEvents(runId, limit); }
  publicEventIdsThrough(runId: string, sequence: number): string[]  { return this.eventRepository.publicEventIdsThrough(runId, sequence); }
  events(runId: string, visibility?: Visibility): TraceEvent[]  { return this.eventRepository.events(runId, visibility); }
  saveMemory(kind: 'research' | 'notebook', runId: string, delegateId: string, content: string, codePoints: number, stepSeq: number): number  { return this.memory.saveMemory(kind, runId, delegateId, content, codePoints, stepSeq); }
  readMemory(kind: 'research' | 'notebook', runId: string, delegateId: string): { revision:number; content:string; codePoints:number }  { return this.memory.readMemory(kind, runId, delegateId); }
  readMemoryAtStep(kind: 'research' | 'notebook', runId: string, delegateId: string, stepSeq: number): { revision:number; content:string; codePoints:number }  { return this.memory.readMemoryAtStep(kind, runId, delegateId, stepSeq); }
  addSession(runId: string, delegateId: string, phase: 'preparation' | 'conference', generation: number): void {
    // §10: sessions are branch-scoped — resolve the run's current lineage.
    const branch = this.timelines.activeBranch(runId);
    if (!branch) throw new Error('Cannot open an agent session without an active timeline branch.');
    return this.memory.addSession(runId, delegateId, phase, generation, branch.id);
  }
  activeSessionInfo(runId:string,delegateId:string,phase:'preparation'|'conference'):{id:string;cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined {
    // §10: the ACTIVE branch's sessions only — old-branch lineage is
    // preserved but never materializes into prompts.
    const branch = this.timelines.activeBranch(runId);
    if (!branch) return undefined;
    return this.memory.activeSessionInfo(runId, delegateId, phase, branch.id);
  }
  activeSession(runId:string,delegateId:string,phase:'preparation'|'conference'):{cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined {
    // §10: active-lineage selection only.
    const branch = this.timelines.activeBranch(runId);
    if (!branch) return undefined;
    return this.memory.activeSession(runId, delegateId, phase, branch.id);
  }
  advanceSessionCursor(runId:string,delegateId:string,publicSeq:number):void { return this.memory.advanceSessionCursor(runId, delegateId, publicSeq); }
  sessionState(sessionId: string): Record<string, unknown> | null  { return this.memory.sessionState(sessionId); }
  sessionRow(id: string): { id: string; runId: string; kind: string; status: string; stage: string; topic: string; totalSeconds: number; remainingSeconds: number; originType: string; originRefId: string | null; suspendedPhase: string; returnPhase: string; config: Record<string, unknown>; finalState: Record<string, unknown> | null; openedStepId: string | null; closedStepId: string | null; createdAt: string; completedAt: string | null } | undefined  { return this.memory.sessionRow(id); }
  sessionHistory(runId: string): Array<{ id: string; kind: string; status: string; stage: string; topic: string; totalSeconds: number; remainingSeconds: number; originType: string; suspendedPhase: string; returnPhase: string; openedStepId: string | null; closedStepId: string | null; createdAt: string; completedAt: string | null }>  { return this.memory.sessionHistory(runId); }
  insertMany(runId: string, stepSeq: number, motions: Array<{ id: string; proposerDelegateId: string; motionType: string; payload: Record<string, unknown>; payloadHash: string; validity: 'valid' | 'invalid' | 'withdrawn'; rulingCode: string | null; rulingSummary: string | null }>): void  { return this.motions.insertMany(runId, stepSeq, motions); }
  get(runId: string, motionId: string): MotionView | undefined  { return this.motions.get(runId, motionId); }
  listValidForWindow(runId: string, motionIds: string[]): MotionView[]  { return this.motions.listValidForWindow(runId, motionIds); }
  listMotions(runId: string): MotionView[]  { return this.motions.listMotions(runId); }
  compactionCandidate(runId: string): string | undefined  { return this.memory.compactionCandidate(runId); }
  nextAttemptEpoch(runId: string, intendedStepSeq: number): number  { return this.attempts.nextAttemptEpoch(runId, intendedStepSeq); }
  fastHealth(runId: string): { ok: boolean; checks: Record<string, boolean> }  { return this.integrityVerifier.fastHealth(runId); }
  integrity(runId: string, exportRoot?:string): { ok: boolean; checks: Record<string, boolean> }  { return this.integrityVerifier.integrity(runId, exportRoot); }
  acquireLease(runId: string, owner: string, ttlSeconds = 30): boolean  { return this.control.acquireLease(runId, owner, ttlSeconds); }
  releaseLease(runId: string, owner: string): void  { return this.control.releaseLease(runId, owner); }
  getCommand(commandId: string): unknown | undefined  { return this.control.getCommand(commandId); }
  getCommandRecord(commandId: string): { runId: string; type: string; requestHash: string; status: 'accepted' | 'running' | 'completed' | 'failed'; resultJson: string | null; failureJson: string | null } | undefined  { return this.control.getCommandRecord(commandId); }
  failCommand(commandId: string, failure: unknown): void  { return this.control.failCommand(commandId, failure); }
  getCreateRequest(commandId: string): CreateRequestRecord | undefined  { return this.control.getCreateRequest(commandId); }
  reserveCreateRequest(commandId: string, requestHash: string, holderToken: string, nowIso: string, ttlMs: number): { acquired: true; lease: CreateReservationLease } | { acquired: false; record: CreateRequestRecord }  { return this.control.reserveCreateRequest(commandId, requestHash, holderToken, nowIso, ttlMs); }
  takeOverExpiredCreateRequest(commandId: string, requestHash: string, observedHolderToken: string | null, observedGeneration: number, newHolderToken: string, nowIso: string, ttlMs: number): CreateReservationLease | null  { return this.control.takeOverExpiredCreateRequest(commandId, requestHash, observedHolderToken, observedGeneration, newHolderToken, nowIso, ttlMs); }
  completeCreateRequest(lease: CreateReservationLease, result: unknown): boolean  { return this.control.completeCreateRequest(lease, result); }
  failCreateRequest(lease: CreateReservationLease, failure: unknown): boolean  { return this.control.failCreateRequest(lease, failure); }
  renewCreateRequestLease(lease: CreateReservationLease, nowIso: string, ttlMs: number): CreateReservationLease | null  { return this.control.renewCreateRequestLease(lease, nowIso, ttlMs); }
  saveCreateRequest(commandId:string,requestHash:string,result:unknown):void { return this.control.saveCreateRequest(commandId, requestHash, result); }
  providerProbe(providerId:string,model:string,configHash:string):Record<string,unknown>|undefined { return this.control.providerProbe(providerId, model, configHash); }
  startCommand(commandId: string, runId: string, type: string, request: unknown): void  { return this.control.startCommand(commandId, runId, type, request); }
  completeCommand(commandId: string, result: unknown): void  { return this.control.completeCommand(commandId, result); }
  abandonStaged(runId: string): void  { return this.control.abandonStaged(runId); }
  abandonAttemptRecords(runId: string, attemptId: string): void  { return this.control.abandonAttemptRecords(runId, attemptId); }
  markRunRunning(runId: string): void  { return this.runs.markRunRunning(runId); }
  markRunPaused(runId: string): void  { return this.runs.markRunPaused(runId); }
  abandonAttemptActivities(runId: string, attemptId: string): Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>  { return this.activities.abandonAttemptActivities(runId, attemptId); }
  abandonAttemptTraceNodes(runId: string, attemptId: string): void  { return this.activities.abandonAttemptTraceNodes(runId, attemptId); }
  abandonAttemptInvocations(runId: string, attemptId: string): void  { return this.invocations.abandonAttemptInvocations(runId, attemptId); }
  pauseRun(runId: string): void  { return this.runs.pauseRun(runId); }
  failRun(runId: string, message: string): void  { return this.runs.failRun(runId, message); }
  clearRunFailure(runId: string): void  { return this.runs.clearRunFailure(runId); }
  lastStepType(runId: string): string | undefined  { return this.steps.lastStepType(runId); }
  stateAtStep(runId: string, stepSeq: number): Record<string, unknown>  { return this.steps.stateAtStep(runId, stepSeq); }
  listSteps(runId: string): unknown[]  { return this.steps.listSteps(runId); }
  stepRow(runId: string, stepId: string): Record<string, unknown> | undefined  { return this.steps.stepRow(runId, stepId); }
  stepSeqById(runId: string, stepId: string): number | undefined  { return this.steps.stepSeqById(runId, stepId); }
  stepStreamRange(runId: string, stepId: string): { first: number; last: number } | undefined  { return this.steps.stepStreamRange(runId, stepId); }
  previousStateHash(runId: string, stepSeq: number): string | undefined  { return this.steps.previousStateHash(runId, stepSeq); }
  randomDraws(runId: string, stepSeq: number): unknown[]  { return this.motions.randomDraws(runId, stepSeq); }
  upsertInvocation(id: string, runId: string, delegateId: string, reason: string, status: string, stepAttemptId: string | null, activityId: string | null, payloadJson: string, createdAt: string): void  { return this.invocations.upsertInvocation(id, runId, delegateId, reason, status, stepAttemptId, activityId, payloadJson, createdAt); }
  setInvocationStatus(id: string, status: string): void  { return this.invocations.setInvocationStatus(id, status); }
  setInvocationPayload(id: string, payloadJson: string): void  { return this.invocations.setInvocationPayload(id, payloadJson); }
  failInvocation(id: string): void  { return this.invocations.failInvocation(id); }
  invocationById(runId: string, id: string): unknown  { return this.invocations.invocationById(runId, id); }
  invocationByActivity(runId: string, activityId: string): unknown[]  { return this.invocations.invocationByActivity(runId, activityId); }
  listInvocations(runId: string): unknown[]  { return this.invocations.listInvocations(runId); }
  saveProviderMessage(id: string, runId: string, sessionId: string | null, invocationId: string | null, messageOrder: number, role: string, content: string, payloadJson: string | null, rawRequest: string | null, rawResponse: string | null, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void  { return this.invocations.saveProviderMessage(id, runId, sessionId, invocationId, messageOrder, role, content, payloadJson, rawRequest, rawResponse, stepAttemptId, activityId, recordState, createdAt); }
  listProviderMessages(runId: string): unknown[]  { return this.invocations.listProviderMessages(runId); }
  traceMessages(runId: string): unknown[]  { return this.invocations.traceMessages(runId); }
  insertToolCall(id: string, runId: string, invocationId: string, providerCallId: string, name: string, argumentsJson: string, resultJson: string, status: string, idempotencyHash: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void  { return this.invocations.insertToolCall(id, runId, invocationId, providerCallId, name, argumentsJson, resultJson, status, idempotencyHash, stepAttemptId, activityId, recordState, createdAt); }
  toolCallByProviderCallId(runId: string, providerCallId: string): unknown  { return this.invocations.toolCallByProviderCallId(runId, providerCallId); }
  toolCallResult(runId: string, providerCallId: string): string | undefined  { return this.invocations.toolCallResult(runId, providerCallId); }
  updateToolCallResult(runId: string, providerCallId: string, resultJson: string, invocationId: string): void  { return this.invocations.updateToolCallResult(runId, providerCallId, resultJson, invocationId); }
  toolCallInvocationId(runId: string, providerCallId: string): string | undefined  { return this.invocations.toolCallInvocationId(runId, providerCallId); }
  listToolCalls(runId: string): unknown[]  { return this.invocations.listToolCalls(runId); }
  toolCallCount(runId: string, delegateId: string, name: string): number  { return this.invocations.toolCallCount(runId, delegateId, name); }
  traceToolCalls(runId: string): unknown[]  { return this.invocations.traceToolCalls(runId); }
  executedProviderCallIds(runId: string, sessionId: string): string[]  { return this.invocations.executedProviderCallIds(runId, sessionId); }
  saveContextTelemetry(id: string, runId: string, delegateId: string, sessionId: string | null, invocationId: string, estimatedTokens: number, level: string, estimated: number, countMethod: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void  { return this.invocations.saveContextTelemetry(id, runId, delegateId, sessionId, invocationId, estimatedTokens, level, estimated, countMethod, stepAttemptId, activityId, recordState, createdAt); }
  contextByActivity(runId: string, activityId: string): unknown[]  { return this.invocations.contextByActivity(runId, activityId); }
  contextByInvocation(runId: string, invocationId: string): unknown  { return this.invocations.contextByInvocation(runId, invocationId); }
  listContext(runId: string): unknown[]  { return this.invocations.listContext(runId); }
  traceContext(runId: string): unknown[]  { return this.invocations.traceContext(runId); }
  insertAttempt(id: string, runId: string, retryOfAttemptId: string | null, intendedStepSeq: number, phaseBefore: string, resolutionType: string, status: string, workerOwner: string, workerEpoch: number, firstStreamSeq: number, lastStreamSeq: number | null, startedAt: string, finishedAt: string | null, failureJson: string | null, stateBeforeHash: string | null = null, retryOrdinal: number = 1): void  { return this.attempts.insertAttempt(id, runId, retryOfAttemptId, intendedStepSeq, phaseBefore, resolutionType, status, workerOwner, workerEpoch, firstStreamSeq, lastStreamSeq, startedAt, finishedAt, failureJson, stateBeforeHash, retryOrdinal); }
  listExports(runId: string, audience?: 'public' | 'operator_audit' | 'delegate_private'): ExportRow[]  { return this.exportRows.listExports(runId, audience); }
  attemptRow(runId: string, attemptId: string): Record<string, unknown> | undefined  { return this.attempts.attemptRow(runId, attemptId); }
  attemptStatus(attemptId: string): { status: string; worker_owner: string; worker_epoch: number } | undefined  { return this.attempts.attemptStatus(attemptId); }
  attemptStepSeq(attemptId: string, runId: string): number | undefined  { return this.attempts.attemptStepSeq(attemptId, runId); }
  priorAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | undefined  { return this.attempts.priorAttemptId(runId, intendedStepSeq, workerEpoch); }
  nextAttemptOrdinal(runId: string, intendedStepSeq: number, workerEpoch: number): number  { return this.attempts.nextAttemptOrdinal(runId, intendedStepSeq, workerEpoch); }
  abandonAttempt(attemptId: string, finishedAt: string): void  { return this.attempts.abandonAttempt(attemptId, finishedAt); }
  cancelAttempt(attemptId: string, finishedAt: string): void  { return this.attempts.cancelAttempt(attemptId, finishedAt); }
  failAttempt(attemptId: string, finishedAt: string, failureJson: string): void  { return this.attempts.failAttempt(attemptId, finishedAt, failureJson); }
  insertActivity(id: string, runId: string, stepAttemptId: string, committedStepId: string | null, parentActivityId: string | null, retryOfActivityId: string | null, opportunityId: string | null, actorId: string | null, activityType: string, triggerType: string, triggerRef: string | null, status: string, outcomeType: string | null, outcomeRef: string | null, summary: string | null, startedStreamSeq: number, endedStreamSeq: number | null, startedAt: string, completedAt: string | null): void  { return this.activities.insertActivity(id, runId, stepAttemptId, committedStepId, parentActivityId, retryOfActivityId, opportunityId, actorId, activityType, triggerType, triggerRef, status, outcomeType, outcomeRef, summary, startedStreamSeq, endedStreamSeq, startedAt, completedAt); }
  activityRow(runId: string, activityId: string): Record<string, unknown> | undefined  { return this.activities.activityRow(runId, activityId); }
  activityExists(runId: string, activityId: string): boolean  { return this.activities.activityExists(runId, activityId); }
  openTraceNodes(activityId: string): Array<{ id: string; status: string }>  { return this.activities.openTraceNodes(activityId); }
  activityStatus(activityId: string): string | undefined  { return this.activities.activityStatus(activityId); }
  openActivities(attemptId: string, statuses: string[]): Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>  { return this.activities.openActivities(attemptId, statuses); }
  cancelActivity(id: string, completedAt: string): void  { return this.activities.cancelActivity(id, completedAt); }
  failActivity(id: string, completedAt: string, summary: string): void  { return this.activities.failActivity(id, completedAt, summary); }
  rootNodeId(activityId: string): string | null  { return this.activities.rootNodeId(activityId); }
  countActivitiesForStep(runId: string, stepId: string): number  { return this.activities.countActivitiesForStep(runId, stepId); }
  attemptIdForCommittedStep(runId: string, stepId: string): string | undefined  { return this.activities.attemptIdForCommittedStep(runId, stepId); }
  activitiesForStep(runId: string, stepId: string): unknown[]  { return this.activities.activitiesForStep(runId, stepId); }
  insertTraceNode(id: string, runId: string, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: string, status: string, label: string, summary: string | null, inputRefJson: string | null, outputRefJson: string | null, metadataJson: string | null, startedAt: string, completedAt: string | null): void  { return this.activities.insertTraceNode(id, runId, activityId, parentNodeId, ordinal, nodeType, status, label, summary, inputRefJson, outputRefJson, metadataJson, startedAt, completedAt); }
  traceNodeById(nodeId: string): { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined  { return this.activities.traceNodeById(nodeId); }
  completeTraceNode(nodeId: string, status: string, completedAt: string, outputRefJson: string | null): void  { return this.activities.completeTraceNode(nodeId, status, completedAt, outputRefJson); }
  setActiveAttempt(runId: string, attemptId: string, workerOwner: string): void  { return this.control.setActiveAttempt(runId, attemptId, workerOwner); }
  clearActiveAttempt(runId: string, attemptId: string): void  { return this.control.clearActiveAttempt(runId, attemptId); }
  /** Phase B (§11): atomic control-row check for attempt activation. */
  controlPermitsAttemptOpening(runId: string, expectRunning: boolean): boolean  { return this.control.controlPermitsAttemptOpening(runId, expectRunning); }
  insertSourceAccess(id: string, runId: string, delegateId: string, sessionId: string | null, kind: string, query: string, resultIdsJson: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void  { return this.scenarios.insertSourceAccess(id, runId, delegateId, sessionId, kind, query, resultIdsJson, stepAttemptId, activityId, recordState, createdAt); }
  searchSources(runId: string, ftsQuery: string, maxResults: number): Array<{ source_id: string; title: string; chunk_index: number; text: string }>  { return this.scenarios.searchSources(runId, ftsQuery, maxResults); }
  readSourceChunk(runId: string, sourceId: string, chunkIndex: number): { text: string; title: string } | undefined  { return this.scenarios.readSourceChunk(runId, sourceId, chunkIndex); }
  traceInvocations(runId: string): unknown[]  { return this.invocations.traceInvocations(runId); }
  traceSessions(runId: string): unknown[]  { return this.memory.traceSessions(runId); }
  runtimeEventsRange(runId: string, afterStreamSeq: number, upToStreamSeq: number): unknown[]  { return this.eventRepository.runtimeEventsRange(runId, afterStreamSeq, upToStreamSeq); }
  listProviderProbes(): unknown[]  { return this.control.listProviderProbes(); }
  saveProviderProbe(id: string, providerId: string, model: string, configHash: string, endpointOrigin: string, capabilityJson: string, createdAt: string): void  { return this.control.saveProviderProbe(id, providerId, model, configHash, endpointOrigin, capabilityJson, createdAt); }
  providerCredential(providerId: string): { apiKey: string; updatedAt: string } | undefined  { return this.control.providerCredential(providerId); }
  saveProviderCredential(providerId: string, apiKey: string, nowIso: string): void  { return this.control.saveProviderCredential(providerId, apiKey, nowIso); }
  clearProviderCredential(providerId: string): void  { return this.control.clearProviderCredential(providerId); }
  webSearchCredential(providerId: string): { apiKey: string; updatedAt: string } | undefined  { return this.control.webSearchCredential(providerId); }
  saveWebSearchCredential(providerId: string, apiKey: string, nowIso: string): void  { return this.control.saveWebSearchCredential(providerId, apiKey, nowIso); }
  clearWebSearchCredential(providerId: string): void  { return this.control.clearWebSearchCredential(providerId); }
  setting(settingId: string): { value: string; updatedAt: string } | undefined  { return this.control.setting(settingId); }
  setSetting(settingId: string, value: string, nowIso: string): void  { return this.control.setSetting(settingId, value, nowIso); }
  clearSetting(settingId: string): void  { return this.control.clearSetting(settingId); }
  scenarioSnapshot(runId: string): { id: string; scenario_id: string; hash: string; content: unknown }  { return this.scenarios.scenarioSnapshot(runId); }
  sourceDocuments(snapshotId: string): Array<{ id: string; title: string; text: string; hash: string }>  { return this.scenarios.sourceDocuments(snapshotId); }
  recordExport(runId: string, exportId: string, fileHashes: Map<string, string>, createdAt: string, audience: 'public' | 'operator_audit' | 'delegate_private' = 'operator_audit'): void  { return this.exportRows.recordExport(runId, exportId, fileHashes, createdAt, audience); }
  votesForRun(runId: string): unknown[]  { return this.motions.votesForRun(runId); }
  tableRows(runId: string, key: ExportTableKey): unknown[]  { return this.exportRows.tableRows(runId, key); }
  iterateTableRows(runId: string, key: ExportTableKey, options?: { publicOnly?: boolean; authoritative?: boolean }): IterableIterator<Record<string, unknown>>  { return this.exportRows.iterateTableRows(runId, key, options); }
  iterateVotesForRun(runId: string): IterableIterator<Record<string, unknown>>  { return this.motions.iterateVotesForRun(runId); }
  iteratePublicEventLines(runId: string): IterableIterator<{ type: string; content: string }>  { return this.exportRows.iteratePublicEventLines(runId); }
  iterateSourceDocuments(snapshotId: string): IterableIterator<{ id: string; title: string; text: string; hash: string }>  { return this.exportRows.iterateSourceDocuments(snapshotId); }
  iterateDelegateMessages(runId: string, delegateId: string): IterableIterator<Record<string, unknown>>  { return this.exportRows.iterateDelegateMessages(runId, delegateId); }
  roomRow(runId: string, roomId: string): Record<string, unknown> | undefined  { return this.substream.roomRow(runId, roomId); }
  loadUnmoderatedCycleSnapshot(runId: string, parentSessionId: string, cycle: number): {
    rooms: Array<Record<string, unknown>>;
    memberships: Array<Record<string, unknown>>;
    presence: Array<Record<string, unknown>>;
    runtime: Array<Record<string, unknown>>;
    budgets: Array<Record<string, unknown>>;
    latestMessages: Array<Record<string, unknown>>;
    opportunities: Array<Record<string, unknown>>;
    schedulerDecisionCount: number;
    wakes: Array<{ room_id: string; delegate_id: string; count: number }>;
    workspaceLinks: Array<Record<string, unknown>>;
    documents: Array<Record<string, unknown>>;
    documentRevisions: Array<Record<string, unknown>>;
    documentCount: number;
  }  { return this.substream.loadUnmoderatedCycleSnapshot(runId, parentSessionId, cycle); }
  loadRoomPromptContext(runId: string, roomId: string, delegateId: string): {
    room: Record<string, unknown> | undefined;
    membership: Record<string, unknown> | undefined;
    presence: Record<string, unknown> | undefined;
    runtime: Record<string, unknown> | undefined;
    latestMessage: Record<string, unknown> | undefined;
    primaryDocumentRevision: number | null;
    discoverableRooms: Array<{ id: string; title: string; access: string }>;
  }  { return this.substream.loadRoomPromptContext(runId, roomId, delegateId); }
  roomRows(runId: string): Array<Record<string, unknown>>  { return this.substream.roomRows(runId); }
  insertChairCommand(record: { id: string; runId: string; commandType: string; payload: unknown; requestHash: string; expectedStepSeq: number; expectedPhase: string; expectedControlRevision: number; expectedActiveSessionId: string | null; status: 'accepted' }): void  { return this.chair.insertChairCommand(record); }
  claimChairCommand(runId: string, expectations: { stepSeq: number; phase: string; activeSessionId: string | null }): Record<string, unknown> | undefined  { return this.chair.claimChairCommand(runId, expectations); }
  rejectStaleChairCommands(runId: string, currentStepSeq: number): number  { return this.chair.rejectStaleChairCommands(runId, currentStepSeq); }
  releaseRunningChairCommand(runId: string): void  { return this.chair.releaseRunningChairCommand(runId); }
  chairCommandRow(id: string): Record<string, unknown> | undefined  { return this.chair.chairCommandRow(id); }
  listChairCommands(runId: string): Array<Record<string, unknown>>  { return this.chair.listChairCommands(runId); }
  insertDelegateMessageDelivery(record: { id: string; runId: string; messageId: string; recipientDelegateId: string | null; recipientKind: string; deliveredStepId: string }): void  { return this.participation.insertDelegateMessageDelivery(record); }
  delegateMessageDeliveryRows(runId: string): Array<Record<string, unknown>>  { return this.participation.delegateMessageDeliveryRows(runId); }
  insertDelegateMessage(record: { id: string; runId: string; contextKind: string; contextId: string | null; senderDelegateId: string; recipientKind: string; recipientJson: string; subject: string | null; text: string; textHash: string; authorControllerType: string; authorPrincipalId: string | null; authorInvocationId: string | null; authorCommandId: string | null; committedStepId: string }): void  { return this.participation.insertDelegateMessage(record); }
  delegateMessageRows(runId: string, delegateId?: string): Array<Record<string, unknown>>  { return this.participation.delegateMessageRows(runId, delegateId); }
  insertDelegateControlAssignment(record: { id: string; runId: string; delegateId: string; controllerType: string; principalId: string | null; agentProfileId: string | null; activeFromStepSeq: number; activeThroughStepSeq: number | null; status: 'scheduled' | 'active' | 'ended' }): void  { return this.participation.insertDelegateControlAssignment(record); }
  controlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>>  { return this.participation.controlAssignmentRows(runId, delegateId); }
  effectiveControlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>>  { return this.participation.effectiveControlAssignmentRows(runId, delegateId); }
  setControlAssignmentEnded(assignmentId: string, activeThroughStepSeq: number): void  { return this.participation.setControlAssignmentEnded(assignmentId, activeThroughStepSeq); }
  principalGrantRows(principalId: string): Array<{ run_id: string; delegate_id: string; controller_type: string }>  { return this.participation.principalGrantRows(principalId); }
  latestCommittedStepId(runId: string): string | null  { return this.steps.latestCommittedStepId(runId); }
  insertParticipationWindow(record: { id: string; runId: string; kind: string; phase: string; sessionId: string | null; settlementPolicy: string; status: 'open' | 'ready_to_settle' | 'settling' | 'settled' | 'cancelled' | 'expired'; openedStepId: string | null; revision?: number; requiredDelegateIds?: string; toolOpportunityId?: string | null; contextVersion?: number; contextJson?: string }): void  { return this.participation.insertParticipationWindow(record); }
  participationWindowRows(runId: string, status?: string): Array<Record<string, unknown>>  { return this.participation.participationWindowRows(runId, status); }
  insertDelegateActionSubmission(record: { id: string; runId: string; opportunityId: string; delegateId: string; actionType: string; payloadJson: string; payloadHash: string; expectedStepSeq: number; expectedPhase: string; expectedSessionId: string | null; expectedOpportunityRevision: number; expectedContextVersion: number; principalId: string; commandId: string; status: 'received' | 'validated' | 'rejected' | 'consumed' }): void  { return this.participation.insertDelegateActionSubmission(record); }
  settleParticipationWindow(windowId: string, status: string, closedStepId: string | null): void  { return this.participation.settleParticipationWindow(windowId, status, closedStepId); }
  updateSubmissionStatus(submissionId: string, status: 'validated' | 'rejected' | 'consumed', committedStepId: string | null): void  { return this.participation.updateSubmissionStatus(submissionId, status, committedStepId); }
  submissionResponderSets(runId: string): Map<string, string[]>  { return this.participation.submissionResponderSets(runId); }
  activeRunIds(): string[]  { return this.runs.activeRunIds(); }
  opportunityRow(runId: string, opportunityId: string): Record<string, unknown> | undefined  { return this.participation.opportunityRow(runId, opportunityId); }
  documentHead(runId: string, documentId: string): Record<string, unknown> | undefined  { return this.substream.documentHead(runId, documentId); }
  countActiveRoomMembers(runId: string, roomId: string): number  { return this.substream.countActiveRoomMembers(runId, roomId); }
  activeMembersByRoom(runId: string): Array<{ roomId: string; n: number }>  { return this.substream.activeMembersByRoom(runId); }
  activityStatuses(activityIds: string[]): Array<{ id: string; status: string }>  { return this.activities.activityStatuses(activityIds); }
  openedStepSeq(stepId: string): number | undefined  { return this.steps.openedStepSeq(stepId); }
  latestAbandonedAttempt(runId: string, intendedStepSeq: number): { id: string } | undefined  { return this.attempts.latestAbandonedAttempt(runId, intendedStepSeq); }
  updateRunConfig(runId: string, config: unknown): void  { return this.runs.updateRunConfig(runId, config); }
  presentationSessionsForDocument(runId: string, documentId: string): Array<{ id: string; status: string; stage: string }>  { return this.memory.presentationSessionsForDocument(runId, documentId); }
  controlRevision(runId: string): number | undefined  { return this.control.controlRevision(runId); }
  attemptCountForStep(runId: string, intendedStepSeq: number): number  { return this.attempts.attemptCountForStep(runId, intendedStepSeq); }
  sessionsForRun(runId: string): Array<Record<string, unknown>>  { return this.memory.sessionsForRun(runId); }
  documentsForRun(runId: string): Array<Record<string, unknown>>  { return this.substream.documentsForRun(runId); }
  stepSeqByStepId(runId: string): Array<{ id: string; step_seq: number }>  { return this.steps.stepSeqByStepId(runId); }
  // Phase G (§47): verification reads — application never touches SQL
  // directly; these keep substream verification behind the persistence layer.
  committeeDocumentRevisionRows(runId: string): Array<{ document_id: string; revision: number }>  { return this.substream.committeeDocumentRevisionRows(runId); }
  substreamCommittedRows(runId: string): Array<Record<string, unknown>>  { return this.substream.substreamCommittedRows(runId); }
  traceEventPayloads(runId: string, eventType: string): string[]  { return this.eventRepository.traceEventPayloads(runId, eventType); }
  cycleSettledRows(runId: string): Array<{ event_seq: number; payload_json: string }>  { return this.eventRepository.cycleSettledRows(runId); }
  submissionRows(runId: string, delegateId?: string): Array<Record<string, unknown>>  { return this.participation.submissionRows(runId, delegateId); }
  consumedResponderSets(runId: string, windowIds: string[]): Map<string, Set<string>>  { return this.participation.consumedResponderSets(runId, windowIds); }
  validatedSubmissionResponderSets(runId: string, windowIds: string[]): Map<string, Set<string>>  { return this.participation.validatedSubmissionResponderSets(runId, windowIds); }
  openRoomOpportunityResponders(runId: string, windowIds: string[]): Map<string, Set<string>>  { return this.participation.openRoomOpportunityResponders(runId, windowIds); }
  effectiveControllers(runId: string, delegateIds: string[]): Map<string, string>  { return this.participation.effectiveControllers(runId, delegateIds); }
  insertDelegateSuggestion(record: { id: string; runId: string; delegateId: string; actionType: string; windowId: string; toolName: string; argumentsJson: string; createdAt: string }): void  { return this.participation.insertDelegateSuggestion(record); }
  suggestionRows(runId: string, delegateId?: string): Array<Record<string, unknown>>  { return this.participation.suggestionRows(runId, delegateId); }
  draftQuestionRows(runId: string, sessionId?: string): Array<Record<string, unknown>>  { return this.chair.draftQuestionRows(runId, sessionId); }
  roomMessages(runId: string, roomId?: string): Array<Record<string, unknown>>  { return this.substream.roomMessages(runId, roomId); }
  roomMessagesAfter(runId: string, roomId: string, afterRoomSeq: number, limit: number): Array<Record<string, unknown>>  { return this.substream.roomMessagesAfter(runId, roomId, afterRoomSeq, limit); }
  roomMessagesTail(runId: string, roomId: string, limit: number): Array<Record<string, unknown>>  { return this.substream.roomMessagesTail(runId, roomId, limit); }
  roomMessagesBefore(runId: string, roomId: string, beforeRoomSeq: number, limit: number): Array<Record<string, unknown>>  { return this.substream.roomMessagesBefore(runId, roomId, beforeRoomSeq, limit); }
  roomLatestSeq(runId: string, roomId: string): number  { return this.substream.roomLatestSeq(runId, roomId); }
  roomMemberships(runId: string, roomId?: string): Array<Record<string, unknown>>  { return this.substream.roomMemberships(runId, roomId); }
  roomPresence(runId: string): Array<Record<string, unknown>>  { return this.substream.roomPresence(runId); }
  roomRuntimeRows(runId: string, roomId?: string): Array<Record<string, unknown>>  { return this.substream.roomRuntimeRows(runId, roomId); }
  roomCycleBudgets(runId: string, roomId?: string): Array<Record<string, unknown>>  { return this.substream.roomCycleBudgets(runId, roomId); }
  roomCycleBudgetsFor(runId: string, roomId: string, cycle: number): Array<Record<string, unknown>>  { return this.substream.roomCycleBudgetsFor(runId, roomId, cycle); }
  roomSchedulerDecisions(runId: string): Array<Record<string, unknown>>  { return this.substream.roomSchedulerDecisions(runId); }
  roomWakes(runId: string): Array<Record<string, unknown>>  { return this.substream.roomWakes(runId); }
  workspaceLinks(runId: string, roomId?: string): Array<Record<string, unknown>>  { return this.substream.workspaceLinks(runId, roomId); }
  roomOpportunities(runId: string, statuses?: string[]): Array<Record<string, unknown>>  { return this.participation.roomOpportunities(runId, statuses); }
  roomOpportunitiesForDelegate(runId: string, delegateId: string, roomId: string, statuses: string[]): Array<Record<string, unknown>>  { return this.participation.roomOpportunitiesForDelegate(runId, delegateId, roomId, statuses); }
  countActiveRooms(runId: string, sessionId: string | null): number  { return this.substream.countActiveRooms(runId, sessionId); }
  countRoomsCreatedByDelegate(runId: string, delegateId: string, sessionId: string | null): number  { return this.substream.countRoomsCreatedByDelegate(runId, delegateId, sessionId); }
  applyRoomEffects(runId: string, effects: CommitEffects): void  { return this.substream.applyRoomEffects(runId, effects); }
  submitOpportunity(runId: string, opportunityId: string, submissionJson: string, stepSeq: number): void  { return this.substream.submitOpportunity(runId, opportunityId, submissionJson, stepSeq); }
}

export {
  DefaultClock,
  DeterministicIdGenerator,
  SqliteDocumentRepository,
  SqliteActivityRepository,
  SqliteRunControlRepository,
  SqliteRunRepository,
  SqliteRuntimeEventStore,
  SqliteStepAttemptRepository,
  SqliteStreamMomentRepository,
  SqliteProjectionEffectRepository,
  SqliteTraceRepository,
  SqliteWorkerLeaseRepository,
} from './repositories.js';
export type { Sqlite as SqliteConnection } from './repositories.js';
export { encodeMomentCursor, decodeMomentCursor } from './repositories.js';
export { IdentityRepository, IDENTITY_NAMESPACES } from './identity-repository.js';
export type { IdentityNamespace } from './identity-repository.js';
export type { MomentCursor } from './repositories.js';
export { EXPORT_TABLES, DOCUMENT_CHILD_TABLE_KEYS } from './export-registry.js';
export type { ExportTableKey, ExportTableDescriptor } from './export-registry.js';
// Local re-export (already imported above for the delegation signatures) —
// avoids a duplicate import statement of control-repository.js.
export type { CreateReservationLease, CreateRequestRecord };
// Phase D: conference-operations port + row types (imported above for the
// HarnessDatabase delegation field).
export type { ConferenceOperationsRepository, CrisisUpdateRow };

export { RunRepository } from './run-repository.js';
export { ScenarioRepository } from './scenario-repository.js';
export { StepRepository } from './step-repository.js';
export { AttemptRepository } from './attempt-repository.js';
export { ActivityRepository } from './activity-repository.js';
export { InvocationRepository } from './invocation-repository.js';
export { EventRepository } from './event-repository.js';
export { MemoryRepository } from './memory-repository.js';
export { ControlRepository } from './control-repository.js';
export { ParticipationRepository } from './participation-repository.js';
export { SubstreamRepository } from './substream-repository.js';
export { ChairRepository } from './chair-repository.js';
export { MotionRepository } from './motion-repository.js';
export { ExportRowSource } from './export-row-source.js';
export type { ExportRow } from './export-row-source.js';
export { IntegrityVerifier } from './integrity-verifier.js';
export { SqliteDatabaseKernel } from './database.js';
export { DocumentTemplateRepository } from './document-template-repository.js';
export type { DocumentTemplateInput } from './document-template-repository.js';
export { PreparationRepository } from './preparation-repository.js';
