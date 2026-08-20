# Pi Provider Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax so progress can be tracked in-place.

**Goal:** Replace the simulator's copied OpenAI-compatible provider stack with an app-owned Pi runtime that supports curated built-in providers, server-held credentials, live model/reasoning discovery, and one custom OpenAI-compatible provider without replacing the simulator's domain agent loop.

**Architecture:** `@earendil-works/pi-ai` owns provider definitions, authentication application, request conversion, streaming, and model metadata. The application layer owns Pi's credential/model stores and provider selection. A narrow `PiProviderAdapter` preserves the existing `ProviderAdapter` boundary used by the simulator, so run scheduling, tool execution, audit persistence, cancellation, and recovery stay unchanged.

**Tech Stack:** TypeScript 5.8, Node.js 22, Fastify 5, React 19, Vitest 3, Playwright, SQLite (`better-sqlite3`), `@earendil-works/pi-ai` 0.84.2.

**Spec:** `docs/superpowers/specs/2026-08-20-pi-provider-runtime-design.md`

## Global Constraints

- Preserve `ProviderAdapter`; do not adopt `pi-agent-core` or Pi's coding-agent loop.
- Preserve mock-mode behavior through `DeterministicMockAdapter`.
- Environment credentials win over stored settings and secrets never appear in API responses, run snapshots, logs, or audit payloads.
- Provider retries are owned by Pi (`maxAttempts - 1` becomes `maxRetries`); the harness retains the absolute opportunity deadline and streaming-idle guard.
- Custom-provider protocol probes can incur inference cost and therefore run only through the explicit probe endpoint/button.
- Only deterministic `404`, `405`, or `501` from `/responses` permit fallback to Chat Completions; authentication, rate-limit, timeout, transport, and 5xx failures stop detection.
- Keep compatibility aliases and routes for existing runs and clients: `opencode-go-v1` maps to Pi `opencode-go`, `generic-openai` maps to the custom-provider snapshot, and `reasoning-efforts`/`connection` remain wrappers during migration.
- Do not touch the user's existing `playwright.config.ts` modification.

## Target File Structure

```text
packages/contracts/src/providers.ts                 canonical provider DTOs and schemas
packages/providers/src/pi/provider-policy.ts        curated providers, aliases, environment map
packages/providers/src/pi/message-bridge.ts         harness ↔ Pi message/tool/result conversion
packages/providers/src/pi/custom-provider.ts        custom model/provider construction and fetch policy
packages/providers/src/pi/adapter.ts                 ProviderAdapter implemented with Pi Models
packages/application/src/provider-runtime/pi-stores.ts
                                                     settings_store-backed Pi stores
packages/application/src/provider-runtime/pi-provider-runtime.ts
                                                     app-owned provider catalog/configuration runtime
packages/application/src/provider-configuration.ts  run defaults, probes, and compatibility facade
packages/extensions/src/registry.ts                 trusted Pi provider extension registration
packages/extensions/src/core.ts                     Pi built-ins and provider settings registration
apps/api/src/routes/admin.ts                        canonical provider endpoints plus wrappers
apps/web/src/components/SettingsPage.tsx            provider/credential/custom-provider workflow
apps/web/src/App.tsx                                provider mutations and explicit probes
tests/unit/pi-*.test.ts                             bridge, stores, policy, adapter tests
tests/integration/pi-provider-runtime.test.ts       API/runtime tests against local fake servers
tests/e2e/settings.spec.ts                          first-class settings workflow coverage
```

---

### Task 1: Canonical Provider Contracts

- [ ] Add failing contract tests in `tests/unit/provider-contracts.test.ts` covering provider summaries, credential mutation, custom-provider configuration, model summaries, reasoning-level responses, refresh results, and explicit probe input.

```ts
expect(Value.Check(ProviderListSchema, {
  providers: [{ id: 'openai', title: 'OpenAI', kind: 'builtin', credential: { configured: false, source: 'none' }, modelCount: 2 }],
})).toBe(true);

expect(Value.Check(CustomProviderMutationSchema, {
  baseUrl: 'http://127.0.0.1:11434/v1',
  modelId: 'llama3.1:8b',
  protocol: 'auto',
})).toBe(true);
```

