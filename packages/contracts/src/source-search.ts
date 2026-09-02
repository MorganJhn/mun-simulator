import { Type, type Static } from '@sinclair/typebox';

export const SourceSearchRunConfigSchema = Type.Union([
  Type.Object({ mode: Type.Literal('lexical_only') }, { additionalProperties: false }),
  Type.Object({
    mode: Type.Literal('adaptive_hybrid'),
    modelFingerprint: Type.String({ minLength: 1, maxLength: 256 }),
  }, { additionalProperties: false }),
]);
export type SourceSearchRunConfig = Static<typeof SourceSearchRunConfigSchema>;

export const EmbeddingModelSummarySchema = Type.Object({
  id: Type.String(),
  label: Type.String(),
  fingerprint: Type.String(),
  dimensions: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type EmbeddingModelSummary = Static<typeof EmbeddingModelSummarySchema>;

export const SourceIndexStateSchema = Type.Union([
  Type.Literal('ready'),
  Type.Literal('missing'),
  Type.Literal('stale'),
  Type.Literal('indexing'),
  Type.Literal('failed'),
]);
export type SourceIndexState = Static<typeof SourceIndexStateSchema>;

export const SourceIndexStatusSchema = Type.Object({
  scenarioId: Type.String(),
  model: EmbeddingModelSummarySchema,
  state: SourceIndexStateSchema,
  totalResources: Type.Integer({ minimum: 0 }),
  indexedResources: Type.Integer({ minimum: 0 }),
  pendingResourceIds: Type.Array(Type.String()),
  activeResourceId: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
}, { additionalProperties: false });
export type SourceIndexStatus = Static<typeof SourceIndexStatusSchema>;

export const SourceSearchConfigViewSchema = Type.Object({
  selectedModelId: Type.Literal('builtin-minilm-l6-v2'),
  choices: Type.Array(Type.Object({
    id: Type.String(),
    label: Type.String(),
    availability: Type.Union([Type.Literal('available'), Type.Literal('coming_soon')]),
    selected: Type.Boolean(),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type SourceSearchConfigView = Static<typeof SourceSearchConfigViewSchema>;
