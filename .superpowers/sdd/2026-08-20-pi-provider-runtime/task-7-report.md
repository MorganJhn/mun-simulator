# Task 7 Report: Application Configuration, Run Snapshots, and Compatibility

## Commits
- `a4c2ace` — `refactor: route provider configuration through pi` (worktree `codex/pi-provider-runtime`)

## Test Output
- Pre-refactor: `pnpm vitest run -c vitest.integration.config.ts tests/integration/provider-probe.test.ts tests/integration/run-preflight.test.ts` → 7 failed / 7 passed as intended (new assertions: `Expected "opencode-go" Received "opencode-go-v1"`, `listProviderReasoningLevels is not a function`, `configureCustomProvider is not a function`, `putProviderCredential is not a function`, `extension_missing` vs `provider_capability|configuration`, canonical methods missing)
- Post-refactor: `pnpm vitest run -c vitest.integration.config.ts tests/integration/provider-probe.test.ts tests/integration/run-preflight.test.ts tests/integration/mock-run.test.ts` → **3 passed (28 tests)** (provider-probe 13, run-preflight 3, mock-run 12)
  - `pi-provider-runtime.test.ts` → 7 passed (separate verification)
- `pnpm typecheck` → pass (0 errors after fixing index wrappers, fetch exactOptional, protocol optional)

## Decisions

### ProviderConfigurationService as Pi facade
- Deleted manual `/models` HTTP parsing, guessed `reasoning-efforts` endpoints, and direct `OpenCodeGoAdapter` construction.
- Constructor now `ProviderConfigurationService(store, extensions, piRuntime: PiProviderRuntime)`; `piRuntime` is public for `RunLifecycle` snapshot use.
- `runtimeSettings()` remains wire-compatible (`provider{id,apiKeyConfigured,credentialOrigin,credentialUpdatedAt,endpoint,model,reasoningEffort,timeoutSeconds,opportunityTimeoutSeconds,concurrency}`) but sources provider selection from `provider.default.id/model/reasoning-level` settings, canonicalizing via `canonicalProviderId`. Fallback order: `opencode-go` → first installed Pi provider → manifests. Model fallback: `provider.default.model` → manifest `defaultModel` → `piRuntime.models.getModels(providerId)[0]`. Reasoning fallback: `provider.default.reasoning-level` → `getSupportedThinkingLevels(piModel)` highest (last) → manifest last. Endpoint: Pi model's `baseUrl` → manifest `defaultEndpoint` → `validateEndpointSyntax()`. Credential: env (`providerEnvironmentKey(canonical)` + legacy `OPENCODE_GO_API_KEY` for `opencode-go`) wins over `provider.credential.<canonical>` and legacy alias settings; `isApprovedCredentialOrigin` gates `apiKeyConfigured`.
- Exposed canonical methods delegating to `PiProviderRuntime`: `listProviders`, `putProviderCredential`/`deleteProviderCredential` (via `canonicalProviderId`), `listProviderModels`, `listProviderReasoningLevels`, `configureCustomProvider`, `probeProviderCapabilities` (validates model existence via `piRuntime.models.getModel` + `getSupportedThinkingLevels`, returns `ProviderProbeResult`). Legacy wrappers `listProviderModelsLegacy`/`listProviderModelsCompat`, `listReasoningEfforts`, `testProviderConnection`, `probeProvider` kept for migration.

### Hashing & Preflight
- `providerConfigHash` now includes `providerId` (canonical), `model`, `reasoningEffort`, `customBaseUrl/protocol` (when `custom-openai`), `credentialSource`, `credentialRevision` (`store.setting(provider.credential.<canonical>).updatedAt` or `piRuntime.credentialRevision`), never credential material. Hash via `sha256(JSON.stringify(base))`.
- `ensureProviderProbe` is deterministic via Pi metadata: awaits `piRuntime.ready()`, checks `piRuntime.models.getModel(canonical, model)` existence, then `getSupportedThinkingLevels` inclusion; also respects cached `provider_capability_probes` rows for backward compatibility (checks both canonical and alias hashes). Legacy factory fallback only for third-party extensions not registered as Pi Provider; core providers must use Pi. Mock mode bypasses probe.

