import { Type } from '@sinclair/typebox';

export type ProviderCredentialSource = 'environment' | 'settings' | 'none';
export type CustomProviderProtocol = 'auto' | 'openai-responses' | 'openai-completions';

export interface ProviderSummary {
  id: string;
  title: string;
  kind: 'builtin' | 'custom';
  baseUrl?: string;
  credential: { configured: boolean; source: ProviderCredentialSource; updatedAt?: string };
  modelCount: number;
}

export interface ProviderModelSummary {
  id: string;
  name: string;
  api: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
}

export interface CustomProviderMutation {
  baseUrl: string;
  modelId: string;
  modelName?: string;
  protocol: CustomProviderProtocol;
  apiKey?: string;
}

export interface ProviderCredentialMutation {
  apiKey: string;
}

export interface ProviderCapabilityProbeInput {
  modelId: string;
}

export interface ProviderErrorSummary {
  code: string;
  message: string;
}

export interface ProviderRefreshResult {
  models: ProviderModelSummary[];
  refreshedAt: string;
  stale: boolean;
  error: ProviderErrorSummary | null;
}

export interface ProviderProbeResult {
  connected: boolean;
  protocol: string;
  models: ProviderModelSummary[];
  reasoningLevels: string[];
  capabilities: Record<string, unknown>;
  cached: boolean;
  error: ProviderErrorSummary | null;
}

const ProviderIdSchema = Type.String({ minLength: 1, maxLength: 128 });
const ModelIdSchema = Type.String({ minLength: 1, maxLength: 256 });
const ProviderCredentialSourceSchema = Type.Union([
  Type.Literal('environment'),
  Type.Literal('settings'),
  Type.Literal('none'),
]);

export const CustomProviderProtocolSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('openai-responses'),
  Type.Literal('openai-completions'),
]);

export const ProviderSummarySchema = Type.Object({
  id: ProviderIdSchema,
  title: Type.String({ minLength: 1, maxLength: 256 }),
  kind: Type.Union([Type.Literal('builtin'), Type.Literal('custom')]),
  baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  credential: Type.Object({
    configured: Type.Boolean(),
    source: ProviderCredentialSourceSchema,
    updatedAt: Type.Optional(Type.String()),
  }, { additionalProperties: false }),
  modelCount: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const ProviderListSchema = Type.Object({
  providers: Type.Array(ProviderSummarySchema),
}, { additionalProperties: false });

export const ProviderCredentialMutationSchema = Type.Object({
  apiKey: Type.String({ minLength: 1, maxLength: 2048 }),
}, { additionalProperties: false });

export const CustomProviderMutationSchema = Type.Object({
  baseUrl: Type.String({ minLength: 1, maxLength: 2048 }),
  modelId: ModelIdSchema,
  modelName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  protocol: CustomProviderProtocolSchema,
  apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
}, { additionalProperties: false });

export const ProviderModelSummarySchema = Type.Object({
  id: ModelIdSchema,
  name: Type.String({ minLength: 1, maxLength: 256 }),
  api: Type.String({ minLength: 1, maxLength: 128 }),
  contextWindow: Type.Integer({ minimum: 1 }),
  maxTokens: Type.Integer({ minimum: 1 }),
  reasoning: Type.Boolean(),
}, { additionalProperties: false });

export const ProviderModelListSchema = Type.Object({
  models: Type.Array(ProviderModelSummarySchema),
}, { additionalProperties: false });

export const ProviderReasoningLevelsSchema = Type.Object({
  reasoningLevels: Type.Array(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });

export const ProviderErrorSummarySchema = Type.Object({
  code: Type.String({ minLength: 1, maxLength: 128 }),
  message: Type.String({ minLength: 1, maxLength: 2048 }),
}, { additionalProperties: false });

export const ProviderRefreshResultSchema = Type.Object({
  models: Type.Array(ProviderModelSummarySchema),
  refreshedAt: Type.String(),
  stale: Type.Boolean(),
  error: Type.Union([ProviderErrorSummarySchema, Type.Null()]),
}, { additionalProperties: false });

export const ProviderCapabilityProbeInputSchema = Type.Object({
  modelId: ModelIdSchema,
}, { additionalProperties: false });

export const ProviderCapabilityPayloadSchema = Type.Object({}, { additionalProperties: true });

export const ProviderProbeResultSchema = Type.Object({
  connected: Type.Boolean(),
  protocol: Type.String({ minLength: 1, maxLength: 128 }),
  models: Type.Array(ProviderModelSummarySchema),
  reasoningLevels: Type.Array(Type.String({ minLength: 1, maxLength: 64 })),
  capabilities: ProviderCapabilityPayloadSchema,
  cached: Type.Boolean(),
  error: Type.Union([ProviderErrorSummarySchema, Type.Null()]),
}, { additionalProperties: false });

export const ProviderModelParamsSchema = Type.Object({
  providerId: ProviderIdSchema,
  modelId: ModelIdSchema,
}, { additionalProperties: false });
