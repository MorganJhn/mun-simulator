# Per-Delegate & Per-Role Model Configuration Design

**Date:** 2026-08-21
**Status:** Approved
**Authors:** Harness team

## Purpose

Make models configurable per delegate (country) and per system role (chair, monitor/judge), with provider credentials saved on authentication and a revamped config menu. Provider (endpoint/creds) is saved globally; model is set both globally (default) and at runtime (per-run override).

Currently `RunConfig.provider.model` is a single model for all delegates, chair, and monitor. Operators need to assign stronger/cheaper models per delegate and per role for cost/quality, diversity experiments, and capability matching.

## Context

* `RunConfig` (`packages/contracts/src/run.ts:24`) has single `provider: { endpoint, model, reasoningEffort, ... }`.
* `ProviderConfigurationService` (`packages/application/src/provider-configuration.ts`) and `PiProviderRuntime` resolve a single provider for the run.
* `SimulationEngine` and `ProviderInvocationService` use `run.config.provider` for every `InvocationReason` (`preparation_research`, `chair_ruling`, etc.).
* Settings (`extensions/src/core.ts:173`) have `monitor.mode`, `monitor.trigger.*`, `monitor.llm.prompt`, but no per-role model defaults.
* Web settings page (`apps/web/src/components/SettingsPage.tsx`) shows a single provider/model form.

## Requirements

* **Per-delegate:** At run creation and via global default, assign a model per delegate (by country/delegateId). Example: China `gpt-4o`, Nigeria `claude-3.5`.
* **Per-role:** Separately assign `chair` and `monitor` (LLM judge) models. Chair and monitor should be able to use cheaper/faster models than delegates.
* **Provider saved:** When a provider is authenticated (API key / credential profile), its endpoint/credential is saved durably (settings_store) and appears in a provider list. No re-auth needed for new runs.
* **Model at runtime + global:** Global defaults for `defaultModel`, `chairModel`, `monitorModel`, and per-delegate defaults; per-run creation can override any of them. Runtime changes do not affect already-running runs.
* **Config menu revamp:** Settings page split into *Providers* (saved providers, auth status, credential origin) and *Models* (global defaults, per-role, per-delegate defaults). Run creation sheet shows per-delegate/role model pickers with global defaults prefilled.

## Architecture

```
Settings (global)                    RunConfig (per-run)
-----------------                    --------------------
provider.profiles[]  ──┐             provider: { endpoint, model (fallback), ... }
defaultModel ──────────┼──► RunLifecycleService.createRun() ──►  delegateModels: Record<delegateId, model>
chairModel ────────────┤             roleModels: { chair?: model, monitor?: model }
monitorModel ──────────┘

ProviderInvocationService.resolveModel(run, delegateId, reason)
  -> delegateModels[delegateId] ?? roleModels[reason→role] ?? run.config.provider.model ?? defaultModel
```

* `delegateModels` keyed by `delegateId` (stable) but UI shows country. `roleModels` keyed by `chair` | `monitor`.
* `reason→role` mapping: `chair_ruling`, `chair.*` → `chair`; `preparation_*` + `monitor` judge → `monitor` when `monitor.mode=llm`; else delegate.
* Endpoint/creds remain global (`run.config.provider.endpoint/credentialSource`); only `model` (and optionally `reasoningEffort`) varies per delegate/role. Full per-delegate provider (different endpoint) is out of scope for this spec.

## Data Model

### Contracts `RunConfig` (`packages/contracts/src/run.ts`)

```ts
provider: {
  endpoint: string;
  model: string; // fallback / default
  reasoningEffort: string;
  // ...
},
// New optional overrides
delegateModels?: Record<string, string>; // delegateId → model
roleModels?: {
  chair?: string;
  monitor?: string;
}
```

* `delegateModels` and `roleModels` are optional, validated as `Type.Record(Type.String(), Type.String())` with model length 1-256.
* `limits`, `provider.concurrency` etc. unchanged.
* `RunView` includes same fields for inspection.