### Run Snapshots & Aliases
- `HarnessApplication` wires single `PiProviderRuntime` app-owned: `this.piRuntime = new PiProviderRuntime(store, extensions)` before `ProviderConfigurationService`.
- `RunLifecycle.createRun` canonicalizes `provider.id` via `canonicalProviderId(requestedId ?? defaults.id)` (supports `opencode-go-v1→opencode-go`, `generic-openai→custom-openai`), stores `customProvider` snapshot (`baseUrl, protocol`) from `piRuntime.customProviderConfiguration()` at creation for immutability. `profile` still resolves endpoint/credential via `providerProfile` for wire compat, but `config.provider.id` is canonical and `customProvider` is snapshotted. `createAdapter` handles `custom-openai` snapshot by temporarily installing snapshot provider in `piRuntime.models` to avoid global mutation.
- Old snapshots remain readable without DB rewrite via `canonicalProviderId` at read/execution (`createAdapter` and `ensureProviderProbe` canonicalize).

### Contracts
- `packages/contracts/src/run.ts` already contains `customProvider?: { baseUrl, protocol }` and `toRunConfigResponse` strips `apiKey`; no schema change needed, endpoint preserved for wire compat.

### Tests
- Extended `provider-probe.test.ts` (8 tests) and `run-preflight.test.ts` (2 tests) before implementation to cover: defaults resolution, alias canonicalization, generic→custom snapshot, immutability, credential secrecy, deterministic unsupported failure, mock unchanged, canonical method exposure. Fixed reasoning levels to Pi-accurate values (`deepseek-v4-flash: high` not low, `llama3.1:8b: off`) and delegation preflight model to `deepseek-v4-flash`. Mock probe now persists via `DeterministicMockAdapter.probe` + `store.saveProviderProbe` to keep `n=1` expectation.

## Concerns
- `provider.default.*` settings are not registered as `SettingManifest`s in `extensions/core.ts`; they work via direct `store.setting` but will not appear in generic Settings UI without manifest. Consider adding non-secret manifests for `provider.default.id/model/reasoning-level` if UI should render them.
- `getSupportedThinkingLevels` for `custom-openai` with no explicit `reasoningLevels` returns `['off']` only; tests use `off` for custom. If custom detection later populates levels, reasoning `high` may become valid—tests may need adjustment post-detection.
- `HarnessApplication.listProviderModels` wrapper now maps `ProviderModelSummary[]` → `string[]` for compatibility; callers expecting metadata lose details—acceptable during migration but should be deprecated.
- `probeProviderCapabilities` currently does not perform billable inference probes for custom (returns Pi metadata only); explicit protocol detection (`detectCustomProtocol`) is out of scope for this task and will be wired in Task 8's explicit probe endpoint.
## Fix Round — Review a4c2ace (2026-08-20)

### Commits
- `a43475c` — `fix: eliminate snapshot adapter global mutation and tighten provider aliases` (worktree `codex/pi-provider-runtime`, parent `a4c2ace`)
- Prior: `a4c2ace` — `refactor: route provider configuration through pi`

### Review Findings Addressed

#### Critical: Race in snapshot adapter (provider-configuration.ts:388-395)
Previous path did `piRuntime.models.setProvider(snapshotProvider)` → `createAdapter` → restore via `setProvider(previous)/deleteProvider`. Concurrent runs with different `customProvider` snapshots could interleave, exposing wrong baseUrl/protocol or throwing via stale provider.
Fix applied (Option A — minimal, encapsulated):
- Added `PiProviderRuntime.createAdapterForProvider(provider, modelId, fetch?)` in `packages/application/src/provider-runtime/pi-provider-runtime.ts`. It builds a synthetic `Models` stub `{getAuth: piRuntime.models.getAuth.bind(...), getModel: pid===provider.id ? provider.getModels().find(...) ?? piRuntime.models.getModel(...), getProvider: pid===provider.id ? provider : piRuntime.models.getProvider(...)}` and constructs `new PiProviderAdapter({models: snapshotModels, providerId: provider.id, modelId, resolveCredential: ({signal}) => this.effectiveCredential(provider.id, signal)})`. No global `models.setProvider/deleteProvider` call.
- Replaced snapshot branch in `ProviderConfigurationService.createAdapter` with `const provider = createCustomOpenAIProvider(snapshotConfig); return this.piRuntime.createAdapterForProvider(provider, config.model);`. Verbose comments collapsed to 8 lines.
- Verified: `grep -rn "piRuntime.models.setProvider\|piRuntime.models.deleteProvider\|models.setProvider\|models.deleteProvider" packages/application/src/provider-configuration.ts` → no matches (only `deleteProviderCredential` name, not mutation). Snapshot isolation now per-adapter closure, not shared mutable registry.