- [ ] Run `pnpm vitest run tests/unit/provider-contracts.test.ts` and confirm the missing exports fail the test.
- [ ] Create `packages/contracts/src/providers.ts` with these wire types and TypeBox schemas:

```ts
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
```

- [ ] Add schemas for the exact canonical routes and export them from `packages/contracts/src/index.ts`; make all schemas `additionalProperties: false` except provider capability payloads.
- [ ] Extend `RunConfig.provider` and its request/response schemas with optional `customProvider?: { baseUrl; protocol }`. Preserve `endpoint` for wire compatibility and keep secrets excluded in `toRunConfigResponse`.
- [ ] Run `pnpm vitest run tests/unit/provider-contracts.test.ts tests/unit/provider-schema.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/contracts/src/providers.ts packages/contracts/src/index.ts packages/contracts/src/run.ts tests/unit/provider-contracts.test.ts && git commit -m "feat: add provider runtime contracts"`.

### Task 2: Settings-Backed Pi Credential and Model Stores

- [ ] Add `tests/unit/pi-stores.test.ts` with an in-memory `HarnessDatabase` and tests for missing values, round-trip serialization, deletion, secret opacity, invalid JSON rejection, and per-provider serialized `modify` calls.

```ts
const credentials = new SettingsCredentialStore(store);
await credentials.modify('openai', async () => ({ type: 'api_key', key: 'secret' }));
expect(await credentials.read('openai')).toEqual({ type: 'api_key', key: 'secret' });
expect(store.setting('provider.credential.openai')?.value).not.toContain('undefined');

const first = credentials.modify('openai', async current => {
  await gate;
  return { type: 'api_key', key: `${current?.type === 'api_key' ? current.key : ''}a` };
});
const second = credentials.modify('openai', async current => ({ type: 'api_key', key: `${current?.type === 'api_key' ? current.key : ''}b` }));
```

- [ ] Run `pnpm vitest run tests/unit/pi-stores.test.ts` and confirm it fails because the stores do not exist.
- [ ] Implement `SettingsCredentialStore` and `SettingsModelsStore` in `packages/application/src/provider-runtime/pi-stores.ts` against `HarnessDatabase.setting/setSetting/clearSetting` using keys `provider.credential.<id>` and `provider.models.<id>`.
- [ ] Validate provider IDs before composing setting keys, honor abort signals with `signal?.throwIfAborted()`, and serialize `modify` operations through a provider-keyed promise queue.
- [ ] Store Pi `Credential` and `ModelsStoreEntry` JSON only; do not add a migration because `settings_store` is already the durable backend.
- [ ] Run `pnpm vitest run tests/unit/pi-stores.test.ts tests/integration/settings.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/application/src/provider-runtime/pi-stores.ts tests/unit/pi-stores.test.ts && git commit -m "feat: persist pi provider state"`.

### Task 3: Curated Provider Policy, Aliases, and Extension Registration

- [ ] Add policy tests in `tests/unit/pi-provider-policy.test.ts` asserting:

```ts
expect(canonicalProviderId('opencode-go-v1')).toBe('opencode-go');
expect(canonicalProviderId('generic-openai')).toBe('custom-openai');
expect(isCuratedProvider(builtinById.get('openai')!)).toBe(true);
expect(isCuratedProvider(builtinById.get('amazon-bedrock')!)).toBe(false);
expect(providerEnvironmentKey('openai')).toBe('OPENAI_API_KEY');
```

- [ ] Run `pnpm vitest run tests/unit/pi-provider-policy.test.ts` and observe the missing module failure.
- [ ] Create `packages/providers/src/pi/provider-policy.ts` with a stable alias map, an explicit environment-key map for every exposed built-in, `custom-openai`, and a curated-provider predicate that permits interactive API-key providers while excluding ambient cloud/OAuth-only providers.
- [ ] Extend `HarnessExtensionRegistry` with a separate Pi registration seam, keeping the legacy adapter registration for installed third-party extensions:

```ts
export type PiModelProviderRegistration = { manifest: ModelProviderManifest; provider: Provider };
registerPiModelProvider(manifest: ModelProviderManifest, provider: Provider): void;
piModelProvider(id: string): PiModelProviderRegistration | undefined;
piModelProviders(): PiModelProviderRegistration[];
```

