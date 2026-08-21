# Provider Model Catalog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace provider default model with a catalog of models logged on authentication; pickers show only authenticated models grouped by provider.

**Architecture:** New `CatalogService` persists `model.catalog` JSON in `settings_store`; `ProviderConfigurationService` upserts on auth/probe; `GET /api/v1/models/catalog` returns filtered authenticated entries; web `useModelCatalog` drives Settings Models tab and CreateRunSheet pickers; `draft.provider.model` removed.

**Tech Stack:** TypeScript, Fastify, TanStack Query, settings_store, PiProviderRuntime.

## Global Constraints

* Catalog stored as `model.catalog` setting JSON `Record<providerId, ProviderModelSummary[]>`
* Picker shows only authenticated providers' models, grouped by provider
* Log immediately on authentication (setSettingValue + probe success)
* Remove provider default model field from web and API fallback

---

## Target File Structure

* `packages/application/src/catalog-service.ts` — new service for catalog upsert/list/filter
* `packages/extensions/src/core.ts` — register `model.catalog` setting
* `packages/application/src/provider-configuration.ts` — wire upsert on auth
* `apps/api/src/routes/admin.ts` — add `GET /models/catalog` route
* `apps/web/src/api/catalog-queries.ts` — new `useModelCatalog` hook
* `apps/web/src/components/SettingsPage.tsx` — use catalog, grouped pickers, empty state
* `apps/web/src/components/CreateRunSheet.tsx` — use catalog, remove free-form, grouped
* `apps/web/src/types.ts` — remove `draft.provider.model` if present

---

### Task 1: Catalog Service and Setting

**Files:**
- Create: `packages/application/src/catalog-service.ts`
- Modify: `packages/extensions/src/core.ts:34-36`

**Interfaces:**
- Produces: `CatalogService.upsert(providerId, models)`, `list()`, `listAuthenticated()`

- [ ] **Step 1: Register setting**

```ts
// packages/extensions/src/core.ts after 180
registry.registerSetting({ id: 'model.catalog', title: 'Model catalog', description: 'JSON catalog of models per provider, populated on authentication.', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 65536, version, apiVersion });
```

- [ ] **Step 2: Implement CatalogService**

```ts
// packages/application/src/catalog-service.ts
export class CatalogService {
  constructor(private readonly store: HarnessDatabase, private readonly providerConfig: ProviderConfigurationService) {}
  upsert(providerId: string, models: ProviderModelSummary[]): void {
    const raw = this.store.setting('model.catalog')?.value ?? '{}';
    const catalog = JSON.parse(raw) as Record<string, ProviderModelSummary[]>;
    catalog[providerId] = models;
    this.store.setSettingValue('model.catalog', JSON.stringify(catalog));
  }
  list(): Record<string, ProviderModelSummary[]> { /* parse */ }
  listAuthenticated(): { providerId: string; providerName: string; models: ProviderModelSummary[] }[] {
    const catalog = this.list();
    return Object.entries(catalog).filter(([pid]) => this.providerConfig.isAuthenticated(pid)).map(...)
  }
}
```

- [ ] **Step 3: Run tsc**

Run: `./node_modules/.bin/tsc --noEmit --incremental false`

- [ ] **Step 4: Commit**

```bash
git add packages/application/src/catalog-service.ts packages/extensions/src/core.ts
git commit -m "feat(catalog): service and setting for model catalog"
```

---

### Task 2: Wire Logging on Authentication

**Files:**
- Modify: `packages/application/src/provider-configuration.ts:32,500`

**Interfaces:**
- Consumes: `CatalogService`

- [ ] **Step 1: After setSettingValue for provider api key, fetch models and upsert**

```ts
// in provider-configuration.ts after successful credential save
try {
  const models = await this.piRuntime.listModels(providerId);
  this.catalogService.upsert(providerId, models);
} catch {}
```

And after `providerProbe` success, upsert probe's models.

- [ ] **Step 2: Add isAuthenticated helper**

```ts
isAuthenticated(providerId: string): boolean {
  const setting = this.store.setting(`provider.${providerId}.api-key`) ?? this.store.setting(`provider.opencode-go-v1.api-key`);
  // check credentialSource != 'none' and apiKeyConfigured
}
```

- [ ] **Step 3: Test**

Run: `pnpm vitest run tests/unit/catalog.test.ts`

- [ ] **Step 4: Commit**

---

### Task 3: API Route for Catalog

**Files:**
- Modify: `apps/api/src/routes/admin.ts`

**Interfaces:**
- Produces: `GET /api/v1/models/catalog`

- [ ] **Step 1: Add route**

```ts
fastify.get('/api/v1/models/catalog', async (req, reply) => {
  const items = catalogService.listAuthenticated();
  return { providers: items };
});
```

- [ ] **Step 2: Test via curl**

- [ ] **Step 3: Commit**

---

### Task 4: Web Catalog Hook and SettingsPage

**Files:**
- Create: `apps/web/src/api/catalog-queries.ts`
- Modify: `apps/web/src/components/SettingsPage.tsx:400-558`

**Interfaces:**
- Produces: `useModelCatalog()`

- [ ] **Step 1: Create hook**

```ts
export function useModelCatalog() {
  return useQuery({ queryKey: ['modelCatalog'], queryFn: () => apiRequest('/api/v1/models/catalog') });
}
```

- [ ] **Step 2: SettingsPage use catalog grouped**

```ts
const catalog = useModelCatalog().data?.providers ?? [];
const modelOptions = catalog.flatMap(p => p.models.map(m => ({ value: m.id, label: `${p.providerName} — ${m.name} (${m.id})`, providerId: p.providerId })));
// group via optgroup
```

Add empty state when catalog empty.

- [ ] **Step 3: tsc**

- [ ] **Step 4: Commit**

---

### Task 5: CreateRunSheet and Remove Provider Default

**Files:**
- Modify: `apps/web/src/components/CreateRunSheet.tsx:86-95,264-296`
- Modify: `apps/web/src/types.ts`

**Interfaces:**
- Consumes: `useModelCatalog`

- [ ] **Step 1: Replace useProviderModels with useModelCatalog, grouped**

- [ ] **Step 2: Remove draft.provider.model references, use model.default as fallback**

- [ ] **Step 3: Commit**

---

### Task 6: Verification

- [ ] **Step 1: tsc**

Run: `./node_modules/.bin/tsc --noEmit --incremental false`

- [ ] **Step 2: vitest**

Run: `pnpm vitest run tests/unit/catalog.test.ts tests/unit/per-delegate-model.test.ts`

- [ ] **Step 3: build**

Run: `pnpm build`

