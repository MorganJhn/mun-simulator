# Scenario Builder Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make saved scenarios carry conventional MUN run defaults and add a reviewed Configure → Confirm → Start preparation flow.

**Architecture:** Add a backward-compatible `run_defaults` block to scenario YAML and resolve it field-by-field beneath explicit run overrides. Expose the resulting data through existing scenario APIs, edit it in Scenario Studio, and keep run creation entirely client-local until the final confirmation submits the existing create-run request.

**Tech Stack:** TypeScript, React, Fastify, TypeBox, YAML scenario files, SQLite document-template snapshots, TanStack Query.

## Global Constraints

- Reuse the existing Scenario Library and document-template library; do not add another preset manager.
- Keep scenario schema version 1 backward compatible by making `run_defaults` optional on disk.
- Provider/model/credentials and mock/provider mode remain outside scenario content.
- Explicit run overrides win over scenario defaults; scenario defaults win over application fallbacks.
- Swapping document templates after run creation remains impossible.
- The confirmation step performs no backend mutation.
- Use common educational MUN procedure, not actual UN procedure, for defaults.
- Do not add or run the automated test suite; verify with type-checking, API probes, and browser smoke checks.
- Preserve all unrelated and already-uncommitted user changes; do not make intermediate Git commits.

---

### Task 1: Canonical scenario run-default contract

**Files:**
- Create: `packages/scenario/src/run-defaults.ts`
- Modify: `packages/scenario/src/index.ts`
- Modify: `packages/scenario/src/editor.ts`

**Interfaces:**
- Produces: `ScenarioRunDefaults`, `DEFAULT_SCENARIO_RUN_DEFAULTS`, `normalizeScenarioRunDefaults(value)`.
- Extends: `Scenario.runDefaults` and `ScenarioEditorDraft.runDefaults`.
- Persists: YAML `run_defaults.document_templates`, `.messaging`, `.diplomacy`, and `.limits`.

- [ ] **Step 1: Define the canonical type and defaults**

```ts
export type ScenarioRunDefaults = {
  documentTemplateIds: Record<'position_paper' | 'working_paper' | 'draft_resolution', string>;
  messaging: MessagingSchedule;
  diplomacy: DiplomacySchedule;
  limits: RunConfig['limits'];
};

export const DEFAULT_SCENARIO_RUN_DEFAULTS: ScenarioRunDefaults = {
  documentTemplateIds: {
    position_paper: 'tpl_position_paper_default',
    working_paper: 'tpl_working_paper_default',
    draft_resolution: 'tpl_draft_resolution_default',
  },
  messaging: { enabled: true, mode: 'round_robin', intervalTurns: 6 },
  diplomacy: { enabled: true, intervalTurns: 8, delegatesPerRound: 3 },
  limits: {
    preparationContinuations: 16,
    sourceReads: 12,
    bankCodePoints: 16000,
    notebookCodePoints: 8000,
    conferenceContinuations: 8,
    speechRate: 130,
  },
};
```

- [ ] **Step 2: Parse optional YAML defaults field-by-field**

Use `normalizeScenarioRunDefaults` to fill omitted keys, reject invalid enum/range values, and clone nested objects so callers cannot mutate the shared constant.

- [ ] **Step 3: Add defaults to the loaded scenario and snapshot hash**

Include `runDefaults` in the `value` used to compute `Scenario.hash`. Keep missing `run_defaults` valid by normalizing from the canonical baseline.

- [ ] **Step 4: Round-trip editor drafts**

`scenarioToEditorDraft` copies `scenario.runDefaults`; `validateScenarioEditorDraft` normalizes it; `writeDraftDirectory` emits snake-case YAML. Update the new-scenario baseline to enable moderated caucus, unmoderated caucus, draft presentation, points of information, and two sessions while leaving COTW disabled.

- [ ] **Step 5: Inspect a saved round trip**

Use a temporary scenario root and direct module invocation to save/load a draft. Verify `run_defaults` survives and an existing repository scenario without it receives the baseline.

### Task 2: Application resolution and scenario summaries

**Files:**
- Modify: `packages/application/src/run-lifecycle.ts`
- Modify: `packages/application/src/diagnostics-query.ts`
- Modify: `packages/application/src/index.ts`
- Modify: `apps/api/src/routes/runs.ts`

**Interfaces:**
- Consumes: `Scenario.runDefaults` from Task 1.
- Produces: rich scenario summaries containing `knowledgeCutoff`, `delegations`, `procedure`, and `runDefaults`.
- Resolves: `CreateRunInput` into one complete `RunConfig` plus three document-template IDs.

- [ ] **Step 1: Deep-merge run input over scenario defaults**

```ts
const limits = { ...scenario.runDefaults.limits, ...(input.limits ?? {}) };
const messaging = { ...scenario.runDefaults.messaging, ...(input.messaging ?? {}) };
const diplomacy = { ...scenario.runDefaults.diplomacy, ...(input.diplomacy ?? {}) };
const documentTemplateIds = {
  ...scenario.runDefaults.documentTemplateIds,
  ...(input.documentTemplateIds ?? {}),
};
```

