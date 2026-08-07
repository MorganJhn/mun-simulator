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