### Persistence

* `runs.config_json` stores the new fields verbatim (no new tables). Existing runs without them remain valid (fallback to `provider.model`).
* Settings store (`settings_store`) adds three new settings:
  * `model.default` (global default delegate model)
  * `model.chair` (global chair model)
  * `model.monitor` (global monitor model)
  * Optionally `model.delegateDefaults` as JSON map, but per-delegate global defaults can be derived from `model.default` plus UI that remembers last per-delegate choices; keep simple with three settings for now.

### Provider Resolution

New method in `ProviderConfigurationService` or `PiProviderRuntime`:

```ts
resolveModelFor(run: RunView, delegateId?: string, reason?: InvocationReason): string {
  if (delegateId && run.config.delegateModels?.[delegateId]) return run.config.delegateModels[delegateId];
  const role = reasonToRole(reason);
  if (role && run.config.roleModels?.[role]) return run.config.roleModels[role];
  return run.config.provider.model;
}
```

Used in `ProviderInvocationService.invoke()` before `provider.complete()` — pass `model` override in `input` (currently `run.config.provider.model` is used). No change to `PiProviderRuntime` provider selection (endpoint/creds still global).

## Settings & Provider Menu Revamp

### Providers section

* List of saved providers from `PiProviderRuntime` (`provider.profiles`), with `endpoint`, `credentialOrigin`, `apiKeyConfigured`, `model` (default).
* Auth flow saves to `settings_store` via `providerConfig.setSettingValue` (existing) and shows as saved provider. No re-auth for new runs.

### Models section

* Global defaults: `Default delegate model`, `Chair model`, `Monitor model` — each a model picker populated from the selected provider's models (via `providerConfig` or `piRuntime` model discovery).
* Help text: "Used for new runs unless overridden at creation."

## Web UI

### SettingsPage (`apps/web/src/components/SettingsPage.tsx`)

* Two tabs: **Providers** and **Models**.
* Providers tab: existing provider form plus saved provider list.
* Models tab: three model pickers as above.

### CreateRunSheet (`apps/web/src/components/CreateRunSheet.tsx`)

* After roster selection, show per-delegate model rows (country flag + model dropdown, defaulted to global `model.default`).
* Collapsible **Advanced → Role models** with chair/monitor pickers.
* Payload includes `delegateModels` and `roleModels` in `CreateRunInput`.

### RunDetailsSheet / diagnostics

* Show resolved model per delegate/role for the run.

## API

* `POST /api/v1/runs` (`CreateRunInput`) accepts optional `delegateModels` and `roleModels`.
* `GET /api/v1/runs/:id` returns them in `config`.
* `GET /api/v1/settings` / `PUT /api/v1/settings/:id` for new model settings.
* No change to `/api/v1/runs/:id/preparation/*` — preparation still uses per-delegate model via same `provider.complete` path.

## Migration

* Existing runs without `delegateModels`/`roleModels` continue to use `provider.model` (fallback). No DB migration.
* New settings have defaults `undefined` (fallback to `provider.model` until operator sets them).

## Testing

* Unit: `resolveModelFor` prefers delegate → role → fallback.
* Integration: create run with `delegateModels: { del_China: "gpt-4o", del_Nigeria: "claude" }`, `roleModels: { chair: "gpt-4o-mini" }`; verify `ProviderInvocationService` uses correct model for delegate vs chair vs monitor.
* E2E: Settings → set global models → create run → verify per-delegate overrides persist and are used.

## Out of Scope

* Full per-delegate endpoint/credential (different provider per delegate) — follow-up spec if needed.
* Per-InvocationReason granularity beyond chair/monitor — can be added as `roleModels` extension later.
* Mid-run model changes — models are fixed at run creation; steering via nudge remains.

## Verification

* `pnpm typecheck` clean, `pnpm vitest run` passes, `pnpm build` succeeds.
* Manual: create mock run with per-delegate models, start preparation, verify each delegate's `provider_messages` shows correct model in trace.

