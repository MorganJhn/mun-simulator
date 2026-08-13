import type { InvocationReason } from './run.js';
import type { ToolResult } from './tools.js';

export const HARNESS_EXTENSION_API_VERSION = 1 as const;

export type ExtensionFieldKind = 'text' | 'textarea' | 'integer' | 'number' | 'boolean' | 'select' | 'multi_select';

export interface ExtensionFieldManifest {
  key: string;
  label: string;
  description?: string;
  kind: ExtensionFieldKind;
  required?: boolean;
  advanced?: boolean;
  defaultValue?: unknown;
  minimum?: number;
  maximum?: number;
  options?: Array<{ value: string; label: string }>;
}

export type ScenarioCondition =
  | { kind: 'always' }
  | { kind: 'phase_in'; phases: string[] }
  | { kind: 'session_kind_in'; sessionKinds: string[] }
  | { kind: 'schedule_position'; operator: 'before' | 'at_or_after'; session: number; block?: number }
  | { kind: 'prior_event'; eventType: string; minimumCount: number }
  | { kind: 'document_status'; documentType: string; statuses: string[] }
  | { kind: 'delegation_right'; right: DelegationRight }
  | { kind: 'all' | 'any'; conditions: ScenarioCondition[] }
  | { kind: 'not'; condition: ScenarioCondition };

export type DelegationRight =
  | 'speak'
  | 'propose_motion'
  | 'raise_point'
  | 'join_informal_session'
  | 'author_document'
  | 'sponsor_document'
  | 'sign_document'
  | 'present_document'
  | 'procedural_vote'
  | 'substantive_vote'
  | 'abstain'
  | 'veto'
  | 'chair'
  | 'rapporteur_record';

export type DelegationRights = Record<DelegationRight, boolean>;

export interface ExtensionManifestBase {
  id: string;
  title: string;
  description: string;
  version: string;
  apiVersion: typeof HARNESS_EXTENSION_API_VERSION;
  documentation?: string;
}

export interface ProcedurePrimitiveManifest extends ExtensionManifestBase {
  category: 'motion' | 'vote' | 'speaking' | 'document' | 'point' | 'officer';
  /** §19: extensions cannot yet provide NEW procedure flows — only the core
   * session handlers are executable, so this must be one of
   * CORE_PROCEDURE_RUNTIME_HANDLERS (enforced at registration). */
  runtimeHandler: string;
  fields: ExtensionFieldManifest[];
  defaults: Record<string, unknown>;
}

/** §19: the session handlers the runtime actually dispatches. Anything else
 * in a primitive's runtimeHandler is unimplementable — fail closed. */
export const CORE_PROCEDURE_RUNTIME_HANDLERS = [
  'moderated_caucus',
  'unmoderated_caucus',
  'consultation_of_whole',
  'present_draft_resolution',
  'draft_resolution_presentation',
] as const;

export interface ToolCostManifest {
  unit: string;
  amount: number;
  scenarioLimitConfigurable: boolean;
  defaultLimit?: number;
}

export interface ToolExtensionManifest extends ExtensionManifestBase {
  name: string;
  category: string;
  inputSchema: Record<string, unknown>;
  sideEffect: 'read' | 'write' | 'terminal' | 'external';
  resultVisibility: 'delegate_private' | 'committee_public' | 'operator';
  invocationReasons: InvocationReason[];
  requiredRights?: DelegationRight[];
  defaultEnabled: boolean;
  providerDependencyId?: string;
  cost: ToolCostManifest;
}

export interface ToolProviderManifest extends ExtensionManifestBase {
  fields: ExtensionFieldManifest[];
  credentialProfileSupported: boolean;
}

/** §settings: a declarative operator-facing configuration item surfaced by
 * the Settings page, stored server-side, and readable at call time by
 * tool-provider factories through the factory context. This is the
 * first-class way to add a setting: register a manifest and the generic
 * storage, routes, and UI render it. Secrets are never echoed to the
 * browser or exports. */
export interface SettingManifest extends ExtensionManifestBase {
  kind: 'secret' | 'string' | 'integer' | 'boolean' | 'select';
  /** Settings-page section id that renders this setting. */
  section: string;
  /** When set, a non-empty value in this environment variable reports
   * source 'environment' and takes precedence over the stored value. */
  envKey?: string;
  /** True when the value must never leave the server; the settings view
   * reports presence/source/updated-at only. */
  secret: boolean;
  /** Options for kind 'select'. */
  options?: Array<{ value: string; label: string }>;
  /** Length bounds for kind 'secret' | 'string'. */
  minLength?: number;
  maxLength?: number;
}

export interface ModelProviderManifest extends ExtensionManifestBase {
  defaultEndpoint: string;
  defaultModel: string;
  reasoningEfforts: string[];
  capabilities: {
    streaming: boolean;
    toolCalls: boolean;
    strictSchema: boolean;
    exposedReasoning: boolean;
  };
  fields: ExtensionFieldManifest[];
}

export interface DelegationTypePresetManifest extends ExtensionManifestBase {
  rights: DelegationRights;
  deniedToolIds: string[];
}

export interface ExtensionPresetManifest extends ExtensionManifestBase {
  category: 'scenario' | 'procedure';
  componentIds: string[];
}

export interface ExtensionCatalog {
  apiVersion: typeof HARNESS_EXTENSION_API_VERSION;
  procedurePrimitives: ProcedurePrimitiveManifest[];
  tools: ToolExtensionManifest[];
  toolProviders: ToolProviderManifest[];
  modelProviders: ModelProviderManifest[];
  delegationTypePresets: DelegationTypePresetManifest[];
  settings: SettingManifest[];
  presets: ExtensionPresetManifest[];
}

export interface ExtensionToolExecutionInput {
  runId: string;
  delegateId: string;
  invocationReason: InvocationReason;
  phase: 'preparation' | 'conference';
  arguments: Record<string, unknown>;
  configuration: Record<string, unknown>;
  signal: AbortSignal;
}

export type ExtensionToolExecutionResult = ToolResult | Promise<ToolResult>;