Pass the complete document-template map to `store.createRun` so direct API callers receive scenario defaults without relying on the browser.

- [ ] **Step 2: Carry messaging and diplomacy through the route input type**

Add both properties to the body cast in `POST /api/v1/runs`; retain `CreateRunSchema` as the wire validator.

- [ ] **Step 3: Enrich scenario summaries**

Return the fields required by confirmation without reading the full resource corpus in the browser: cutoff, country names, allowed motions, points policy, session limit, and run defaults.

- [ ] **Step 4: Probe the API**

Call `GET /api/v1/scenarios` and create a run without limits/schedules/templates. Verify the run configuration and template snapshots match the scenario defaults.

### Task 3: Web state and Scenario Studio

**Files:**
- Modify: `apps/web/src/types.ts`
- Modify: `apps/web/src/lib.ts`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/components/ScenarioEditor.tsx`
- Modify: `apps/web/src/styles/scenario-editor.css`

**Interfaces:**
- Consumes: rich `ScenarioSummary` and `DocumentTemplateView[]`.
- Produces: editable `ScenarioEditorDraft.runDefaults`.
- Adds callbacks: `onDiplomacy` and `onLimit` to run creation in Task 4.

- [ ] **Step 1: Update web types and fallback state**

Add the four missing tool names (`read_diplomatic_channels`, `send_channel_message`, `read_crisis_updates`, `submit_crisis_response`), `runDefaults`, rich scenario summary fields, and `diplomacy` to `DraftSettings`.

- [ ] **Step 2: Normalize new/imported drafts**

Make `newScenarioDraft` use the MUN baseline and make `normalizeScenarioDraft` deep-fill `runDefaults`. Preserve existing custom tool selections when editing.

- [ ] **Step 3: Add the Run defaults editor section**

Add one navigation item with template selectors, note-passing controls, diplomacy controls, and six numeric budget inputs. Pass `documentTemplates` from `App` into `ScenarioEditor`.

- [ ] **Step 4: Complete Tool Policy**

Add Diplomacy and Crisis groups. New scenarios enable diplomacy tools and disable crisis/COTW-specific tools. Required-tool calculation continues to enforce tools for enabled motions.

- [ ] **Step 5: Apply scenario defaults on scenario selection**

Create one `applyScenarioDefaults(scenario)` state helper in `App`. It updates limits, messaging, diplomacy, and template IDs while preserving provider settings. Call it from both the run-sheet selector and Scenario Library play action.

- [ ] **Step 6: Verify editor rendering**

Open a new scenario and an old saved scenario. Confirm defaults render, template options are populated, missing tools appear, and editor changes survive save/reopen.

### Task 4: Two-step run configuration and confirmation

**Files:**
- Create: `apps/web/src/components/RunStartReview.tsx`
- Modify: `apps/web/src/components/CreateRunSheet.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/styles/runs.css`

**Interfaces:**
- Consumes: selected `ScenarioSummary`, effective `DraftSettings`, templates, seed, mode, and mock profile.
- Produces: no backend effects; only final `onCreate()` submits.

- [ ] **Step 1: Make Configure editable for every scenario-owned field**

Add backroom-diplomacy controls and editable numeric budget inputs. Replace the Settings redirect for scenario-owned budgets with local inputs; keep provider settings linked to Settings.

- [ ] **Step 2: Add local configure/review navigation**

Track `step: 'configure' | 'review'` inside `CreateRunSheet`. Reset to configure when closed or the scenario changes. Configure footer uses **Review run**; Review footer uses **Back** and **Start preparation**.

- [ ] **Step 3: Render the review screen**

`RunStartReview` displays scenario identity, roster, procedure, templates with versions, schedules, budgets, execution mode/model or mock profile, and effective seed.

- [ ] **Step 4: Handle unavailable saved templates**

When applying scenario defaults, replace only unavailable saved defaults with the built-in template for that document type and retain warning labels for the review screen. Never replace an explicit invalid API request in the backend.

- [ ] **Step 5: Submit diplomacy with the final request**

Add `diplomacy: draft.diplomacy` to the request body. Confirm no request occurs on Review or Back.

- [ ] **Step 6: Browser-smoke the full flow**

Start from a Scenario Library row, verify defaults load, change one template and cadence, review the effective values, go Back without losing edits, then start preparation and verify navigation.

### Task 5: Final verification and diff audit

**Files:**
- Inspect all files modified by Tasks 1–4.

**Interfaces:**
- Confirms the design and implementation agree.

- [ ] **Step 1: Type-check**

Run `pnpm typecheck` with the workspace Node 22 runtime and require exit code 0.

- [ ] **Step 2: Run focused API probes**

Verify an existing scenario inherits defaults, a saved scenario round-trips custom defaults, explicit create-run overrides win, and templates are snapshotted.

- [ ] **Step 3: Run focused browser smoke checks**

Verify the Scenario Studio and Configure → Review → Start preparation interaction at desktop width with no console errors.

- [ ] **Step 4: Audit the patch**

Run `git diff --check`, inspect `git status --short`, and ensure every changed line belongs to scenario defaults, confirmation, or the existing uncommitted document-template integration.

