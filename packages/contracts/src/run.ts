import { Type, type Static } from '@sinclair/typebox';

import { MockScriptingMotionSchema, type MotionInput } from './motions.js';
import { OpaqueId } from './api.js';
import { CustomProviderProtocolSchema, type CustomProviderProtocol } from './providers.js';
import { SourceSearchRunConfigSchema, type SourceSearchRunConfig } from './source-search.js';

export const RunStatus = Type.Union([
  Type.Literal('created'), Type.Literal('running'),
  Type.Literal('paused'), Type.Literal('completed'), Type.Literal('failed')
]);
export const ProceduralPhase = Type.Union([
  Type.Literal('preparation'), Type.Literal('preparation_review'), Type.Literal('conference_reset'),
  Type.Literal('roll_call'), Type.Literal('gsl'),
  Type.Literal('motion_window'), Type.Literal('motion_validation'), Type.Literal('motion_ballot'),
  Type.Literal('session_execution'), Type.Literal('note_passing'), Type.Literal('backroom_diplomacy'), Type.Literal('crisis_response'),
  Type.Literal('session_hold'), Type.Literal('substantive_voting'), Type.Literal('run_complete')
]);
export type RunStatus = Static<typeof RunStatus>;
export type ProceduralPhase = Static<typeof ProceduralPhase>;
export type Visibility = 'public' | 'delegate_private' | 'system' | 'debug';
export type MockProfile = 'happy_path' | 'no_action' | 'fault_injection';
export type InvocationReason = 'preparation_research' | 'preparation_finalize' | 'note_passing' | 'backroom_diplomacy' | 'crisis_response' | 'motion_intent' | 'procedural_vote' | 'floor_intent' | 'recognized_speech' | 'listen_to_utterance' | 'formal_point' | 'answer_directed_point' | 'substream_room_turn' | 'substream_direct_response' | 'substream_document_conflict' | 'cotw_floor_intent' | 'cotw_speech' | 'cotw_listen' | 'draft_resolution_presentation' | 'draft_resolution_question' | 'draft_resolution_answer' | 'roll_call' | 'gsl_request' | 'gsl_speech';
export type MessagingSchedule = { enabled: boolean; mode: 'all_at_interval' | 'round_robin'; intervalTurns: number };
export type DiplomacySchedule = { enabled: boolean; intervalTurns: number; delegatesPerRound: number };
export interface RunConfig { scenarioId: string; seed: string; mode: 'mock' | 'provider'; mockProfile: MockProfile; rosterSize: number; provider: { id?: string; endpoint:string; model: string; reasoningEffort: string; timeoutSeconds: number; opportunityTimeoutSeconds:number; concurrency: number; maxAttempts?: number; streamingIdleTimeoutSeconds?: number; customProvider?: { baseUrl: string; protocol: CustomProviderProtocol }; /** §audit SEC-01: credential binding policy; 'opencode_go' default. */ credentialSource?: 'opencode_go' | 'none' | 'explicit_dev'; /** §corrective S6: NON-SECRET id of a server-configured credential profile. The secret lives in the environment (MUN_CREDENTIAL_PROFILE_<ID>); only the id is persisted, so explicit_dev runs survive restarts. */ credentialProfileId?: string }; limits: { preparationContinuations: number; preparationGeneratedTokens?: number; sourceReads: number; bankCodePoints: number; notebookCodePoints: number; conferenceContinuations: number; speechRate: number }; messaging?: MessagingSchedule; diplomacy?: DiplomacySchedule; /** §Phase-4: deterministic mock scripting (e.g. the unmoderated motion) for API/CLI runs. */ mockScripting?: { motionByRosterPosition?: Partial<Record<number, MotionInput>> }; delegateModels?: Record<string, string>; roleModels?: { chair?: string; monitor?: string }; sourceSearch?: SourceSearchRunConfig; }
export interface TraceEvent { id: string; stepId: string; eventSeq: number; publicSeq: number | null; visibility: Visibility; type: string; actorId: string | null; content: string; payload: Record<string, unknown>; createdAt: string; }
export interface RunView { id: string; status: RunStatus; phase: ProceduralPhase; stepSeq: number; seed: string; mode: 'mock' | 'provider'; config: RunConfig; activeBranchId?: string | null; activeCheckpointId?: string | null; createdAt: string; updatedAt: string; }
export interface DelegateView { id: string; country: string; rosterPosition: number; speakingCount: number; }
const ProviderOverridesSchema = Type.Object({
  id: Type.Optional(Type.String({ minLength: 3, maxLength: 128 })),
  endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  /** §audit SEC-01: credential binding policy. 'opencode_go' attaches the
   * server-held key only to approved origins; 'none' sends no credential;
   * 'explicit_dev' uses a caller-supplied apiKey on loopback/dev origins
   * only. */
  credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])),
  /** §audit SEC-01: explicit credential for credentialSource 'explicit_dev'
   * only. Never persisted. */
  apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  /** §corrective S6: NON-SECRET id of a server-configured credential
   * profile. The secret is resolved from MUN_CREDENTIAL_PROFILE_<ID> at
   * engine-construction time — only the id is persisted, so a run survives
   * an application restart without re-supplying the key. */
  credentialProfileId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' })),
  customProvider: Type.Optional(Type.Object({ baseUrl: Type.String({ minLength: 1, maxLength: 2048 }), protocol: CustomProviderProtocolSchema }, { additionalProperties: false })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
  opportunityTimeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  maxAttempts: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
  streamingIdleTimeoutSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 600 })),
}, { additionalProperties: false });
const LimitOverridesSchema = Type.Object({
  preparationContinuations: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  preparationGeneratedTokens: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 2_000_000 })),
  sourceReads: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  bankCodePoints: Type.Optional(Type.Integer({ minimum: 1, maximum: 64000 })),
  notebookCodePoints: Type.Optional(Type.Integer({ minimum: 1, maximum: 32000 })),
  conferenceContinuations: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  speechRate: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 }))
}, { additionalProperties: false });
const MessagingScheduleSchema = Type.Object({
  enabled: Type.Boolean(),
  mode: Type.Union([Type.Literal('all_at_interval'), Type.Literal('round_robin')]),
  intervalTurns: Type.Integer({ minimum: 1, maximum: 100 }),
}, { additionalProperties: false });
const DiplomacyScheduleSchema = Type.Object({
  enabled: Type.Boolean(),
  intervalTurns: Type.Integer({ minimum: 1, maximum: 100 }),
  delegatesPerRound: Type.Integer({ minimum: 1, maximum: 50 }),
}, { additionalProperties: false });