- [ ] Update `registerCoreExtensions` to register the curated `builtinProviders()` through `registerPiModelProvider`, derive manifest defaults from each provider's Pi models, and register secret setting manifests using the policy environment keys. Register one `custom-openai` manifest but defer its concrete Pi provider until configured.
- [ ] Keep `opencode-go-v1` and `generic-openai` visible only as resolution aliases, not duplicate catalog entries.
- [ ] Expand `tests/unit/extension-registry.test.ts` for duplicate IDs across Pi and legacy registrations and trusted Pi provider retrieval.
- [ ] Run `pnpm vitest run tests/unit/pi-provider-policy.test.ts tests/unit/extension-registry.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/providers/src/pi/provider-policy.ts packages/extensions/src/registry.ts packages/extensions/src/core.ts tests/unit/pi-provider-policy.test.ts tests/unit/extension-registry.test.ts && git commit -m "feat: register curated pi providers"`.

### Task 4: Harness-to-Pi Message and Tool Bridge

- [ ] Add `tests/unit/pi-message-bridge.test.ts` covering system prompt coalescing, user/assistant/tool history, tool-call IDs, malformed tool JSON avoidance, tool schema translation, output text, reasoning text, tool calls, usage, stop reason, response ID, and error messages.
- [ ] Include a multi-turn history fixture:

```ts
const context = toPiContext([
  { role: 'system', content: 'Protocol' },
  { role: 'user', content: 'Speak' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_notes', arguments: {} }] },
  { role: 'tool', toolCallId: 'c1', content: '{"ok":true}' },
], [openAiToolSchema]);
expect(context.messages.map(message => message.role)).toEqual(['user', 'assistant', 'toolResult']);
expect(context.systemPrompt).toBe('Protocol');
```

- [ ] Run `pnpm vitest run tests/unit/pi-message-bridge.test.ts` and confirm the missing bridge failure.
- [ ] Implement `packages/providers/src/pi/message-bridge.ts`:
  - combine system messages into `Context.systemPrompt`;
  - timestamp converted messages deterministically with `0` because persisted harness order is authoritative;
  - translate harness assistant messages into Pi text/tool-call content;
  - recover tool names from preceding assistant calls for `ToolResultMessage`;
  - translate OpenAI-shaped tools into Pi `Tool` values without adding `typebox` as a direct dependency;
  - translate Pi final assistant content and usage back to `ProviderCallResult` fields.
- [ ] Add an event mapper for `text_delta`, `thinking_delta`, and `toolcall_start`; ignore bookkeeping events.
- [ ] Run `pnpm vitest run tests/unit/pi-message-bridge.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/providers/src/pi/message-bridge.ts tests/unit/pi-message-bridge.test.ts && git commit -m "feat: bridge simulator messages to pi"`.

### Task 5: Custom OpenAI-Compatible Provider and Protocol Detection

- [ ] Add `tests/unit/pi-custom-provider.test.ts` using local fake HTTP servers for `/models`, `/responses`, and `/chat/completions`.
- [ ] Cover these exact detector decisions:
  - successful Responses probe selects `openai-responses`;
  - Responses `404`, `405`, or `501` permits a Chat Completions probe;
  - Responses `401`, `403`, `408`, `429`, 5xx, abort, timeout, or transport failure does not fall back;
  - redirects are rejected;
  - base URLs must be `http`/`https`, reject embedded credentials, and non-loopback HTTP requires the existing explicit insecure-provider opt-in;
  - detected protocol is cached by normalized base URL, credential revision, model ID, and Pi version.
- [ ] Run `pnpm vitest run tests/unit/pi-custom-provider.test.ts` and confirm the missing module failure.
- [ ] Implement `packages/providers/src/pi/custom-provider.ts` with:

```ts
export function createCustomOpenAIProvider(config: CustomProviderConfig): Provider {
  const api = config.protocol === 'openai-responses'
    ? openAIResponsesApi()
    : openAICompletionsApi();
  return createProvider({
    id: 'custom-openai',
    name: 'Custom OpenAI-compatible',
    baseUrl: normalizeBaseUrl(config.baseUrl),
    auth: keyOrKeylessAuth(),
    models: [customModel(config)],
    api,
  });
}
```

