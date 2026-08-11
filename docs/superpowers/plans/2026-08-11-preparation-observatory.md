# Preparation Observatory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an automatically started, bounded-parallel MUN preparation phase with genuine `opencode-go` streaming, deterministic task coverage, generated-token budgets, isolated failure recovery, a four-window operator observatory, and an explicit preparation review hold.

**Architecture:** A preparation application service owns task scheduling, completion validation, budget/circuit state, and parallel outcome containment. Provider adapters expose normalized deltas; coalesced segments flow through durable runtime events and bounded preparation queries. The React preparation surface renders only four detailed delegate feeds and uses a non-reflowing overlay inspector for documents and traces.

**Tech Stack:** TypeScript 5.8, Node.js 22, Fastify 5, SQLite/better-sqlite3, React 19, TanStack Query, native SSE, TypeBox, Vitest, Playwright.

## Global Constraints

- Current provider scope is `opencode-go`; future adapters consume the normalized stream contract.
- Preparation display capacity is four fixed slots on wide screens, two on narrower desktop widths, and one on small screens; execution concurrency is independent.
- Do not discard successful delegate work because a sibling fails.
- Count provider-reported generated tokens for enforcement; track input and cached tokens separately.
- Never synthesize successful `end_preparation` after a tool/provider failure.
- Templates remain snapshotted and immutable during a run; document viewing is read-only.
- Delegate and global pause are safe-boundary operations; immediate cancellation remains separate.
- Do not run the full test suite. Run focused tests, typecheck, lifecycle probes, and browser smoke only.
- The worktree contains overlapping prior changes. Do not stage or commit implementation files unless their diff is proven isolated.

---

### Task 1: Preparation contracts, defaults, and schema

**Files:**
- Create: `packages/contracts/src/preparation.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `packages/scenario/src/run-defaults.ts`
- Modify: `packages/scenario/src/editor.ts`
- Modify: `packages/application/src/run-lifecycle.ts`
- Modify: `apps/web/src/types.ts`
- Create: `migrations/050_add_preparation_observatory.sql`
- Modify: `packages/persistence/src/database.ts`

**Interfaces:**
- Produces `PreparationTask`, `PreparationDelegateStatus`, `PreparationFailureKind`, `PreparationPolicy`, `PreparationDelegateSummary`, `PreparationStreamSegmentView`, and `PreparationOverview`.
- Adds `preparation_review` to `ProceduralPhase`.
- Adds `preparationGeneratedTokens` to `RunConfig.limits`.
- Adds `maxAttempts` and `streamingIdleTimeoutSeconds` to `RunConfig.provider`.

- [ ] **Step 1: Define the wire/domain-facing preparation types**

```ts
export type PreparationTask = 'research_foundation' | 'position_paper' | 'conference_notes' | 'final_readiness';
export type PreparationDelegateStatus =
  | 'not_started' | 'working' | 'paused' | 'coverage_met'
  | 'validation_flagged' | 'ready' | 'incomplete_budget_exhausted'
  | 'blocked_provider' | 'accepted_incomplete';
export type PreparationFailureKind =
  | 'tool_protocol' | 'validation' | 'provider_timeout' | 'provider_transport'
  | 'provider_rate_limited' | 'provider_unavailable' | 'provider_configuration';
