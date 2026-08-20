# Per-Delegate & Per-Role Model Configuration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `model` (and `reasoningEffort`) configurable per delegate (country) and per role (`chair`, `monitor`), with provider credentials saved on auth and a revamped config menu; provider endpoint/creds stay global, model is set globally (default) and per-run (override).

**Architecture:** Extend `RunConfig` with optional `delegateModels` and `roleModels` maps. `ProviderConfigurationService.resolveModelFor()` prefers `delegateModels[delegateId]` → `roleModels[role]` → `provider.model`. Settings add three global model defaults. Web `SettingsPage` splits into Providers/Models tabs and `CreateRunSheet` shows per-delegate/role pickers. `ProviderInvocationService` uses the resolver for every `provider.complete` call.

**Tech Stack:** TypeScript, Fastify, TanStack Query, `better-sqlite3`, `pi-ai` provider, `typebox` contracts.

## Global Constraints

* Provider endpoint/credentials remain global and saved (settings_store); per-delegate/role varies only `model` and `reasoningEffort`.
* Existing runs without new fields must keep working (fallback to `provider.model`).
* `delegateModels` keys are `delegateId` (stable), `roleModels` keys are `chair` | `monitor`.
* No breaking API change for `POST /api/v1/runs` without new fields.
* UI must prefill per-delegate/role pickers from global defaults.

---

## Target File Structure

* `packages/contracts/src/run.ts` — add `delegateModels`, `roleModels` to `RunConfig` and schemas.
* `packages/persistence/src/run-repository.ts` or `HarnessDatabase` — no schema change (config_json stores new fields).
* `packages/application/src/provider-configuration.ts` — add `resolveModelFor()` and global model settings helpers.
* `packages/application/src/execution/provider-invocation.ts` — call resolver for every `provider.complete` (delegate, chair, monitor).
* `packages/application/src/run-lifecycle.ts` — merge `delegateModels`/`roleModels` from request or global defaults on `createRun`.
* `apps/web/src/components/SettingsPage.tsx` — split into Providers/Models tabs, add three model pickers.
* `apps/web/src/components/CreateRunSheet.tsx` — add per-delegate rows + role collapsible, send new fields.
* `apps/web/src/api/runs-queries.ts` — extend `CreateRunInput` type.
* `tests/unit/per-delegate-model.test.ts` — new unit test for resolver.
* `tests/integration/per-delegate-model.test.ts` — integration test for run creation and invocation.

---

### Task 1: Contracts — Extend RunConfig with per-delegate/role models

**Files:**
- Modify: `packages/contracts/src/run.ts:24,54,103,117,125`
- Modify: `packages/contracts/src/providers.ts` if needed (no)

**Interfaces:**
- Produces: `RunConfig.delegateModels?: Record<string,string>`, `RunConfig.roleModels?: { chair?: string; monitor?: string }`, updated `RunConfigSchema`, `CreateRunInput` schema.

- [ ] **Step 1: Write failing type test**

```ts
// tests/unit/per-delegate-model.test.ts
import { RunConfigSchema } from '../../packages/contracts/src/run';
import { Value } from '@sinclair/typebox/value';
const ok = Value.Check(RunConfigSchema, {
  scenarioId: 's', seed: 's', mode: 'provider', mockProfile: 'happy_path', rosterSize: 3,
  provider: { endpoint: 'https://x', model: 'gpt-4o', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 },
  limits: { preparationContinuations: 64, sourceReads: 12, bankCodePoints: 16000, notebookCodePoints: 8000, conferenceContinuations: 8, speechRate: 130 },
  delegateModels: { del_1: 'claude-3.5' },
  roleModels: { chair: 'gpt-4o-mini', monitor: 'gpt-4o-mini' }
});
console.assert(ok, 'should accept delegateModels/roleModels');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/unit/per-delegate-model.test.ts -v`
Expected: FAIL with `delegateModels` not allowed

- [ ] **Step 3: Add fields to RunConfig interface and TypeBox schemas**

