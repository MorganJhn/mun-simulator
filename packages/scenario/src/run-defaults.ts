import type { DiplomacySchedule, MessagingSchedule, RunConfig } from '../../contracts/src/index.js';

export type ScenarioDocumentTemplateIds = Record<'position_paper' | 'working_paper' | 'draft_resolution', string>;

export type ScenarioRunDefaults = {
  documentTemplateIds: ScenarioDocumentTemplateIds;
  messaging: MessagingSchedule;
  diplomacy: DiplomacySchedule;
  limits: RunConfig['limits'] & { preparationGeneratedTokens: number };
  providerResilience: {
    maxAttempts: number;
    streamingIdleTimeoutSeconds: number;
  };
};

export const DEFAULT_SCENARIO_RUN_DEFAULTS: ScenarioRunDefaults = {
  documentTemplateIds: {
    position_paper: 'tpl_position_paper_default',
    working_paper: 'tpl_working_paper_default',
    draft_resolution: 'tpl_draft_resolution_default',
  },
  messaging: { enabled: true, mode: 'round_robin', intervalTurns: 6 },
  diplomacy: { enabled: true, intervalTurns: 8, delegatesPerRound: 3 },
  limits: {
    preparationContinuations: 64,
    preparationGeneratedTokens: 48000,
    sourceReads: 12,
    bankCodePoints: 16000,
    notebookCodePoints: 8000,
    conferenceContinuations: 8,
    speechRate: 130,
  },
  providerResilience: {
    maxAttempts: 3,
    streamingIdleTimeoutSeconds: 60,
  },
};

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`Scenario ${field} must be an object.`);
  return value as Record<string, unknown>;
}

function valueAt(input: Record<string, unknown>, camel: string, snake = camel): unknown {
  return input[camel] ?? input[snake];
}

function integer(input: Record<string, unknown>, camel: string, snake: string, fallback: number, min: number, max: number): number {
  const raw = valueAt(input, camel, snake);
  if (raw === undefined || raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Scenario run default ${snake} must be an integer from ${min} to ${max}.`);
  return value;
}

function templateId(input: Record<string, unknown>, key: keyof ScenarioDocumentTemplateIds): string {
  const raw = input[key] ?? DEFAULT_SCENARIO_RUN_DEFAULTS.documentTemplateIds[key];
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 128) throw new Error(`Scenario document template ${key} is invalid.`);
  return raw;
}

export function normalizeScenarioRunDefaults(value: unknown): ScenarioRunDefaults {
  const input = record(value, 'run defaults');
  const templates = record(valueAt(input, 'documentTemplateIds', 'document_templates'), 'document templates');
  const messaging = record(input.messaging, 'messaging defaults');
  const diplomacy = record(input.diplomacy, 'diplomacy defaults');
  const limits = record(input.limits, 'agent limits');
  const providerResilience = record(valueAt(input, 'providerResilience', 'provider_resilience'), 'provider resilience');
  const messagingMode = valueAt(messaging, 'mode');
  const mode = messagingMode === undefined || messagingMode === null ? DEFAULT_SCENARIO_RUN_DEFAULTS.messaging.mode : messagingMode;
  if (mode !== 'round_robin' && mode !== 'all_at_interval') throw new Error('Scenario messaging mode is invalid.');
  const messagingEnabled = valueAt(messaging, 'enabled');
  if (messagingEnabled !== undefined && typeof messagingEnabled !== 'boolean') throw new Error('Scenario messaging enabled must be true or false.');
  const diplomacyEnabled = valueAt(diplomacy, 'enabled');
  if (diplomacyEnabled !== undefined && typeof diplomacyEnabled !== 'boolean') throw new Error('Scenario diplomacy enabled must be true or false.');
  return {
    documentTemplateIds: {
      position_paper: templateId(templates, 'position_paper'),
      working_paper: templateId(templates, 'working_paper'),
      draft_resolution: templateId(templates, 'draft_resolution'),
    },
    messaging: {
      enabled: messagingEnabled ?? DEFAULT_SCENARIO_RUN_DEFAULTS.messaging.enabled,
      mode,
      intervalTurns: integer(messaging, 'intervalTurns', 'interval_turns', DEFAULT_SCENARIO_RUN_DEFAULTS.messaging.intervalTurns, 1, 100),
    },
    diplomacy: {
      enabled: diplomacyEnabled ?? DEFAULT_SCENARIO_RUN_DEFAULTS.diplomacy.enabled,
      intervalTurns: integer(diplomacy, 'intervalTurns', 'interval_turns', DEFAULT_SCENARIO_RUN_DEFAULTS.diplomacy.intervalTurns, 1, 100),
      delegatesPerRound: integer(diplomacy, 'delegatesPerRound', 'delegates_per_round', DEFAULT_SCENARIO_RUN_DEFAULTS.diplomacy.delegatesPerRound, 1, 50),
    },
    limits: {
      preparationContinuations: integer(limits, 'preparationContinuations', 'preparation_continuations', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.preparationContinuations, 0, 64),
      preparationGeneratedTokens: integer(limits, 'preparationGeneratedTokens', 'preparation_generated_tokens', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.preparationGeneratedTokens ?? 48000, 1000, 2000000),
      sourceReads: integer(limits, 'sourceReads', 'source_reads', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.sourceReads, 0, 64),
      bankCodePoints: integer(limits, 'bankCodePoints', 'bank_code_points', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.bankCodePoints, 1, 64000),
      notebookCodePoints: integer(limits, 'notebookCodePoints', 'notebook_code_points', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.notebookCodePoints, 1, 32000),
      conferenceContinuations: integer(limits, 'conferenceContinuations', 'conference_continuations', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.conferenceContinuations, 1, 32),
      speechRate: integer(limits, 'speechRate', 'speech_rate', DEFAULT_SCENARIO_RUN_DEFAULTS.limits.speechRate, 1, 400),
    },
    providerResilience: {
      maxAttempts: integer(providerResilience, 'maxAttempts', 'max_attempts', DEFAULT_SCENARIO_RUN_DEFAULTS.providerResilience.maxAttempts, 1, 8),
      streamingIdleTimeoutSeconds: integer(providerResilience, 'streamingIdleTimeoutSeconds', 'streaming_idle_timeout_seconds', DEFAULT_SCENARIO_RUN_DEFAULTS.providerResilience.streamingIdleTimeoutSeconds, 5, 600),
    },
  };
}

export function scenarioRunDefaultsToYaml(value: ScenarioRunDefaults): Record<string, unknown> {
  return {
    document_templates: { ...value.documentTemplateIds },
    messaging: {
      enabled: value.messaging.enabled,
      mode: value.messaging.mode,
      interval_turns: value.messaging.intervalTurns,
    },
    diplomacy: {
      enabled: value.diplomacy.enabled,
      interval_turns: value.diplomacy.intervalTurns,
      delegates_per_round: value.diplomacy.delegatesPerRound,
    },
    limits: {
      preparation_continuations: value.limits.preparationContinuations,
      preparation_generated_tokens: value.limits.preparationGeneratedTokens,
      source_reads: value.limits.sourceReads,
      bank_code_points: value.limits.bankCodePoints,
      notebook_code_points: value.limits.notebookCodePoints,
      conference_continuations: value.limits.conferenceContinuations,
      speech_rate: value.limits.speechRate,
    },
    provider_resilience: {
      max_attempts: value.providerResilience.maxAttempts,
      streaming_idle_timeout_seconds: value.providerResilience.streamingIdleTimeoutSeconds,
    },
  };
}
