import { Type } from '@sinclair/typebox';

/** Opaque identifier builder shared by every params schema (module-private
 * helper, exported only for sibling module reuse). */
export const OpaqueId = () => Type.String({ minLength: 1, maxLength: 128 });

export const RunIdParamsSchema = Type.Object({ runId: OpaqueId() }, { additionalProperties: false });
export const MotionIdParamsSchema = Type.Object({ runId: OpaqueId(), motionId: OpaqueId() }, { additionalProperties: false });
export const DelegateParamsSchema = Type.Object({ runId: OpaqueId(), delegateId: OpaqueId() }, { additionalProperties: false });
export const DocumentIdParamsSchema = Type.Object({ runId: OpaqueId(), documentId: OpaqueId() }, { additionalProperties: false });
export const SessionIdParamsSchema = Type.Object({ runId: OpaqueId(), sessionId: OpaqueId() }, { additionalProperties: false });
export const DocumentRevisionParamsSchema = Type.Object({ runId: OpaqueId(), documentId: OpaqueId(), revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });
export const ExportParamsSchema = Type.Object({ runId: OpaqueId(), '*': Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false });
export const StateQuerySchema = Type.Object({ stepSeq: Type.Optional(Type.String({ pattern: '^[1-9][0-9]*$' })) }, { additionalProperties: false });
/** §corrective S13 (§15.4): canonical query contracts — the stream and
 * live routes validate before parsing, never ad-hoc string math. */
export const StreamQuerySchema = Type.Object({
  // §corrective F2: before/after are OPAGUE moment cursors (base64url JSON
  // carrying a moment id) — they routinely exceed 128 chars, so the bound
  // only guards abuse, never truncates a real cursor.
  before: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  after: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  view: Type.Optional(Type.Union([Type.Literal('omniscient'), Type.Literal('public')])),
}, { additionalProperties: false });
export const StreamUpdatesQuerySchema = Type.Object({
  after: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  view: Type.Optional(Type.Union([Type.Literal('omniscient'), Type.Literal('public')])),
}, { additionalProperties: false });
/** §revision 2.0 D: direct historical navigation query — stepSeq selects
 * the committed step to anchor on; limit caps the returned page. */
export const StreamAnchorQuerySchema = Type.Object({
  stepSeq: Type.String({ pattern: '^[1-9][0-9]*$' }),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
}, { additionalProperties: false });
export const LiveQuerySchema = Type.Object({
  after: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  ticket: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  view: Type.Optional(Type.Union([Type.Literal('omniscient'), Type.Literal('public')])),
}, { additionalProperties: false });
export const ProviderParamsSchema = Type.Object({ providerId: OpaqueId() }, { additionalProperties: false });
export const RuntimeSettingsSchema = Type.Object({
  provider: Type.Object({
    id: Type.Literal('opencode-go-v1'),
    apiKeyConfigured: Type.Boolean(),
    endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
    model: Type.String({ minLength: 1, maxLength: 256 }),
    reasoningEffort: Type.String({ minLength: 1, maxLength: 64 }),
    timeoutSeconds: Type.Integer({ minimum: 1, maximum: 600 }),
    opportunityTimeoutSeconds: Type.Integer({ minimum: 1, maximum: 3600 }),
    concurrency: Type.Integer({ minimum: 1, maximum: 50 })
  }, { additionalProperties: false }),
  runtime: Type.Object({
    host: Type.String({ minLength: 1 }),
    port: Type.Integer({ minimum: 1, maximum: 65535 })
  }, { additionalProperties: false })
}, { additionalProperties: false });
export const ToolCallViewSchema = Type.Object({ id: OpaqueId(), invocationId: OpaqueId(), providerCallId: OpaqueId(), name: Type.String({ minLength: 1 }), argumentsJson: Type.String(), resultJson: Type.String(), status: Type.String({ minLength: 1 }), createdAt: Type.String() }, { additionalProperties: false });
export const ErrorResponseSchema = Type.Object({ error: Type.Object({ code: Type.String({ minLength: 1 }), message: Type.String({ minLength: 1 }), request_id: Type.String({ minLength: 1 }), details: Type.Object({}, { additionalProperties: true }) }, { additionalProperties: false }) }, { additionalProperties: false });