- [ ] Implement `detectCustomProtocol` with small, explicit, potentially billable calls. Use `max_tokens: 1` for Chat Completions and `max_output_tokens: 1` for Responses; return normalized status/error data without response bodies.
- [ ] Implement canonical reasoning probes using `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; cache only successful/unsupported deterministic results.
- [ ] Reuse the existing provider-origin policy intent, move it behind a generic `assertProviderBaseUrlAllowed`, and test custom loopback HTTP separately from external HTTPS.
- [ ] Run `pnpm vitest run tests/unit/pi-custom-provider.test.ts tests/integration/provider-origin.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/providers/src/pi/custom-provider.ts packages/providers/src/origin-policy.ts tests/unit/pi-custom-provider.test.ts tests/integration/provider-origin.test.ts && git commit -m "feat: add custom pi inference provider"`.

### Task 6: Pi ProviderAdapter and Runtime Ownership

- [ ] Add `tests/unit/pi-provider-adapter.test.ts` with a fake Pi `Models` object/stream. Assert model selection, explicit environment credential precedence, `maxAttempts -> maxRetries`, deadline-clamped `timeoutMs`, tool and stream event conversion, request/response audit redaction, error taxonomy, cancellation, idle timeout, and byte-estimated token counting.
- [ ] Run `pnpm vitest run tests/unit/pi-provider-adapter.test.ts` and confirm failure.
- [ ] Implement `packages/providers/src/pi/adapter.ts` as a stable `ProviderAdapter`:

```ts
const stream = models.streamSimple(model, context, {
  apiKey: effectiveCredential,
  reasoning: normalizeThinkingLevel(input.reasoningEffort),
  maxTokens: input.maxOutputTokens,
  maxRetries: Math.max(0, (input.maxAttempts ?? 3) - 1),
  timeoutMs: Math.min(input.perRequestTimeoutMs, remainingMs(input.deadlineAt)),
  signal: AbortSignal.any([input.signal, deadline.signal]),
  onPayload: payload => { rawRequest = redactProviderAudit({ provider, model, payload }); },
  onResponse: response => { responseMeta = redactProviderAudit(response); },
});
```

- [ ] Consume Pi stream events when `input.onEvent` exists and race each next event against the harness streaming-idle timeout. Otherwise await `stream.result()`.
- [ ] Map Pi/HTTP/abort errors into the existing stable provider failure codes; do not add another retry loop.
- [ ] Implement `packages/application/src/provider-runtime/pi-provider-runtime.ts`:
  - create `Models` with the settings-backed stores;
  - register Pi providers from the extension registry;
  - load and replace the dynamic `custom-openai` provider from stored configuration;
  - resolve canonical IDs/legacy aliases;
  - return provider summaries, models, reasoning levels, credential status, and adapters;
  - resolve `process.env[providerEnvironmentKey(id)]` before stored credentials;
  - persist custom configuration separately from its credential.
- [ ] Add runtime integration tests in `tests/integration/pi-provider-runtime.test.ts` for persisted state across application restarts, environment override, custom reconfiguration, aliases, and model/reasoning reads.
- [ ] Export the new provider modules from `packages/providers/src/index.ts`.
- [ ] Run `pnpm vitest run tests/unit/pi-provider-adapter.test.ts tests/integration/pi-provider-runtime.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/providers/src/pi packages/providers/src/index.ts packages/application/src/provider-runtime tests/unit/pi-provider-adapter.test.ts tests/integration/pi-provider-runtime.test.ts && git commit -m "feat: run simulator providers through pi"`.

### Task 7: Application Configuration, Run Snapshots, and Compatibility

- [ ] Extend `tests/integration/provider-probe.test.ts` and `tests/integration/run-preflight.test.ts` before implementation to verify:
  - new runs resolve the selected provider/model/reasoning defaults;
  - `opencode-go-v1` snapshots canonical `opencode-go` or remains resolvable as an alias;
  - `generic-openai` snapshots the current custom base URL/protocol;
  - changing custom settings does not change an existing run snapshot;
  - credentials never enter the run JSON;
  - unsupported model/reasoning combinations fail preflight deterministically;
  - mock runs remain credential-free and unchanged.
- [ ] Run the two tests and confirm their new assertions fail.
- [ ] Refactor `packages/application/src/provider-configuration.ts` into a compatibility facade over `PiProviderRuntime`; delete manual `/models` parsing, guessed reasoning metadata endpoints, and direct `OpenCodeGoAdapter` construction.
- [ ] Keep `runtimeSettings()` wire-compatible for existing web consumers while sourcing its selected provider from `provider.default.id`, `provider.default.model`, and `provider.default.reasoning-level`. Fall back to `opencode-go`, the provider's first/default model, and the model's highest supported reasoning level.
- [ ] Wire a single `PiProviderRuntime` into `HarnessApplication` before constructing `ProviderConfigurationService`, and expose canonical methods:

```ts
listProviders(): Promise<ProviderSummary[]>;
putProviderCredential(providerId: string, apiKey: string): Promise<ProviderSummary>;
deleteProviderCredential(providerId: string): Promise<void>;
listProviderModels(providerId: string, refresh?: boolean): Promise<ProviderModelSummary[]>;
listProviderReasoningLevels(providerId: string, modelId: string): Promise<string[]>;
configureCustomProvider(input: CustomProviderMutation): Promise<ProviderSummary>;
probeProviderCapabilities(providerId: string, input: ProviderCapabilityProbeInput): Promise<ProviderProbeResult>;
```

- [ ] Preserve a legacy factory fallback only for installed third-party extensions that have not registered a Pi `Provider`; core providers must always use Pi.
- [ ] Update provider config hashing to include provider ID, model, reasoning level, custom base URL/protocol, credential source, and credential revision, but never credential material.
- [ ] Run `pnpm vitest run tests/integration/provider-probe.test.ts tests/integration/run-preflight.test.ts tests/integration/mock-run.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add packages/application/src/index.ts packages/application/src/provider-configuration.ts packages/contracts/src/run.ts tests/integration/provider-probe.test.ts tests/integration/run-preflight.test.ts && git commit -m "refactor: route provider configuration through pi"`.

### Task 8: Canonical Provider API and Security Matrix

- [ ] Add failing route coverage to `tests/integration/api.test.ts`, `tests/integration/api-response-schemas.test.ts`, and `tests/integration/route-security-matrix.test.ts` for:

```text
GET    /api/v1/providers
PUT    /api/v1/providers/:providerId/credential
DELETE /api/v1/providers/:providerId/credential
GET    /api/v1/providers/:providerId/models
POST   /api/v1/providers/:providerId/models/refresh
GET    /api/v1/providers/:providerId/models/:modelId/reasoning-levels
PUT    /api/v1/providers/custom-openai
POST   /api/v1/providers/:providerId/probes
```

- [ ] Assert all routes require operator authorization, all writes validate bodies, credential responses never echo secrets, unknown providers return a stable 404, and the explicit probe endpoint is the only route that sends inference requests.
- [ ] Run the three integration files and confirm the new route assertions fail.
- [ ] Implement the canonical routes in `apps/api/src/routes/admin.ts` using the Task 1 schemas and `toHttpError` mapping.
- [ ] Retain compatibility wrappers:
  - `GET /reasoning-efforts` delegates to canonical reasoning levels;
  - `GET /connection` performs metadata/auth readiness only and does not infer;
  - `POST /api/v1/provider-probe` delegates to the canonical probe.
- [ ] Return `202` only if a refresh is deliberately asynchronous; otherwise return a deterministic refresh result with `200`.
- [ ] Run `pnpm vitest run -c vitest.integration.config.ts tests/integration/api.test.ts tests/integration/api-response-schemas.test.ts tests/integration/route-security-matrix.test.ts tests/integration/provider-probe.test.ts` and `pnpm typecheck`.
- [ ] Commit with `git add apps/api/src/routes/admin.ts packages/contracts/src/providers.ts tests/integration/api.test.ts tests/integration/api-response-schemas.test.ts tests/integration/route-security-matrix.test.ts && git commit -m "feat: expose canonical provider api"`.

### Task 9: First-Class Provider Settings UI

- [ ] Update `tests/e2e/settings.spec.ts` first to cover selecting a provider, saving/removing its credential, loading its models, selecting a model/reasoning level, configuring `custom-openai`, refreshing models, and explicitly acknowledging/running a potentially billable probe.
- [ ] Add focused component tests if the repository's current browser harness cannot deterministically cover loading/error transitions; otherwise keep this behavior in the E2E test.
- [ ] Run `pnpm playwright test tests/e2e/settings.spec.ts` against the existing dev harness and confirm the new selectors/actions fail.
- [ ] Add canonical provider DTOs to `apps/web/src/types.ts` and a React Query hook in `apps/web/src/api/provider-queries.ts` for `GET /api/v1/providers`.
- [ ] Update `apps/web/src/components/SettingsPage.tsx`:
  - provider select comes from canonical summaries, not extension manifests;
  - credential input/save/delete applies only to the selected provider;
  - endpoint is read-only/hidden for built-ins and editable for `custom-openai`;
  - model refresh uses the explicit refresh route;
  - model/reasoning fetches use canonical routes;
  - custom provider has base URL, model ID/name, protocol (`auto`, Responses, Chat Completions), and optional API-key controls;
  - the probe button warns that the call may incur provider charges and then calls the explicit probe route;
  - keyless custom providers can probe/run without a fake credential.
- [ ] Update `apps/web/src/App.tsx` mutations, invalidations, defaults, and notices. Keep generic web-search settings unchanged.
- [ ] Add minimal styles to `apps/web/src/styles/settings.css` only where existing primitives cannot express the new controls.
- [ ] Run `pnpm typecheck`, `pnpm build`, and `pnpm playwright test tests/e2e/settings.spec.ts`.
- [ ] Commit with `git add apps/web/src/App.tsx apps/web/src/types.ts apps/web/src/api/provider-queries.ts apps/web/src/components/SettingsPage.tsx apps/web/src/styles/settings.css tests/e2e/settings.spec.ts && git commit -m "feat: add first-class provider settings"`.

### Task 10: Remove the Copied Provider Stack and Verify Parity

- [ ] Before deletion, add or update regression tests so they exercise Pi for OpenCode streaming, tool calls, error mapping, retry configuration, origin protection, and audit redaction. Rename tests away from `OpenCodeGoAdapter` where needed.
- [ ] Run the provider-focused unit/integration suite and capture a passing baseline.
- [ ] Delete only code made obsolete by the Pi path:

```text
packages/providers/src/catalog.ts
packages/providers/src/data/opencode-go.json
packages/providers/src/data/opencode.json
packages/providers/src/opencode-go.ts
```

- [ ] Remove obsolete exports/imports and the old guessed reasoning discovery. Keep generic origin/redaction/error helpers if the Pi bridge still uses them.
- [ ] Add `tests/performance/pi-bridge-overhead.test.ts` as an opt-in benchmark (not a normal CI timing assertion) that converts a representative 100-message context 1,000 times and reports p50/p95; document the target of no more than 10 ms p95 local bridge overhead.
- [ ] Update `README.md` and provider customization documentation with provider selection, environment variables, server-side credentials, custom-provider security rules, explicit paid probes, aliases, and the boundary that Pi supplies provider I/O but not the simulator agent loop.
- [ ] Run the complete verification matrix:

```bash
pnpm lint
pnpm check:architecture
pnpm typecheck
pnpm test
pnpm test:integration
pnpm build
pnpm playwright test tests/e2e/settings.spec.ts
```

- [ ] Inspect `git diff --check`, `git status --short`, and `git diff --stat`; verify `playwright.config.ts` remains an unstaged user change and no credentials or generated artifacts are present.
- [ ] Commit with `git add README.md docs packages apps tests pnpm-lock.yaml package.json ':!playwright.config.ts' && git commit -m "refactor: complete pi provider migration"`.

## Final Acceptance Checklist

- [ ] Every built-in core provider invocation passes through Pi; mock mode and legacy third-party adapter extensions still work.
- [ ] Provider credentials are server-held, environment-first, redacted, and absent from run/export/audit payloads.
- [ ] Models and reasoning levels come from Pi metadata or explicit custom-provider probes, never guessed metadata URLs.
- [ ] Custom protocol auto-detection follows the deterministic fallback matrix and is only triggered explicitly.
- [ ] Existing provider IDs and compatibility routes remain resolvable.
- [ ] Existing runs retain custom base URL/protocol snapshots across later settings changes.
- [ ] Full tests, typecheck, build, architecture checks, and the settings E2E pass.
- [ ] The copied Pi catalog and bespoke OpenCode adapter are gone.
