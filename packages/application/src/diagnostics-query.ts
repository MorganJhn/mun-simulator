/**
 * DiagnosticsQueryService (§14 Phase 9) — health/integrity, scenario listing,
 * and the run inspection queries (state, steps, invocations, provider calls,
 * tool calls, context, traces, activity/step detail).
 */
import { readdirSync } from 'node:fs';
import { HarnessDatabase, SqliteTraceRepository } from '../../persistence/src/index.js';
import { invalidateScenarioCache, loadScenario, saveScenarioDraft, scenarioToEditorDraft, validateScenarioExtensionReferences, type ConferenceSchedule, type DelegationTypeDefinition, type DraftResolutionPolicy, type ProcedureComponentInstance, type ScenarioEditorDraft, type ScenarioRunDefaults, type ScenarioToolPolicy } from '../../scenario/src/index.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/registry.js';
import { parseRunTraces, type InvocationTrace } from '../../traces/src/index.js';
import { activityView, attemptView, contextView, invocationView, randomDrawView, runtimeEventView, stepView } from './view-models.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';

export class DiagnosticsQueryService {
  constructor(private readonly store: HarnessDatabase, private readonly scenarioRoot: string, private readonly exportRoot: string, private readonly extensions?: HarnessExtensionRegistry) {}

  integrity(runId:string):ReturnType<HarnessDatabase['integrity']>{return this.store.integrity(runId,this.exportRoot);}
  /** §audit PERF-09: cheap per-run health for interactive surfaces. */
  fastHealth(runId:string):ReturnType<HarnessDatabase['fastHealth']>{return this.store.fastHealth(runId);}
  listScenarios():Array<{id:string;name:string;committee:string;agenda:string;knowledgeCutoff:string;defaultSeed:string;delegates:number;delegations:string[];procedure:{allowedMotions:string[];allowPointsOfInformation:boolean;maxSessions:number|null};delegationTypes:DelegationTypeDefinition[];procedureComponents:ProcedureComponentInstance[];toolPolicy:ScenarioToolPolicy;runDefaults:ScenarioRunDefaults;conferenceSchedule:ConferenceSchedule;draftResolutionPolicy:DraftResolutionPolicy}>{
    return readdirSync(this.scenarioRoot,{withFileTypes:true})
      .filter((entry)=>entry.isDirectory()&&/^[a-z0-9][a-z0-9-]{0,127}$/.test(entry.name))
      .map((entry)=>loadScenario(this.scenarioRoot,entry.name))
      .sort((left,right)=>left.id.localeCompare(right.id))
      .map((scenario)=>({
        id:scenario.id,
        name:scenario.name,
        committee:scenario.committee,
        agenda:scenario.agenda,
        knowledgeCutoff:scenario.knowledgeDate,
        defaultSeed:scenario.defaultSeed,
        delegates:scenario.delegations.length,
        delegations:[...scenario.delegations],
        procedure:{allowedMotions:[...scenario.procedure.allowedMotionTypes],allowPointsOfInformation:scenario.procedure.allowPointsOfInformation,maxSessions:scenario.procedure.completion.maxSessions},
        delegationTypes:structuredClone(scenario.delegationTypes),
        procedureComponents:structuredClone(scenario.procedureComponents),
        toolPolicy:structuredClone(scenario.toolPolicy),
        runDefaults:{documentTemplateIds:{...scenario.runDefaults.documentTemplateIds},messaging:{...scenario.runDefaults.messaging},diplomacy:{...scenario.runDefaults.diplomacy},limits:{...scenario.runDefaults.limits},providerResilience:{...scenario.runDefaults.providerResilience}},
        conferenceSchedule:structuredClone(scenario.conferenceSchedule),
        draftResolutionPolicy:structuredClone(scenario.draftResolutionPolicy),
      }));
  }
  getScenarioDraft(scenarioId:string):ScenarioEditorDraft { try{return scenarioToEditorDraft(loadScenario(this.scenarioRoot,scenarioId));}catch(error){if(error instanceof Error&&/ENOENT|not found|Missing scenario/i.test(error.message))throw new NotFoundError('Scenario not found');throw error;} }
  saveScenarioDraft(input:ScenarioEditorDraft,mode:'create'|'update'):ScenarioEditorDraft { try{if(this.extensions)validateScenarioExtensionReferences(input,this.extensions.catalog());const saved=saveScenarioDraft(this.scenarioRoot,input,mode);invalidateScenarioCache(this.scenarioRoot);return scenarioToEditorDraft(loadScenario(this.scenarioRoot,saved.id));}catch(error){const known=error as Error&{code?:string};if(known.code==='scenario_conflict')throw new ConflictError(known.message,'scenario_conflict');if(known.code==='scenario_not_found')throw new NotFoundError(known.message,'scenario_not_found');throw new ValidationError(known.message,known.code??'invalid_scenario');} }
  getState(runId:string,stepSeq?:number):Record<string,unknown>{if(!this.store.getRun(runId))throw new NotFoundError('Run not found');if(stepSeq===undefined)return this.store.state(runId);return this.store.stateAtStep(runId,stepSeq);}
  /** §19: committed session history that needed structural repair at materialization. */
  sessionHistoryRepairs(runId:string):Array<{sessionId:string;delegateId:string;phase:string;branchId:string;repairs:number}>{if(!this.store.getRun(runId))throw new NotFoundError('Run not found');return this.store.db.prepare('SELECT s.id AS sessionId,s.delegate_id AS delegateId,s.phase,s.branch_id AS branchId,COUNT(hr.message_id) AS repairs FROM agent_sessions s JOIN agent_session_history_repairs hr ON hr.session_id=s.id WHERE s.run_id=? GROUP BY s.id ORDER BY repairs DESC').all(runId) as Array<{sessionId:string;delegateId:string;phase:string;branchId:string;repairs:number}>;}
  listSteps(runId:string):unknown[]{return this.store.listSteps(runId);}
  listInvocations(runId:string):unknown[]{return this.store.listInvocations(runId);}
  listProviderCalls(runId:string):unknown[]{return this.store.listProviderMessages(runId);}
  listToolCalls(runId:string):unknown[]{return this.store.listToolCalls(runId);}
  listContext(runId:string):unknown[]{return this.store.listContext(runId);}
  traces(runId:string):InvocationTrace[]{return parseRunTraces({messages:this.store.traceMessages(runId) as never, toolCalls:this.store.traceToolCalls(runId) as never, invocations:this.store.traceInvocations(runId) as never, context:this.store.traceContext(runId) as never, sessions:this.store.traceSessions(runId) as never});}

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
}