export type PreparationPolicy = {
  generatedTokenBudget: number;
  continuationSafetyCap: number;
  maxProviderAttempts: number;
  streamingIdleTimeoutSeconds: number;
};
```

- [ ] **Step 2: Extend run schemas and scenario defaults**

Use defaults of `48_000` generated tokens, `16` continuation safety cap, `3` total provider attempts, and `60` seconds streaming idle timeout. Preserve runtime normalization for older scenario snapshots by supplying these defaults when keys are missing.

- [ ] **Step 3: Add migration 050**

Create normalized tables:

```sql
CREATE TABLE preparation_delegate_states (... UNIQUE(run_id, delegate_id));
CREATE TABLE preparation_task_states (... UNIQUE(run_id, delegate_id, task));
CREATE TABLE preparation_rounds (...);
CREATE TABLE preparation_round_outcomes (... UNIQUE(round_id, delegate_id));
CREATE TABLE preparation_budget_entries (...);
CREATE TABLE preparation_interventions (...);
CREATE TABLE preparation_completion_requests (...);
CREATE TABLE preparation_validation_findings (...);
CREATE TABLE preparation_provider_incidents (...);
CREATE TABLE preparation_stream_segments (... UNIQUE(invocation_id, channel, ordinal));
```

Every run-owned table includes `run_id`, stable ids, timestamps, foreign keys, and indexes for `(run_id, delegate_id)` or `(run_id, created_at)` access. Stream segments store channel, ordinal, content, start/end offsets, and relative timing; canonical provider messages remain unchanged.

- [ ] **Step 4: Register migration and update web mirrors**

Run `npm run typecheck` and resolve only contract propagation failures introduced by this task.

---

### Task 2: Preparation repository and bounded query model

**Files:**
- Create: `packages/persistence/src/preparation-repository.ts`
- Modify: `packages/persistence/src/index.ts`
- Modify: `packages/persistence/src/export-registry.ts`
- Test: `tests/unit/preparation-repository.test.ts`

**Interfaces:**
- Consumes Task 1 contracts and migration tables.
- Produces `PreparationRepository` with transaction-friendly state, budget, intervention, incident, validation, and segment methods.

- [ ] **Step 1: Add repository behavior tests**

Cover initialization for every run delegate, append-only budget extensions, one-shot nudge consumption, deterministic task state updates, incident-window queries, idempotent segment insertion, and bounded delegate-feed paging.

- [ ] **Step 2: Implement repository methods**

```ts
class PreparationRepository {
  ensureRun(runId: string, delegates: DelegateView[], generatedTokenBudget: number): void;
  overview(runId: string): PreparationOverview;
  visibleFeed(runId: string, delegateIds: string[], afterSeq: number, limit: number): PreparationFeedPage;
  beginRound(runId: string, delegateIds: string[]): PreparationRoundView;
  settleOutcome(input: PreparationRoundOutcomeInput): void;
  appendBudget(input: PreparationBudgetEntryInput): void;
  queueNudge(input: PreparationNudgeInput): void;
  consumeNextNudge(runId: string, delegateId: string): PreparationInterventionView | undefined;
  recordFinding(input: PreparationValidationFindingInput): void;
  appendSegment(input: PreparationStreamSegmentInput): void;
  recentInfrastructureFailures(runId: string, since: string): PreparationProviderIncidentView[];
}
```

- [ ] **Step 3: Register export rows**

Add every migration-050 table to the operator export registry. Keep preparation segments, validation details, provider incidents, reasoning, nudges, and private artifacts out of public export allowlists.

- [ ] **Step 4: Run focused repository test**

Run: `npx vitest run tests/unit/preparation-repository.test.ts`

---

### Task 3: Deterministic task scheduler and completion validator

**Files:**
- Create: `packages/application/src/preparation-task-scheduler.ts`
- Create: `packages/application/src/preparation-validator.ts`
- Modify: `packages/application/src/execution/prompt-context.ts`
- Modify: `packages/prompts/src/index.ts`
- Modify: `packages/domain/src/invocation-registry.ts`
- Modify: `packages/contracts/src/tools.ts`
- Test: `tests/unit/preparation-task-scheduler.test.ts`
- Test: `tests/unit/preparation-validator.test.ts`

**Interfaces:**
- Consumes `PreparationRepository`, scenario snapshot, document service, memory revisions, source accesses, and budget state.
- Produces `selectPreparationTask(input): PreparationTaskDecision` and `validatePreparationCompletion(input): PreparationValidationResult`.

- [ ] **Step 1: Test scheduler priority**

Assert explicit nudge > hard deficiency > untouched task > consecutive-focus redirect > final readiness. Assert stable roster/task tie-breaking and no selection for paused/ready/exhausted delegates.

- [ ] **Step 2: Implement scheduler**

```ts
export type PreparationTaskDecision = {
  task: PreparationTask;
  reason: 'operator_nudge' | 'validation_deficiency' | 'untouched' | 'neglected' | 'final_review';
  interventionId?: string;
};
```

The prompt card contains current task, reason, per-task status, remaining generated tokens, required artifacts, and optional operator text. Keep it at the prompt tail.

- [ ] **Step 3: Test structural/process validation**

Cover missing paper, wrong metadata, empty required template blocks, unresolved placeholders, duplicated sections, no research activity, blank notes, and a structurally ready result. Semantic findings remain separately operator-reviewable.

- [ ] **Step 4: Implement completion-request semantics**

Change `end_preparation` execution so it invokes validation. A failed request returns a retryable structured tool result when safe budget remains, or records `incomplete_budget_exhausted` when another complete response cannot fit. Never convert a validation/tool failure into a synthetic successful completion.

- [ ] **Step 5: Run focused scheduler and validator tests**

Run: `npx vitest run tests/unit/preparation-task-scheduler.test.ts tests/unit/preparation-validator.test.ts`

---

### Task 4: Normalized provider streaming and `opencode-go` parser

**Files:**
- Modify: `packages/providers/src/types.ts`
- Create: `packages/providers/src/openai-compatible-stream.ts`
- Modify: `packages/providers/src/opencode-go.ts`
- Modify: `packages/providers/src/deterministic-mock.ts`
- Modify: `packages/application/src/execution/provider-invocation.ts`
- Test: `tests/unit/openai-compatible-stream.test.ts`

**Interfaces:**
- Produces `ProviderStreamDelta` and optional `ProviderAdapter.stream(input, sink)`.
- `sink(delta)` receives normalized output, reasoning, tool-name, tool-arguments, usage, finish, and request-identity deltas.
- Completed `ProviderCallResult` remains the canonical result.

- [ ] **Step 1: Define normalized stream deltas**

```ts
export type ProviderStreamDelta =
  | { kind: 'output'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool_name'; index: number; callId?: string; text: string }
  | { kind: 'tool_arguments'; index: number; callId?: string; text: string }
  | { kind: 'usage'; inputTokens: number; outputTokens: number; cachedTokens?: number }
  | { kind: 'finish'; finishReason?: string; providerRequestId?: string };
```

- [ ] **Step 2: Test SSE parsing**

Use fixed data frames containing split UTF-8 boundaries, output deltas, reasoning deltas, fragmented tool arguments, usage, `[DONE]`, invalid JSON, and an idle-timeout abort. Assert exact reconstruction.

- [ ] **Step 3: Implement streaming adapter**

Send `stream: true` and request usage inclusion. Parse the body incrementally, normalize deltas, assemble one final `ProviderCallResult`, and apply one retry policy: three total attempts for timeout/transport/429/5xx; no retry for 4xx configuration rejection. Honor `Retry-After` up to 60 seconds and preserve the absolute opportunity deadline.

- [ ] **Step 4: Coalesce and persist deltas**

In `ProviderInvocationService`, coalesce by invocation/channel every 200 ms or 2 KiB, append durable preparation stream segments, emit live update signals, then persist the canonical provider message once complete. Flush pending segments before terminal invocation events.

- [ ] **Step 5: Run parser test**

Run: `npx vitest run tests/unit/openai-compatible-stream.test.ts`

---

### Task 5: Parallel preparation rounds, generated-token enforcement, and failure containment

**Files:**
- Create: `packages/application/src/preparation-service.ts`
- Create: `packages/application/src/preparation-circuit-breaker.ts`
- Modify: `packages/application/src/resolution-planner.ts`
- Modify: `packages/application/src/resolution-reducer.ts`
- Modify: `packages/application/src/simulation-engine.ts`
- Modify: `packages/application/src/execution/tool-loop.ts`
- Modify: `packages/application/src/step-committer.ts`
- Modify: `packages/application/src/index.ts`
- Test: `tests/integration/preparation-rounds.test.ts`

**Interfaces:**
- Consumes scheduler, validator, repository, provider invocation, and `run.config.provider.concurrency`.
- Produces `PreparationService.planRound`, `executeRound`, `reviewState`, and command methods used by Task 6.

- [ ] **Step 1: Test independent parallel outcomes**

Use three delegates: one succeeds, one returns malformed tool arguments, one times out. Assert successful artifacts commit, the malformed delegate receives targeted retry state, the timeout is recorded, roster ordering remains stable, and the run does not fail.

- [ ] **Step 2: Plan multiple preparation activities**

Replace the first-unprepared-only planner branch with a round plan containing every eligible delegate up to a bounded round size. Execute through the existing all-settled pool, but convert preparation provider/tool failures into typed fulfilled preparation outcomes so sibling cancellation is reserved for explicit stop or unsafe internal failure.

- [ ] **Step 3: Enforce generated-token budgets**

Before each invocation, query committed generated usage, calculate remaining allowance, and pass `maxOutputTokens`. Persist output usage on every completed or malformed provider response. When remaining budget cannot fit the configured safe minimum response, stop dispatching and record `incomplete_budget_exhausted`.

- [ ] **Step 4: Implement provider circuit policy**

```ts
export function shouldOpenPreparationCircuit(input: {
  recent: PreparationProviderIncidentView[];
  activeRoundSize: number;
}): { open: boolean; reason?: string };
```

Open for a non-retryable configuration/capability failure, three infrastructure failures affecting at least two delegates in 60 seconds, or at least half the active round sharing one infrastructure reason. Set a recoverable preparation pause only after the round settles and successful work commits.

- [ ] **Step 5: Add `preparation_review` transition**

When no delegate remains eligible, enter `preparation_review`. Only an explicit operator command can accept incomplete delegates, extend their budgets and return to `preparation`, or open Committee Session 1 after all blocking states are resolved.

- [ ] **Step 6: Run focused integration test**

Run: `npx vitest run -c vitest.integration.config.ts tests/integration/preparation-rounds.test.ts`

---

### Task 6: Preparation query and command API

**Files:**
- Create: `packages/application/src/preparation-command-service.ts`
- Modify: `apps/api/src/routes/runs.ts`
- Modify: `apps/api/src/route-security.ts`
- Modify: `packages/contracts/src/preparation.ts`
- Test: `tests/integration/preparation-api.test.ts`

**Interfaces:**
- Produces:
  - `GET /api/v1/runs/:runId/preparation`
  - `GET /api/v1/runs/:runId/preparation/feed?delegateId=&after=&limit=`
  - `POST /api/v1/runs/:runId/preparation/commands`
- Commands: `start`, `pause_all`, `continue_all`, `pause_delegate`, `continue_delegate`, `nudge_all`, `nudge_delegate`, `extend_budget`, `accept_incomplete`, `retry_provider`, and `open_conference`.

- [ ] **Step 1: Define strict command schemas**

Every command carries `commandId`, `expectedPhase`, `expectedStepSeq`, and the required delegate/task/budget payload. Reject stale expectations and duplicate command ids with different bodies.

- [ ] **Step 2: Implement command service**

Bulk commands create one intervention command plus deterministic per-delegate effects. Pause commands stop new dispatch at safe boundaries. Provider retry probes the snapshotted endpoint/model/credential/capabilities before closing the circuit.

- [ ] **Step 3: Add bounded query routes and security classification**

Preparation records are operator-only. Overview returns lightweight summaries for the roster; feed returns details only for requested visible delegates and clamps `limit` to 200.

- [ ] **Step 4: Run focused API test**

Run: `npx vitest run -c vitest.integration.config.ts tests/integration/preparation-api.test.ts`

---

### Task 7: Web query model, live invalidation, and automatic start

**Files:**
- Create: `apps/web/src/api/preparation-queries.ts`
- Modify: `apps/web/src/api/query-keys.ts`
- Modify: `apps/web/src/api/live-signals.ts`
- Modify: `apps/web/src/api/live-cache.ts`
- Modify: `apps/web/src/api/use-live-run.ts`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/components/CommitteeWorkspacePage.tsx`

**Interfaces:**
- Produces `usePreparationOverview`, `usePreparationFeeds`, and `usePreparationCommand`.
- Exposes live connection readiness from `useLiveRun` so automatic start occurs once per newly created preparation run after subscription.

- [ ] **Step 1: Add centralized query keys and hooks**

Keep overview, per-visible-delegate feed, and inspected trace/document keys separate. The four visible feed ids are sorted before key construction to avoid equivalent cache duplication.

- [ ] **Step 2: Wire preparation live signals**

Invalidate overview for status/task/budget/incident changes. Append or invalidate only the affected visible delegate feed for new coalesced stream segments. Do not refetch all traces or provider messages on every chunk.

- [ ] **Step 3: Implement connected auto-start**

After run creation navigates to preparation, wait for `useLiveRun` to report `connected`, then issue idempotent `start`. Record the run id in component state so reconnects do not start it again. Existing saved paused preparation runs remain paused unless they were just created through this flow.

- [ ] **Step 4: Typecheck frontend data flow**

Run: `npm run typecheck`

---

### Task 8: Four-window Preparation Observatory

**Files:**
- Replace: `apps/web/src/components/workspace/PreparationSurface.tsx`
- Create: `apps/web/src/components/workspace/PreparationAgentWindow.tsx`
- Create: `apps/web/src/components/workspace/PreparationWindowSelector.tsx`
- Create: `apps/web/src/components/workspace/PreparationStatusBar.tsx`
- Create: `apps/web/src/components/workspace/PreparationInspectorOverlay.tsx`
- Create: `apps/web/src/components/workspace/PreparationReview.tsx`
- Modify: `apps/web/src/styles/app-workspace.css`

**Interfaces:**
- Consumes Task 7 overview/feed/command hooks and existing `PrintDocumentViewer`/`ActivityTraceInspector` primitives.
- Produces fixed auto-placement with pinning and a non-reflowing document/trace overlay.

- [ ] **Step 1: Implement stable slot selection**

Use four ordered slot records. Preserve delegates already occupying slots, then fill unpinned empty/replaceable slots by priority: provider/validation attention, currently active, incomplete work, then roster order. Never drag or reorder pinned slots.

- [ ] **Step 2: Build chronological agent feeds**

Render output, provider-exposed reasoning, tool calls/results, validation findings, scheduler decisions, and operator nudges with distinct compact rows. Keep reasoning and payloads collapsed by default. Each window owns its scroll element, live-follow state, and unseen-event counter.

- [ ] **Step 3: Add global and delegate controls**

Header actions: Pause all, Continue all, Nudge all, and destructive Stop. Window actions: Pause/Continue, Nudge, Pin, Document, Trace. Task nudges use a compact menu for the four preparation tasks plus optional text.

- [ ] **Step 4: Implement overlay inspector (approved option C)**

Position the inspector over the right side of the grid. It must not change grid columns, tile dimensions, or window scroll state. Support Document/Trace tabs, selected identity, Escape close, focus restore, formatted read-only documents, and existing full trace detail.

- [ ] **Step 5: Implement review hold**

Group Ready, Needs review, Incomplete, and Provider blocked delegates. Expose inspect, individual/equal-incomplete-roster budget extension, return for revision, accept incomplete, provider retry, and Open Committee Session actions.

- [ ] **Step 6: Add responsive fixed capacities**

Use four slots at wide desktop, two at narrower desktop, and one on small screens. Do not alter backend execution concurrency when capacity changes.

---

### Task 9: Scenario/pre-run exposure and compatibility

**Files:**
- Modify: `apps/web/src/components/ScenarioEditor.tsx`
- Modify: `apps/web/src/components/CreateRunSheet.tsx`
- Modify: `apps/web/src/components/RunStartReview.tsx`
- Modify: `apps/web/src/styles/scenario-editor.css`
- Modify: `apps/web/src/styles/runs.css`

**Interfaces:**
- Consumes new run defaults from Task 1.
- Produces advanced preparation budget/retry controls without increasing default creation friction.

- [ ] **Step 1: Add advanced preparation defaults**

Expose generated-token budget, continuation safety cap, total provider attempts, and streaming idle timeout inside the existing advanced run-default section. Keep conventional defaults prepopulated.

- [ ] **Step 2: Show effective values in pre-run review**

Display generated-token allowance per delegate, provider concurrency, request/opportunity/idle timeouts, and retry attempts. Preserve optional pre-run overrides and immutable run snapshot behavior.

- [ ] **Step 3: Normalize old snapshots**

Verify saved scenarios and existing runs missing the new fields load with defaults and do not mutate stored snapshots.

---

### Task 10: Integrated verification and handoff

**Files:**
- Modify only files required by failures found in this task.
- Output screenshots: `output/playwright/preparation-observatory.png`, `output/playwright/preparation-review.png`

**Interfaces:**
- Consumes the complete implementation.
- Produces verification evidence and a running API/web app for user review.

- [ ] **Step 1: Run static checks**

Run: `npm run typecheck`

Run: `git diff --check`

- [ ] **Step 2: Run focused lifecycle probe**

Create a disposable mock run with at least six delegates and provider concurrency three. Verify automatic start, three concurrent activities, stable outcome order, task redirects, budget exhaustion, individual and global nudges, safe pause/continue, preparation review, budget extension, accepted incomplete, and explicit conference opening.

- [ ] **Step 3: Run failure probe**

Inject one malformed tool call and one provider timeout while another delegate succeeds. Verify the successful artifact commits, failed delegates remain eligible/blocked as designed, the run stays recoverable, and the circuit opens only at the configured threshold.

- [ ] **Step 4: Browser smoke**

At wide and narrow desktop sizes, verify fixed slot counts, auto-placement, pinning, independent scrolling/live-follow, controls, overlay-without-reflow, document/trace switching, review actions, and zero console errors. Save both screenshots.

- [ ] **Step 5: Confirm services**

Leave the API and web app running on the existing development ports and report the local URLs, changed subsystems, verification commands, and any intentionally deferred limitations.

