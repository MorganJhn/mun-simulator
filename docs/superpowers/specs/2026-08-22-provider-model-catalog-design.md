# Provider Model Catalog Design

**Date:** 2026-08-22
**Status:** Draft
**Authors:** Harness team

## Purpose

Replace the single `provider.default` model with a per-user catalog of models discovered from authenticated providers. Authenticating a provider immediately logs its models into the catalog; the model picker (Settings Models tab and CreateRunSheet per-delegate/role) shows only authenticated catalog models grouped by provider.

## Context

* Current: `draft.provider.model` is a single default model string; global `model.default/chair/monitor` are also free-form strings; picker options come from `useProviderModels(providerId)` which fetches live via `POST /models/refresh` or probe. Provider default remains even when no provider authenticated.
* New per-delegate/role feature added `delegateModels`/`roleModels` but still relies on free-form model strings and provider default fallback.
* Desired: No provider default; catalog is source of truth; only authenticated providers' models appear in pickers.

## Requirements

* **Log on auth:** Immediately after a provider's credentials are saved and verified (via `providerConfig.setSettingValue` + `POST /api/v1/provider-probe` or `POST /models/refresh` success), fetch that provider's models via `PiProviderRuntime` and persist them to a catalog.
* **Catalog scope:** Contains models from all providers, but picker shows only those from currently authenticated providers (credential source != 'none' and apiKeyConfigured).
* **Picker grouping:** Dropdown grouped by provider (e.g., `OpenAI — gpt-4o`, `Anthropic — claude-3.5`).
* **Global + per-run pickers:** All pickers (Settings Models tab `model.default/chair/monitor` and CreateRunSheet per-delegate/role) draw from the same filtered catalog; no free-form model ID input.
* **Remove provider default:** `draft.provider.model` no longer used as fallback; `model.default` is the default for delegates when no per-delegate override; if catalog empty, picker shows empty state with “Authenticate a provider to populate catalog”.
* **Persistence:** Catalog survives restarts; stored durably.

## Architecture

```
Auth flow: POST /api/v1/settings (provider api key) or POST /provider-probe
  -> ProviderConfigurationService.authenticateProvider(providerId)
  -> PiProviderRuntime.listModels(providerId)  (or probe)
  -> CatalogService.upsert(providerId, models[])  -> settings_store key `model.catalog` (JSON) or new table

Picker: useModelCatalog() -> GET /api/v1/models/catalog (filtered to authenticated)
  -> SettingsPage Models tab: <select> grouped by provider
  -> CreateRunSheet: same hook, grouped options, global defaults prefilled from catalog
```

* **Storage option A (settings):** Single setting `model.catalog` with value JSON stringified `Record<providerId, ProviderModelSummary[]>`. Simple, reuses existing `settings_store`, no migration. Upsert replaces that provider's entry.
* **Storage option B (table):** New `provider_model_catalog` table (`provider_id`, `model_id`, `name`, `updated_at`). More queryable, but requires migration and repository.
* **Chosen:** Option A for minimal change; catalog is small (100s of models) and accessed as a whole.

* **Filtering:** At read time, `CatalogService.listAuthenticated()` checks `providerConfig.isAuthenticated(providerId)` (via `credentialSource` and `apiKeyConfigured`) and returns only those providers' models. Unauthenticated providers remain in stored catalog but not returned.

## Data Model

* **Setting:** `model.catalog` (`kind: 'string'`, `section: 'models'`, `secret: false`, `maxLength: 65536`) storing JSON: `{"opencode-go": [{id:"gpt-4o", name:"GPT-4o", ...}], "anthropic": [...]}`.
* **API:** `GET /api/v1/models/catalog` returns `{ providers: [{ providerId, models: ProviderModelSummary[] }] }` filtered to authenticated.
* **RunConfig:** No change; `delegateModels`/`roleModels` still store model IDs (now guaranteed to be from catalog at creation time, but not validated against catalog at run start to allow catalog evolution).

## Provider Default Removal

* **Web:** `draft.provider.model` field removed from `DraftSettings` and `CreateRunSheet` provider section; SettingsPage Provider tab no longer shows “Model” text field; only catalog pickers remain.
* **API:** `POST /api/v1/runs` no longer accepts `model` at top level or `provider.model` as default; `model.default` is used. For backwards compat, if `model` is sent, it is ignored or mapped to `model.default` for old clients. Existing runs with `provider.model` continue to work as fallback when `delegateModels` missing, but new runs without catalog will require a model selection (validation error if none).
* **Persistence:** No migration; old runs retain `provider.model` as before.

## Web UI

### SettingsPage — Models tab

* Uses `useModelCatalog()` (new query) instead of `useProviderModels(providerId)`.
* Renders three pickers (`model.default`, `model.chair`, `model.monitor`) with `<select>` grouped via `<optgroup label={providerName}>`.
* Empty state: “No authenticated models — authenticate a provider in the Providers tab to populate the catalog.” with button to switch tab.
* On auth success in Providers tab, automatically invalidates catalog query so Models tab updates without manual refresh.

### CreateRunSheet

* `useModelCatalog()` for options; same grouping.
* `globalDefaultModel` now comes from `model.default` setting (which itself is from catalog); if catalog empty, delegate rows show empty state.
* `handleCreate` unchanged; still sends `delegateModels` keyed by country (normalized server-side).

## API & Services

* **CatalogService** (`packages/application/src/catalog-service.ts`):
  ```ts
  upsert(providerId: string, models: ProviderModelSummary[]): void // writes to settings_store model.catalog
  list(): Record<string, ProviderModelSummary[]> // reads and parses
  listAuthenticated(): { providerId, providerName, models }[] // filters via providerConfig
  ```
* **Hook:** `apps/web/src/api/catalog-queries.ts`: `useModelCatalog()` → `GET /api/v1/models/catalog`.
* **Auth wiring:** In `ProviderConfigurationService` after successful `setSettingValue` for provider api key or after `providerProbe` success, call `catalogService.upsert` with models from `piRuntime.listModels(providerId)` or probe result.

## Migration

* No DB migration for runs; `draft.provider.model` removal is web-only; API still tolerates old field.
* New setting `model.catalog` defaults to `{}` (empty).

## Testing

* Unit: `CatalogService` upsert/list/filter; `normalize` still works; `tsc` clean.
* Integration: Authenticate mock provider → `GET /models/catalog` returns its models; de-authenticate → filtered out.
* E2E: Settings → authenticate → Models tab shows grouped models; CreateRunSheet shows same; remove provider default field no longer appears.

## Out of Scope

* Per-model reasoningEffort mapping (still global)
* Model versioning or deprecation
* Catalog sharing across users (single-tenant for now)

## Verification

* `pnpm exec tsc --noEmit --incremental false` clean
* `pnpm vitest run tests/unit/catalog.test.ts` (new)
* Manual: authenticate `mock` provider, verify catalog populated and pickers grouped