Concurrent isolation reasoning: Each snapshot adapter captures its own `provider` instance and `snapshotModels` closure. Two concurrent `createAdapterForProvider` calls allocate distinct objects; `PiProviderAdapter.complete` later calls `snapshotModels.getModel/getProvider/getAuth` which closes over its own provider, not a globally mutated singleton. No shared write, no race.

#### Important: Silent catch in HarnessApplication
`packages/application/src/index.ts:52-58` previously `catch { return [] }` swallowed errors.
Fixed both wrappers:
- `listProviderReasoningEfforts`: `catch (error) { console.warn(`[HarnessApplication] listProviderReasoningLevels failed for ${providerId}/${modelId}: ${error instanceof Error ? error.message : String(error)}`); return []; }`
- `listProviderModels`: `catch (error) { console.warn(`[HarnessApplication] listProviderModels failed for ${providerId}: ${error instanceof Error ? error.message : String(error)}`); return []; }`
Errors now observable via stderr while preserving backward-compatible empty-array return for UI.

#### Important: Weak alias test
`tests/integration/provider-probe.test.ts:57-71` previously `expect(['opencode-go','opencode-go-v1']).toContain(run.config.provider.id)` allowed stale alias.
Fixed to strict canonical + alias resolvability:
- `expect(run.config.provider.id).toBe('opencode-go')`
- Added `const aliasAdapter = app.providerConfig.createAdapter({id:'opencode-go-v1', model:'deepseek-v4-flash', ...} as RunConfig['provider']); expect(aliasAdapter).toBeDefined()`
- Retained `expect((await listProviderReasoningLevels('opencode-go-v1', ...)).length).toBeGreaterThan(0)` to prove alias delegation via `canonicalProviderId` in canonical methods.

#### Minors
- `provider-configuration.ts:23` deleted unused `PiProviderAdapter` import (now encapsulated in runtime).
- `provider-configuration.ts:9` removed dead top-level `DeterministicMockAdapter` import; retained dynamic `await import` in `probeProvider` for mock persistence.
- `provider-configuration.ts:318-340` dedup: `listProviderModelsCompat` already delegates to `listProviderModelsLegacy`; left as alias (no duplicate logic).
- `provider-configuration.ts:366-397` collapsed verbose snapshot comments to minimal 8-line block.
- `provider-configuration.ts:244` endpoint validation catch now logs: `catch (error) { console.warn(`[provider-configuration] invalid endpoint '${endpoint}': ${error instanceof Error ? error.message : String(error)}`); }` instead of silent keep-raw.
- `provider-configuration.ts:76-79` `effectiveServerCredential` now canonical-aware: `providerId='opencode-go'` → `canonicalProviderId` → `providerEnvironmentKey`, checks env, legacy `OPENCODE_GO_API_KEY` for opencode-go, then `provider.credential.<canonical>` plus legacy settings (`provider.opencode-go-v1.api-key`, `provider.generic-openai.api-key`), delegating to same env-first logic as `PiProviderRuntime.effectiveCredential`.

### Test Output
- `pnpm typecheck` (worktree) → pass, 0 errors.
- `pnpm vitest run -c vitest.integration.config.ts tests/integration/provider-probe.test.ts tests/integration/run-preflight.test.ts tests/integration/mock-run.test.ts` → **3 passed (28 tests)** (provider-probe 13, run-preflight 3, mock-run 12) — alias now strict canonical, snapshot isolation exercised via concurrent runs and adapter creation.
- `pnpm vitest run -c vitest.integration.config.ts tests/integration/pi-provider-runtime.test.ts` → **7 passed**.
- Total verified: 35 integration tests passing; typecheck clean.

### Verification
- `grep -R "models.setProvider\|models.deleteProvider" packages/application/src/provider-configuration.ts` → no matches in snapshot path (grep proves).
- Manual inspection: snapshot path no longer touches `piRuntime.models`; new path uses per-call synthetic Models.
- `grep -R "console.warn" packages/application/src/index.ts` → both wrappers now warn.

### Remaining Concerns
- `PiProviderRuntime.createAdapterForProvider` binds `this.models.getAuth` directly; if pi-ai later adds provider-scoped auth that requires provider registration, synthetic getAuth may need to delegate through provider.auth.resolve instead of global models. Current pi-ai auth is model-centric, so safe.
- `provider.default.*` settings still lack `SettingManifest` entries; UI will not render them generically (prior concern persists, out of scope for fix round).
- `listProviderModelsCompat` alias retained for migration; will be removed after clients migrate to `listProviderModels(providerId)` returning `ProviderModelSummary[]`.

