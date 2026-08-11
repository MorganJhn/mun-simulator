# Harness Extensibility Implementation Plan

> **For agentic workers:** Execute this plan task-by-task. Do not use subagents unless the operator explicitly requests delegation.

**Goal:** Add a versioned extension registry, composable conference rules and delegation types, custom tool/provider wiring, and a scenario-builder UI that exposes reasonable declarative configuration while keeping executable extensions in trusted server-side code.

**Architecture:** A central registry owns sanitized manifests plus trusted handlers/factories. Scenario schema additions reference registry IDs and compile into a snapshotted runtime policy. Core registrations bridge all existing hard-coded tools and the OpenCode Go provider so legacy scenarios and runs continue to work.

**Tech Stack:** TypeScript, TypeBox/JSON Schema, Fastify, React 19, SQLite scenario snapshots, YAML scenario source.

## Global constraints

- Preserve all existing schema-version-1 scenarios through normalization.
- Never load executable code from scenario files or browser requests.
- Delegate agents cannot mutate extension, scenario, tool, or provider configuration.
- Tool access varies by delegation type, not individual delegation.
- Do not persist or expose provider/tool-provider secrets.
- Do not run the full test suite; use typecheck, build, focused contract probes, and browser smoke.
- Preserve unrelated uncommitted work and do not stage or commit it.

---

### Task 1: Extension contracts and core registry

**Files:**
- Create: `packages/contracts/src/extensions.ts`
- Create: `packages/extensions/src/registry.ts`
- Create: `packages/extensions/src/core.ts`
- Create: `packages/extensions/src/index.ts`
- Modify: `packages/contracts/src/index.ts`

**Produces:** `HarnessExtensionRegistry`, sanitized `ExtensionCatalog`, procedure/tool/provider manifests, duplicate/version validation, and core registrations.

- [ ] Define serializable field, condition, cost, delegation-right, procedure-component, tool, tool-provider, and model-provider manifest contracts.
- [ ] Implement registration methods with stable-ID, API-version, duplicate-ID, schema, and handler/factory validation.
- [ ] Register the existing motion archetypes, built-in tools, conventional delegation types, and `opencode-go-v1` provider.
- [ ] Add explicit extension-module loading from server configuration only.
- [ ] Verify with `npm run typecheck`.

### Task 2: Additive scenario schema and runtime policy compiler

**Files:**
- Create: `packages/scenario/src/extensibility.ts`
- Modify: `packages/scenario/src/index.ts`
- Modify: `packages/scenario/src/editor.ts`
- Modify: `packages/application/src/diagnostics-query.ts`
- Modify: `apps/web/src/types.ts`

**Consumes:** Core registry contracts from Task 1.

**Produces:** `DelegationTypeDefinition`, rich delegate profiles, procedure component instances, type-level tool policies, legacy normalization, YAML round-trip, and `ScenarioRuntimePolicy`.

- [ ] Define conventional defaults for member state, observer, and rapporteur.
- [ ] Normalize legacy rosters into member-state profiles and legacy motions into core component instances.
- [ ] Validate component references, field configurations, delegation-type references, rights, and tool policies against the catalog.
- [ ] Serialize additive fields without removing current scenario fields.
- [ ] Include additive normalized data in scenario summaries and hashes.
- [ ] Run legacy/additive scenario load-save-load probes.

### Task 3: Runtime delegation rights and tool-policy resolution

**Files:**
- Create: `packages/domain/src/scenario-policy.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `packages/persistence/src/run-repository.ts`
- Modify: `packages/domain/src/tools.ts`
- Modify: `packages/application/src/execution/tool-loop.ts`
- Modify: `packages/application/src/execution/provider-invocation.ts`
- Modify: `packages/application/src/execution/prompt-context.ts`

**Produces:** Delegation metadata on `DelegateView`, resolved delegation-type rights, deterministic tool access, dynamic JSON schemas, and prompt-visible role/stance/behavior guidance.

- [ ] Snapshot delegation type/profile metadata with run delegates or resolve it from the immutable scenario snapshot.
- [ ] Resolve access as installed defaults, scenario policy, delegation-type policy, opportunity gates, and remaining budgets.
- [ ] Replace direct `ToolSchemas[name]` indexing at runtime with registry-backed lookup while retaining built-in type guards.
- [ ] Enforce speak, motion, point, voting, sponsor/signatory, and presentation rights at authoritative runtime boundaries.
- [ ] Add stance, behavior, fictional identity, and rights to delegate prompt context.
- [ ] Verify typecheck and a focused mock-run lifecycle probe.

### Task 4: Custom tool and external tool-provider execution

**Files:**
- Create: `packages/extensions/src/tool-runtime.ts`
- Modify: `packages/application/src/execution/tool-loop.ts`
- Modify: `packages/application/src/execution/provider-invocation.ts`
- Modify: `packages/application/src/activity-executor.ts`
- Modify: `packages/application/src/index.ts`

**Produces:** Async custom tool handlers, bounded execution context, provider dependency resolution, normalized result/error behavior, tracing, and cost accounting hooks.

- [ ] Construct a runtime from registered tool handlers and tool-provider factories.
- [ ] Pass only run/delegate IDs, phase, invocation reason, abort signal, scoped read APIs, and non-secret configuration to handlers.
- [ ] Execute custom read/mutation tools asynchronously through the existing continuation loop.
- [ ] Record tool calls/results through existing trace and redaction paths.
- [ ] Enforce per-call cost units and scenario/delegation-type limits.
- [ ] Verify with an in-process example tool invocation probe.

### Task 5: Pluggable model providers and delegation-type routing

**Files:**
- Create: `packages/providers/src/registry.ts`
- Create: `packages/providers/src/router.ts`
- Modify: `packages/providers/src/index.ts`
- Modify: `packages/application/src/provider-configuration.ts`
- Modify: `packages/application/src/run-lifecycle.ts`
- Modify: `packages/application/src/index.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `packages/contracts/src/api.ts`
- Modify: `apps/api/src/routes/admin.ts`

