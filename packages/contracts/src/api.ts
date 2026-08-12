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
/** §settings credential: the operator-configured server-held API key. The
 * secret is only ever sent client→server; no response echoes it. */
export const ProviderCredentialMutationSchema = Type.Object({ apiKey: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false });
/** §web-search credential: same secret rules as the provider credential,
 * keyed by web-search provider (exa, tavily, brave, serper, firecrawl;
 * searxng is keyless). */
export const WebSearchCredentialMutationSchema = Type.Object({
  provider: Type.Union([Type.Literal('exa'), Type.Literal('tavily'), Type.Literal('brave'), Type.Literal('serper'), Type.Literal('firecrawl')]),
  apiKey: Type.String({ minLength: 1, maxLength: 4096 }),
}, { additionalProperties: false });
/** §settings (first-class): generic value mutation for any registered
 * SettingManifest. Values are strings on the wire; the application layer
 * validates against the manifest kind. */
export const SettingsValueMutationSchema = Type.Object({ value: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false });
export const SettingViewSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  description: Type.String(),
  kind: Type.Union([Type.Literal('secret'), Type.Literal('string'), Type.Literal('integer'), Type.Literal('boolean'), Type.Literal('select')]),
  secret: Type.Boolean(),
  section: Type.String({ minLength: 1 }),
  source: Type.Union([Type.Literal('environment'), Type.Literal('settings'), Type.Literal('none')]),
  configured: Type.Boolean(),
  updatedAt: Type.Optional(Type.String()),
  value: Type.Optional(Type.String()),
}, { additionalProperties: false });
export const RuntimeSettingsSchema = Type.Object({
  provider: Type.Object({
    id: Type.Literal('opencode-go-v1'),
    apiKeyConfigured: Type.Boolean(),
    credentialOrigin: Type.Union([Type.Literal('environment'), Type.Literal('settings'), Type.Literal('none')]),
    credentialUpdatedAt: Type.Optional(Type.String()),
    endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
    model: Type.String({ minLength: 1, maxLength: 256 }),
    reasoningEffort: Type.String({ minLength: 1, maxLength: 64 }),
    timeoutSeconds: Type.Integer({ minimum: 1, maximum: 600 }),
    opportunityTimeoutSeconds: Type.Integer({ minimum: 1, maximum: 3600 }),
    concurrency: Type.Integer({ minimum: 1, maximum: 50 })
  }, { additionalProperties: false }),
  webSearch: Type.Object({
    exa: Type.Boolean(),
    tavily: Type.Boolean(),
    brave: Type.Boolean(),
    serper: Type.Boolean(),
    firecrawl: Type.Boolean(),
    searxng: Type.Boolean()
  }, { additionalProperties: false }),
  settings: Type.Array(SettingViewSchema),
  runtime: Type.Object({
    host: Type.String({ minLength: 1 }),
    port: Type.Integer({ minimum: 1, maximum: 65535 })
  }, { additionalProperties: false })
}, { additionalProperties: false });
export const ToolCallViewSchema = Type.Object({ id: OpaqueId(), invocationId: OpaqueId(), providerCallId: OpaqueId(), name: Type.String({ minLength: 1 }), argumentsJson: Type.String(), resultJson: Type.String(), status: Type.String({ minLength: 1 }), createdAt: Type.String() }, { additionalProperties: false });
export const ErrorResponseSchema = Type.Object({ error: Type.Object({ code: Type.String({ minLength: 1 }), message: Type.String({ minLength: 1 }), request_id: Type.String({ minLength: 1 }), details: Type.Object({}, { additionalProperties: true }) }, { additionalProperties: false }) }, { additionalProperties: false });