```ts
// packages/contracts/src/run.ts
export interface RunConfig {
  // ... existing
  delegateModels?: Record<string, string>;
  roleModels?: { chair?: string; monitor?: string };
}
// In RunConfigSchema, limits, etc., add:
delegateModels: Type.Optional(Type.Record(Type.String(), Type.String({ minLength:1, maxLength:256 }))),
roleModels: Type.Optional(Type.Object({ chair: Type.Optional(Type.String()), monitor: Type.Optional(Type.String()) }, { additionalProperties: false })),
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/unit/per-delegate-model.test.ts -v`
Expected: PASS

- [ ] **Step 5: Run typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: clean

- [ ] **Step 6: Commit**

```bash
git add packages/contracts/src/run.ts tests/unit/per-delegate-model.test.ts
git commit -m "feat(contracts): add delegateModels and roleModels to RunConfig"
```

---

### Task 2: Provider Resolution — `resolveModelFor` and `ProviderInvocation` wiring

**Files:**
- Modify: `packages/application/src/provider-configuration.ts:1-50`
- Modify: `packages/application/src/execution/provider-invocation.ts:52-110,260-280`

**Interfaces:**
- Consumes: `RunConfig` with new fields
- Produces: `ProviderConfigurationService.resolveModelFor(run: RunView, delegateId?: string, reason?: InvocationReason): string`

- [ ] **Step 1: Write failing unit test for resolver**

```ts
// tests/unit/per-delegate-model.test.ts (extend)
import { ProviderConfigurationService } from '../../packages/application/src/provider-configuration';
test('resolveModelFor prefers delegate over role over fallback', () => {
  const run = { config: { provider: { model: 'fallback' }, delegateModels: { del_1: 'delegate-model' }, roleModels: { chair: 'chair-model' } } } as any;
  const svc = new ProviderConfigurationService({} as any, {} as any, {} as any);
  expect(svc.resolveModelFor(run, 'del_1', 'preparation_research')).toBe('delegate-model');
  expect(svc.resolveModelFor(run, 'del_2', 'chair_ruling' as any)).toBe('chair-model');
  expect(svc.resolveModelFor(run, undefined, undefined)).toBe('fallback');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/unit/per-delegate-model.test.ts -v`
Expected: FAIL `resolveModelFor is not a function`

- [ ] **Step 3: Implement `resolveModelFor` and reason→role mapping**

```ts
// packages/application/src/provider-configuration.ts
function reasonToRole(reason?: string): 'chair' | 'monitor' | null {
  if (!reason) return null;
  if (reason.startsWith('chair_')) return 'chair';
  if (reason === 'preparation_research' || reason === 'preparation_finalize') return null; // delegate via delegateId, monitor via explicit monitor reason
  return null;
}
resolveModelFor(run: RunView, delegateId?: string, reason?: string): string {
  if (delegateId && run.config.delegateModels?.[delegateId]) return run.config.delegateModels[delegateId]!;
  const role = reasonToRole(reason);
  if (role === 'chair' && run.config.roleModels?.chair) return run.config.roleModels.chair!;
  if (role === 'monitor' && run.config.roleModels?.monitor) return run.config.roleModels.monitor!;
  // monitor judge is called from assemblePreparationInvocation with reason, but we also handle explicit monitor role
  if (reason === 'monitor' && run.config.roleModels?.monitor) return run.config.roleModels.monitor!;
  return run.config.provider.model;
}
```

- [ ] **Step 4: Wire into `ProviderInvocationService.invoke` and `assemblePreparationInvocation` judge**

```ts
// packages/application/src/execution/provider-invocation.ts
const model = this.providerConfig.resolveModelFor(run, delegate.id, reason);
const input = { ..., model, reasoningEffort: run.config.provider.reasoningEffort, ... };
// For judge:
const judgeModel = this.providerConfig.resolveModelFor(run, delegate.id, 'monitor');
const judge = await this.provider.complete({ ..., model: judgeModel, ... });
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm vitest run tests/unit/per-delegate-model.test.ts -v` and `pnpm exec tsc --noEmit`

- [ ] **Step 6: Commit**

```bash
git add packages/application/src/provider-configuration.ts packages/application/src/execution/provider-invocation.ts
git commit -m "feat(provider): resolve model per delegate and per role"
```

---

