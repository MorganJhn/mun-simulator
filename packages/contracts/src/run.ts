import { Type, type Static } from '@sinclair/typebox';

import { MockScriptingMotionSchema, type MotionInput } from './motions.js';
import { OpaqueId } from './api.js';

export const RunStatus = Type.Union([
  Type.Literal('created'), Type.Literal('running'),
  Type.Literal('paused'), Type.Literal('completed'), Type.Literal('failed')
]);
export const ProceduralPhase = Type.Union([
  Type.Literal('preparation'), Type.Literal('conference_reset'),
  Type.Literal('motion_window'), Type.Literal('motion_validation'), Type.Literal('motion_ballot'),
  Type.Literal('session_execution'), Type.Literal('run_complete')
]);
export type RunStatus = Static<typeof RunStatus>;
export type ProceduralPhase = Static<typeof ProceduralPhase>;
export type Visibility = 'public' | 'delegate_private' | 'system' | 'debug';
export type MockProfile = 'happy_path' | 'no_action' | 'fault_injection';
export type InvocationReason = 'preparation_research' | 'preparation_finalize' | 'motion_intent' | 'procedural_vote' | 'floor_intent' | 'recognized_speech' | 'listen_to_utterance' | 'formal_point' | 'answer_directed_point' | 'substream_room_turn' | 'substream_direct_response' | 'substream_document_conflict' | 'cotw_floor_intent' | 'cotw_speech' | 'cotw_listen' | 'draft_resolution_presentation' | 'draft_resolution_question' | 'draft_resolution_answer';
export interface RunConfig { scenarioId: string; seed: string; mode: 'mock' | 'provider'; mockProfile: MockProfile; rosterSize: number; provider: { endpoint:string; model: string; reasoningEffort: string; timeoutSeconds: number; opportunityTimeoutSeconds:number; concurrency: number; /** §audit SEC-01: credential binding policy; 'opencode_go' default. */ credentialSource?: 'opencode_go' | 'none' | 'explicit_dev' }; limits: { preparationContinuations: number; sourceReads: number; bankCodePoints: number; notebookCodePoints: number; conferenceContinuations: number; speechRate: number }; /** §Phase-4: deterministic mock scripting (e.g. the unmoderated motion) for API/CLI runs. */ mockScripting?: { motionByRosterPosition?: Partial<Record<number, MotionInput>> }; }
export interface TraceEvent { id: string; stepId: string; eventSeq: number; publicSeq: number | null; visibility: Visibility; type: string; actorId: string | null; content: string; payload: Record<string, unknown>; createdAt: string; }
export interface RunView { id: string; status: RunStatus; phase: ProceduralPhase; stepSeq: number; seed: string; mode: 'mock' | 'provider'; config: RunConfig; createdAt: string; updatedAt: string; }
export interface DelegateView { id: string; country: string; rosterPosition: number; speakingCount: number; }
const ProviderOverridesSchema = Type.Object({
  endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  /** §audit SEC-01: credential binding policy. 'opencode_go' attaches the
   * server-held key only to approved origins; 'none' sends no credential;
   * 'explicit_dev' uses a caller-supplied apiKey on loopback/dev origins
   * only. */
  credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])),
  /** §audit SEC-01: explicit credential for credentialSource 'explicit_dev'
   * only. Never persisted. */
  apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
  opportunityTimeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 }))
}, { additionalProperties: false });
const LimitOverridesSchema = Type.Object({
  preparationContinuations: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  sourceReads: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  bankCodePoints: Type.Optional(Type.Integer({ minimum: 1, maximum: 64000 })),
  notebookCodePoints: Type.Optional(Type.Integer({ minimum: 1, maximum: 32000 })),
  conferenceContinuations: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  speechRate: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 }))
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
  mockScripting: Type.Optional(Type.Object({ motionByRosterPosition: Type.Optional(Type.Record(Type.String(), MockScriptingMotionSchema)) }, { additionalProperties: false }))
}, { additionalProperties: false });
export const ProviderProbeSchema = Type.Object({
  mode: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('provider')])), mockProfile: Type.Optional(Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')])), endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })), credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])), apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })), model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 }))
}, { additionalProperties: false });
export const CommandSchema = Type.Object({ commandId: Type.String({ minLength: 1, maxLength: 128 }), type: Type.Union([Type.Literal('advance_one_step'), Type.Literal('run_to_pause'), Type.Literal('pause'), Type.Literal('resume'), Type.Literal('export')]) }, { additionalProperties: false });
export const RunConfigSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1, maxLength: 128 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), mockProfile: Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')]), rosterSize: Type.Integer({ minimum: 1 }),
  provider: Type.Object({ endpoint: Type.String(), model: Type.String(), reasoningEffort: Type.String(), timeoutSeconds: Type.Integer(), opportunityTimeoutSeconds: Type.Integer(), concurrency: Type.Integer() }),
  limits: Type.Object({ preparationContinuations: Type.Integer(), sourceReads: Type.Integer(), bankCodePoints: Type.Integer(), notebookCodePoints: Type.Integer(), conferenceContinuations: Type.Integer(), speechRate: Type.Integer() })
}, { additionalProperties: false });
export const RunViewSchema = Type.Object({ id: OpaqueId(), status: RunStatus, phase: ProceduralPhase, stepSeq: Type.Integer({ minimum: 0 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), config: RunConfigSchema, createdAt: Type.String(), updatedAt: Type.String() }, { additionalProperties: false });
