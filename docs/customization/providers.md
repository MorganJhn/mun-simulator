# Model providers — Pi runtime

Pi (`@earendil-works/pi-ai` 0.84.2) owns provider I/O. The harness registers curated Pi providers and one configurable custom OpenAI-compatible provider; every built-in invocation goes through `PiProviderAdapter` via `PiProviderRuntime`.

## Canonical provider surface

- `GET /api/v1/providers` — installed provider summaries (`{ id, title, kind, baseUrl?, credential: { configured, source, updatedAt? }, modelCount }`).
- `PUT /api/v1/providers/:providerId/credential` / `DELETE /api/v1/providers/:providerId/credential` — server-held credential (SQLite, restart-safe). Env wins if set.
- `GET /api/v1/providers/:providerId/models` — last-known Pi catalog (no network). `POST /api/v1/providers/:providerId/models/refresh` — explicit network refresh (failure keeps last-known + stale error).
- `GET /api/v1/providers/:providerId/models/:modelId/reasoning-levels` — Pi's `getSupportedThinkingLevels(model)`.
- `PUT /api/v1/providers/custom-openai` — non-secret custom config `{ baseUrl, modelId, modelName?, protocol: 'auto'|'openai-responses'|'openai-completions' }`. `auto` has no models and cannot create an adapter until an explicit probe resolves it.
- `POST /api/v1/providers/:providerId/probes` (and custom) — explicit potentially-billable probe (inference). Only this POST may incur charges; list/refresh never do.

All eight canonical schemas live in `packages/contracts/src/providers.ts` with `additionalProperties: false` (except the sanitized capability payload). The Settings UI warns before probing.

## Credentials — env wins, server-held, redacted

Set provider keys in the API server environment via `providerEnvironmentKey(providerId)`:

- `OPENAI_API_KEY` (openai, openai-codex, etc.), `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `OPENCODE_GO_API_KEY` (opencode-go*), `MISTRAL_API_KEY`, `GROQ_API_KEY`, etc.

Or store via `PUT /credential` from Settings. `GET` never echoes the value — only `configured/source/updatedAt`. Exports, provider records, and audit logs are scrubbed via `redactProviderAudit` / `redactSecrets`; the SettingsCredentialStore/ModelsStore persist only through `HarnessDatabase` (`settings_store`) and never expose raw keys to the client.

## Custom provider security

- `baseUrl`: HTTPS everywhere; HTTP only for `localhost` / `127.0.0.1` / `::1` (loopback). URLs with query/fragment are rejected (`normalizeCustomProviderBaseUrl` → `assertProviderBaseUrlAllowed`).
- Redirects: `redirect: 'error'` — `originLockedFetch` / `originLockedApi` throw `provider_origin_forbidden` if a request would leave the configured origin. The credential is bound to that origin only.
- Detection: `auto` is not callable; `detectCustomProtocol` probes `openai-responses` then `openai-completions` deterministically, caching by `baseUrl` + `credentialRevision` + version `0.84.2`. Only an explicit probe triggers network I/O.

## Aliases and compatibility

- `opencode-go-v1` → canonical `opencode-go` (Pi builtin).
- `generic-openai` → `custom-openai`.

The alias is resolved at config/run time (`canonicalProviderId`), but catalog enumeration only exposes the canonical ID. Stored runs keep their snapshot `provider.customProvider { baseUrl, protocol }` even if settings later change.

## Registering a provider

Curated Pi providers are registered at boot via `registerPiModelProvider`:

```ts
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { isCuratedProvider } from '../../providers/src/pi/provider-policy.js';

for (const provider of builtinProviders().filter(isCuratedProvider))
  registry.registerPiModelProvider(provider);
registry.registerPiModelProvider(customOpenAIProvider); // custom-openai
```

For legacy third-party adapters that still need the `ProviderAdapter` boundary, keep `DeterministicMockAdapter` and the `registerModelProvider` extension path — they remain for mock and custom extensions.

The `ProviderAdapter` contract is unchanged for callers:

- `complete(input)` — abort, absolute `deadlineAt`, `perRequestTimeoutMs`, tools, and `onEvent` streaming;
- `countTokens` / `probe` as before.

But for Pi builtins, the implementation is `PiProviderAdapter` which:

- maps `ProviderMessage[]` → Pi `Context` via `toPiContext` (pure, redacted);
- maps Pi `AssistantMessage` / `AssistantMessageEvent` → `ProviderCallResult` / `ProviderStreamEvent` via `toProviderCallResult` / `toProviderStreamEvent`;
- translates Pi `ModelsError` and terminal events to `ProviderHttpError` with `code/providerRequestId/retryAfterSeconds` (no secret header leakage);
- enforces `maxRetries = maxAttempts - 1` and deadline-clamped `timeoutMs` (Pi-owned retries).

## Bridge and audit

`packages/providers/src/pi/message-bridge.ts` is the only message translation layer; `serializeMessages` (legacy) remains for non-Pi paths. `PiProviderAdapter.complete` uses `redactProviderAudit` for all audit records. The local bridge overhead benchmark at `tests/performance/pi-bridge-overhead.test.ts` (opt-in `RUN_PERF=1`) shows the target ≤10 ms p95 for 100-message × 1000 conversions.

## Mock mode

`deterministic-mock` stays as the offline deterministic provider (`DET_MOCK`). Mock runs store no credential, need no allowlist, and `app.probeProvider({ mode: 'mock' })` is credential-free.

## Delegation-type routing

Set a delegation type's `providerProfileId` to a server profile such as `observer-model`. Configure that non-secret binding at startup:

```bash
MUN_MODEL_PROVIDER_PROFILE_OBSERVER_MODEL='{"id":"example-provider-v1","endpoint":"https://provider.example/v1","model":"example-model","credentialSource":"opencode_go","credentialProfileId":"OBSERVER"}'
MUN_CREDENTIAL_PROFILE_OBSERVER='server-held-secret'
MUN_PROVIDER_ALLOWED_ORIGINS='https://provider.example'
```

The run snapshot stores only `observer-model`. At runtime, the routing adapter selects the bound provider for delegates of that type and uses the run provider as fallback. Raw API keys are rejected from profile JSON.