### Task 3: Run Creation — Merge global defaults and new fields

**Files:**
- Modify: `packages/application/src/run-lifecycle.ts:1-100` (createRun)
- Modify: `packages/contracts/src/run.ts` (CreateRunInput)

**Interfaces:**
- Consumes: `resolveModelFor` and new settings
- Produces: `HarnessApplication.createRun` persists `delegateModels`/`roleModels`

- [ ] **Step 1: Write failing integration test**

```ts
// tests/integration/per-delegate-model.test.ts
const run = await app.createRun({ scenarioId: 'smoke-paros', delegateModels: { [delegateId]: 'my-model' }, roleModels: { chair: 'chair-m' } });
expect(run.config.delegateModels[delegateId]).toBe('my-model');
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm vitest run tests/integration/per-delegate-model.test.ts -v`

- [ ] **Step 3: Update `CreateRunInput` and `RunLifecycleService.createRun` to accept and store new fields, merging global defaults**

```ts
// In createRun, before building RunConfig:
const globalChair = this.store.setting('model.chair')?.value;
const globalMonitor = this.store.setting('model.monitor')?.value;
const globalDefault = this.store.setting('model.default')?.value;
runConfig.delegateModels = input.delegateModels ?? (globalDefault ? Object.fromEntries(delegates.map(d => [d.id, globalDefault])) : undefined);
runConfig.roleModels = input.roleModels ?? { ...(globalChair?{chair:globalChair}:{}), ...(globalMonitor?{monitor:globalMonitor}:{}) };
```

- [ ] **Step 4: Run test to pass**

- [ ] **Step 5: Commit**

---

### Task 4: Settings — Global defaults for models

**Files:**
- Modify: `packages/application/src/provider-configuration.ts` or `extensions/src/core.ts` (register settings)
- Modify: `apps/web/src/api/runs-queries.ts` (settings)

**Interfaces:**
- Produces: settings `model.default`, `model.chair`, `model.monitor`

- [ ] **Step 1: Register new settings in `extensions/src/core.ts`**

```ts
registry.registerSetting({ id: 'model.default', title: 'Default delegate model', kind: 'string', section: 'models', ... });
registry.registerSetting({ id: 'model.chair', title: 'Chair model', kind: 'string', section: 'models', ... });
registry.registerSetting({ id: 'model.monitor', title: 'Monitor model', kind: 'string', section: 'models', ... });
```

- [ ] **Step 2: Verify via manual setting put/get in test**

- [ ] **Step 3: Commit**

---

### Task 5: Web UI — Revamp config menu and per-run pickers

**Files:**
- Modify: `apps/web/src/components/SettingsPage.tsx`
- Modify: `apps/web/src/components/CreateRunSheet.tsx`
- Modify: `apps/web/src/api/runs-queries.ts` (types)

**Interfaces:**
- Consumes: new settings and `delegateModels`/`roleModels`

- [ ] **Step 1: SettingsPage — split into Providers/Models tabs**

* Providers tab: list saved providers, auth status (existing provider form).
* Models tab: three model pickers bound to `model.default`/`model.chair`/`model.monitor` via `useSettings` and `providerConfig` model discovery.

- [ ] **Step 2: CreateRunSheet — per-delegate rows + role collapsible**

* After roster, for each delegate: flag + country + `<select>` for model (options from `useProviders` models, default = global `model.default`).
* Advanced collapsible: chair/monitor pickers.
* On submit, include `delegateModels` and `roleModels` in `createRun` payload.

- [ ] **Step 3: Manual verification**

* Start dev: `pnpm dev`, set global models, create run with per-delegate overrides, verify `GET /api/v1/runs/:id` shows them.

- [ ] **Step 4: Commit**

---

### Task 6: Verification — Typecheck, tests, build

- [ ] **Step 1: Run typecheck**

Run: `pnpm exec tsc --noEmit`

- [ ] **Step 2: Run unit + integration tests**

Run: `pnpm vitest run tests/unit/per-delegate-model.test.ts tests/integration/per-delegate-model.test.ts`

- [ ] **Step 3: Build**

Run: `pnpm build`

- [ ] **Step 4: Commit (if needed)**