export const CreateRunSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1, maxLength: 128 }),
  seed: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  mode: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('provider')])),
  mockProfile: Type.Optional(Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')])),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  provider: Type.Optional(ProviderOverridesSchema),
  limits: Type.Optional(LimitOverridesSchema),
  messaging: Type.Optional(MessagingScheduleSchema),
  diplomacy: Type.Optional(DiplomacyScheduleSchema),
  documentTemplateIds: Type.Optional(Type.Object({
    position_paper: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    working_paper: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    draft_resolution: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  }, { additionalProperties: false })),
  mockScripting: Type.Optional(Type.Object({ motionByRosterPosition: Type.Optional(Type.Record(Type.String(), MockScriptingMotionSchema)) }, { additionalProperties: false })),
  delegateModels: Type.Optional(Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 256 }))),
  roleModels: Type.Optional(Type.Object({ chair: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), monitor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })) }, { additionalProperties: false })),
  sourceSearch: Type.Optional(SourceSearchRunConfigSchema)
}, { additionalProperties: false });
export const ProviderProbeSchema = Type.Object({
  id: Type.Optional(Type.String({ minLength: 3, maxLength: 128 })), mode: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('provider')])), mockProfile: Type.Optional(Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')])), endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })), credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])), apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })), credentialProfileId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' })), model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 }))
}, { additionalProperties: false });
export const CommandSchema = Type.Object({ commandId: Type.String({ minLength: 1, maxLength: 128 }), type: Type.Union([Type.Literal('advance_one_step'), Type.Literal('run_to_pause'), Type.Literal('pause'), Type.Literal('recover'), Type.Literal('export')]) }, { additionalProperties: false });
const CustomProviderRunSnapshotSchema = Type.Object({
  baseUrl: Type.String({ minLength: 1, maxLength: 2048 }),
  protocol: CustomProviderProtocolSchema,
}, { additionalProperties: false });
export const RunConfigSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1, maxLength: 128 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), mockProfile: Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')]), rosterSize: Type.Integer({ minimum: 1 }),
  provider: Type.Object({ id: Type.Optional(Type.String()), endpoint: Type.String(), model: Type.String(), reasoningEffort: Type.String(), timeoutSeconds: Type.Integer(), opportunityTimeoutSeconds: Type.Integer(), concurrency: Type.Integer(), maxAttempts: Type.Optional(Type.Integer()), streamingIdleTimeoutSeconds: Type.Optional(Type.Integer()), customProvider: Type.Optional(CustomProviderRunSnapshotSchema), credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])), credentialProfileId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' })) }, { additionalProperties: false }),
  limits: Type.Object({ preparationContinuations: Type.Integer(), preparationGeneratedTokens: Type.Optional(Type.Integer()), sourceReads: Type.Integer(), bankCodePoints: Type.Integer(), notebookCodePoints: Type.Integer(), conferenceContinuations: Type.Integer(), speechRate: Type.Integer() }),
  messaging: Type.Optional(MessagingScheduleSchema),
  diplomacy: Type.Optional(DiplomacyScheduleSchema),
  delegateModels: Type.Optional(Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 256 }))),
  roleModels: Type.Optional(Type.Object({ chair: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), monitor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })) }, { additionalProperties: false })),
  sourceSearch: Type.Optional(SourceSearchRunConfigSchema)
}, { additionalProperties: false });
export const RunViewSchema = Type.Object({ id: OpaqueId(), status: RunStatus, phase: ProceduralPhase, stepSeq: Type.Integer({ minimum: 0 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), config: RunConfigSchema, activeBranchId: Type.Union([OpaqueId(), Type.Null()]), activeCheckpointId: Type.Union([OpaqueId(), Type.Null()]), createdAt: Type.String(), updatedAt: Type.String() }, { additionalProperties: false });

/** §corrective S13 (§15.1/15.2): the WIRE run-config shape. Internal
 * `RunConfig` carries fields that must never silently reach the wire
 * (mockScripting is deterministic script data persisted for replay, not a
 * client contract) — every route crossing the API boundary converts through
 * `toRunViewResponse`, never relying on implicit serializer stripping. */
export interface RunConfigResponse {
  scenarioId: string; seed: string; mode: 'mock' | 'provider'; mockProfile: MockProfile; rosterSize: number;
  provider: { id?: string; endpoint: string; model: string; reasoningEffort: string; timeoutSeconds: number; opportunityTimeoutSeconds: number; concurrency: number; maxAttempts?: number; streamingIdleTimeoutSeconds?: number; customProvider?: { baseUrl: string; protocol: CustomProviderProtocol }; credentialSource?: 'opencode_go' | 'none' | 'explicit_dev'; credentialProfileId?: string };
  limits: { preparationContinuations: number; preparationGeneratedTokens?: number; sourceReads: number; bankCodePoints: number; notebookCodePoints: number; conferenceContinuations: number; speechRate: number };
  messaging?: MessagingSchedule;
  diplomacy?: DiplomacySchedule;
  delegateModels?: Record<string, string>;
  roleModels?: { chair?: string; monitor?: string };
  sourceSearch?: SourceSearchRunConfig;
}
export type RunViewResponse = Omit<RunView, 'config'> & { config: RunConfigResponse };
export const RunConfigResponseSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1, maxLength: 128 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), mockProfile: Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')]), rosterSize: Type.Integer({ minimum: 1 }),
  provider: Type.Object({ id: Type.Optional(Type.String()), endpoint: Type.String(), model: Type.String(), reasoningEffort: Type.String(), timeoutSeconds: Type.Integer(), opportunityTimeoutSeconds: Type.Integer(), concurrency: Type.Integer(), maxAttempts: Type.Optional(Type.Integer()), streamingIdleTimeoutSeconds: Type.Optional(Type.Integer()), customProvider: Type.Optional(CustomProviderRunSnapshotSchema), credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])), credentialProfileId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' })) }, { additionalProperties: false }),
  limits: Type.Object({ preparationContinuations: Type.Integer(), preparationGeneratedTokens: Type.Optional(Type.Integer()), sourceReads: Type.Integer(), bankCodePoints: Type.Integer(), notebookCodePoints: Type.Integer(), conferenceContinuations: Type.Integer(), speechRate: Type.Integer() }),
  messaging: Type.Optional(MessagingScheduleSchema),
  diplomacy: Type.Optional(DiplomacyScheduleSchema),
  delegateModels: Type.Optional(Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 256 }))),
  roleModels: Type.Optional(Type.Object({ chair: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), monitor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })) }, { additionalProperties: false })),
  sourceSearch: Type.Optional(SourceSearchRunConfigSchema)
}, { additionalProperties: false });
export const RunViewResponseSchema = Type.Object({ id: OpaqueId(), status: RunStatus, phase: ProceduralPhase, stepSeq: Type.Integer({ minimum: 0 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), config: RunConfigResponseSchema, activeBranchId: Type.Union([OpaqueId(), Type.Null()]), activeCheckpointId: Type.Union([OpaqueId(), Type.Null()]), createdAt: Type.String(), updatedAt: Type.String() }, { additionalProperties: false });
export function toRunConfigResponse(config: RunConfig): RunConfigResponse {
  return {
    scenarioId: config.scenarioId, seed: config.seed, mode: config.mode, mockProfile: config.mockProfile, rosterSize: config.rosterSize,
    provider: {
      ...(config.provider.id === undefined ? {} : { id: config.provider.id }),
      endpoint: config.provider.endpoint, model: config.provider.model, reasoningEffort: config.provider.reasoningEffort,
      timeoutSeconds: config.provider.timeoutSeconds, opportunityTimeoutSeconds: config.provider.opportunityTimeoutSeconds, concurrency: config.provider.concurrency,
      ...(config.provider.maxAttempts === undefined ? {} : { maxAttempts: config.provider.maxAttempts }),
      ...(config.provider.streamingIdleTimeoutSeconds === undefined ? {} : { streamingIdleTimeoutSeconds: config.provider.streamingIdleTimeoutSeconds }),
      ...(config.provider.customProvider === undefined ? {} : {
        customProvider: {
          baseUrl: config.provider.customProvider.baseUrl,
          protocol: config.provider.customProvider.protocol,
        },
      }),
      ...(config.provider.credentialSource === undefined ? {} : { credentialSource: config.provider.credentialSource }),
      ...(config.provider.credentialProfileId === undefined ? {} : { credentialProfileId: config.provider.credentialProfileId }),
    },
    limits: { ...config.limits },
    ...(config.messaging === undefined ? {} : { messaging: config.messaging }),
    ...(config.diplomacy === undefined ? {} : { diplomacy: config.diplomacy }),
    ...(config.delegateModels === undefined ? {} : { delegateModels: config.delegateModels }),
    ...(config.roleModels === undefined ? {} : { roleModels: config.roleModels }),
    ...(config.sourceSearch === undefined ? {} : { sourceSearch: config.sourceSearch }),
  };
}
export function toRunViewResponse(view: RunView): RunViewResponse {
  return { id: view.id, status: view.status, phase: view.phase, stepSeq: view.stepSeq, seed: view.seed, mode: view.mode, config: toRunConfigResponse(view.config), activeBranchId: view.activeBranchId ?? null, activeCheckpointId: view.activeCheckpointId ?? null, createdAt: view.createdAt, updatedAt: view.updatedAt };
}