**Produces:** Provider IDs in run configuration, installed-provider catalogs, provider-specific probing/factories, and delegation-type adapter routing.

- [ ] Register deterministic mock and OpenCode Go through provider registrations.
- [ ] Resolve provider factories by ID instead of constructing OpenCode Go directly.
- [ ] Add non-secret provider-profile bindings and delegation-type routing.
- [ ] Probe the selected provider and validate required capabilities before run creation.
- [ ] Preserve current provider fields and defaults for compatibility.
- [ ] Verify API catalog/settings/probe contracts and typecheck.

### Task 6: Extension catalog API

**Files:**
- Modify: `packages/contracts/src/api.ts`
- Modify: `packages/application/src/index.ts`
- Modify: `apps/api/src/routes/admin.ts`
- Modify: `apps/api/src/route-security.ts`
- Modify: `apps/web/src/api/query-keys.ts`
- Create: `apps/web/src/api/extension-queries.ts`

**Produces:** `GET /api/v1/extensions/catalog` and additive runtime provider catalog data.

- [ ] Define the sanitized response schema.
- [ ] Expose catalog reads as operator configuration data.
- [ ] Add query caching and actionable machine-readable load errors.
- [ ] Smoke the endpoint against the running API.

### Task 7: Scenario-builder delegation and procedure component UI

**Files:**
- Create: `apps/web/src/components/scenario/DelegationTypeEditor.tsx`
- Create: `apps/web/src/components/scenario/ProcedureComponentEditor.tsx`
- Create: `apps/web/src/components/scenario/ConditionBuilder.tsx`
- Create: `apps/web/src/components/scenario/ManifestFieldEditor.tsx`
- Modify: `apps/web/src/components/ScenarioEditor.tsx`
- Modify: `apps/web/src/styles/scenario-editor.css`
- Modify: `apps/web/src/types.ts`

**Produces:** UI-managed delegation types, rich roster profiles, motion/component creation, metadata-driven fields, condition composition, tool policy, provider-profile selection, source preview, and missing-extension states.

- [ ] Add a delegation-type library with conventional defaults and rights summaries.
- [ ] Replace country-only roster editing with display name, fictional flag, delegation type, stance, behavior, and communication fields.
- [ ] Add a component library and create/duplicate/remove motion flows.
- [ ] Render common fields first and advanced rule fields on demand.
- [ ] Add nested condition editing and human-readable policy summaries.
- [ ] Add empty, invalid-reference, and missing-extension states without decorative card overuse or accent edges.
- [ ] Browser-smoke create, edit, save, reopen, and legacy scenario paths.

### Task 8: OSS extension guides and example

**Files:**
- Create: `docs/customization/README.md`
- Create: `docs/customization/scenarios.md`
- Create: `docs/customization/tools.md`
- Create: `docs/customization/providers.md`
- Create: `examples/extensions/basic/register.ts`
- Create: `examples/extensions/basic/README.md`
- Modify: `README.md`

**Produces:** Direct guides for human maintainers and coding agents plus a minimal registered tool/tool-provider/procedure preset example.

- [ ] Document the trust boundary and authoring-layer decision table.
- [ ] Document stable IDs, versioning, manifests, schemas, handler contexts, secrets, and startup loading.
- [ ] Document scenario component and delegation-type authoring.
- [ ] Add an example extension with a read-only tool and a preset assembled from core primitives.
- [ ] Verify every referenced symbol/path against the implementation.

### Task 9: Final verification

**Files:** No intended source changes.

- [ ] Run `npm run typecheck` and confirm exit code 0.
- [ ] Run `npm run build` and confirm exit code 0.
- [ ] Run focused legacy/additive scenario and extension catalog probes.
- [ ] Run `git diff --check` on changed files.
- [ ] Browser-smoke the updated scenario editor and confirm zero console errors.
- [ ] Review the design requirements against the diff and report any deferred execution primitive explicitly.
