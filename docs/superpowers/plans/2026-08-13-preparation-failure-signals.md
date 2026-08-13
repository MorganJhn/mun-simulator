# Preparation Failure Signals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow read-only extension tools to run during preparation and make a failed preparation run visibly and truthfully explain why delegate work stopped.

**Architecture:** The executor will distinguish a built-in tool from an extension before choosing its handler, while preserving canonical side-effect classification for batching and read budgets. The preparation overview will project a run-level stop summary from the latest failed attempt and its activities; a pure web display-state helper will give the React surface a tested, explicit precedence order.

**Tech Stack:** TypeScript, Vitest, SQLite/better-sqlite3, React 19, Fastify API contracts.

## Global Constraints

- Node.js must be version `>=22`.
- Keep `classifyTool` as the canonical source of side-effect semantics.
- Do not add a durable `failed` delegate preparation status; a failed attempt is run-level state.
- Never expose raw provider payloads or stack traces in the preparation stop message.
- Do not modify the unrelated, already-dirty audit remediation files.

---

## File structure

- Modify `packages/application/src/execution/tool-loop.ts`: route non-core tools to extension handlers and preserve their batch/retry behavior.
- Modify `tests/integration/delegate-tools.test.ts`: exercise an enabled read-only extension through the real preparation tool loop.
- Modify `packages/contracts/src/preparation.ts`: add the read-only `PreparationStopView` and optional overview field.
- Modify `packages/persistence/src/preparation-repository.ts`: project the latest failed attempt into that overview field.
- Modify `tests/integration/delegate-pause-durable.test.ts`: prove the stop projection is present only for a failed run and names affected delegates.
- Create `apps/web/src/components/workspace/preparation-display-state.ts`: make card status precedence a pure, testable function.
- Modify `apps/web/src/components/workspace/PreparationSurface.tsx`: consume the overview stop summary and display exact state/copy/icons.
- Create `tests/unit/preparation-display-state.test.ts`: lock down working, complete, paused, stopped, queued, and not-started presentation states.

### Task 1: Route read-side-effect extensions through their registered handler

**Files:**

- Modify: `packages/application/src/execution/tool-loop.ts:180-245`
- Modify: `tests/integration/delegate-tools.test.ts`

**Interfaces:**

- Consumes: `TOOL_NAMES`, `classifyTool(name, catalog)`, and `ProviderInvocationService.executeExtensionTool(...)`.
- Produces: Every non-core tool call is dispatched to `executeExtensionTool`, regardless of whether its manifest declares `read`, `write`, `external`, or `terminal`.

- [ ] **Step 1: Write the failing integration test**

Add a `read-only extension tool result is returned before preparation finalizes` case in the existing `provider tool loop` suite. Register this manifest and handler on the application registry used by the engine; the handler records the query and returns a compact result:

```ts
registry.registerTool({
  id: 'test.live-search', name: 'test_live_search', title: 'Test live search',
  description: 'Test-only read extension.', version: '1.0.0', apiVersion: 1,
  category: 'research', sideEffect: 'read', resultVisibility: 'delegate_private',
  invocationReasons: ['preparation_research'], defaultEnabled: true,
  inputSchema: Type.Object({ query: Type.String() }, { additionalProperties: false }),
  cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true },
}, ({ arguments: args }) => {
  handlerQueries.push(String(args.query));
  return { ok: true, data: { results: [{ title: 'Result', url: 'https://example.test' }] } };
});
```

Create the run from `undp-waste-trade-2025`, append `test.live-search` to the snapshot's `toolPolicy.enabledToolIds`, and use a scripted provider: continuation zero calls `test_live_search`; continuation one calls `end_preparation`. Assert the handler received the query, the provider's second input contains the matching `tool` result, the persisted tool call is `completed`, and the run result is committed rather than failed.

- [ ] **Step 2: Run the focused test to verify it fails**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run -c vitest.integration.config.ts tests/integration/delegate-tools.test.ts
```

Expected: FAIL because `test_live_search` reaches `executeReadOnlyTool`, which throws `Tool test_live_search is not read-only.`

- [ ] **Step 3: Implement ownership-first dispatch**

At the start of the batch setup, calculate ownership once per call rather than repeating `TOOL_NAMES.includes`:

```ts
const isCoreTool = (name: string): name is ToolName => TOOL_NAMES.includes(name as ToolName);
const readClassCalls = calls.filter((call) => classifyTool(call.name, this.catalog) === 'read');
const hasCoreWrites = calls.some((call) => isCoreTool(call.name) && classifyTool(call.name, this.catalog) === 'write');
const hasExtensions = calls.some((call) => !isCoreTool(call.name));
```

Replace the existing read branch guard with a core ownership guard:

```ts
if (isCoreTool(call.name) && klass === 'read') {
  // Keep the existing core read execution, artifact accounting, and counters.
}
if (!isCoreTool(call.name) && klass !== 'terminal') {
  const toolResult = await this.provider.executeExtensionTool(
    run, delegate, reason, call as ToolCallInput,
    ctx?.signal ?? new AbortController().signal,
  );
  // Persist exactly one result, append one tool message, and set retryRequired
  // only when the extension result is unsuccessful.
}
```

Delete the now-redundant separate `external` and non-core `write` branches after folding their existing trace, persistence, transcript, and retry code into the non-core non-terminal branch. Leave the existing core write and terminal branches unchanged. Keep `readClassCalls` based on `classifyTool` so extension reads continue to count toward the conference read budget.

- [ ] **Step 4: Run focused regression tests**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run -c vitest.integration.config.ts tests/integration/delegate-tools.test.ts tests/integration/extension-isolation.test.ts
```

Expected: PASS. The new case proves a `read` extension is handled by the registry, while existing core and extension isolation behavior remains intact.

- [ ] **Step 5: Commit the isolated dispatch change**

```bash
git add packages/application/src/execution/tool-loop.ts tests/integration/delegate-tools.test.ts
git commit -m "fix: dispatch read extensions through handlers"
```

### Task 2: Project an authoritative preparation stop summary

**Files:**

- Modify: `packages/contracts/src/preparation.ts:68-75`
- Modify: `packages/persistence/src/preparation-repository.ts:57-90`
- Modify: `tests/integration/delegate-pause-durable.test.ts`

**Interfaces:**

- Consumes: `runs.status`, `step_attempts.status/failure_json/finished_at`, and `activities.step_attempt_id/actor_id`.
- Produces: `PreparationOverview.stop?: PreparationStopView`, set only for a currently failed run.

- [ ] **Step 1: Write the failing overview projection test**

Create a run and initialize preparation. Insert one failed preparation attempt with `failure_json` of `{"message":"Tool web_search is not read-only."}` and two activities for distinct delegates. Set the run status to `failed`. Assert:

```ts
expect(store.preparation.overview(runId).stop).toEqual({
  kind: 'run_failed',
  attemptId: 'sat_stop_signal',
  message: 'Tool web_search is not read-only.',
  occurredAt: finishedAt,
  affectedDelegateIds: [delegateA.id, delegateB.id],
});
store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
expect(store.preparation.overview(runId).stop).toBeUndefined();
```

Add a second assertion using malformed JSON or a missing `message` that expects the fixed fallback `Preparation stopped because the run failed.`; the query must never throw on corrupt historical failure data.

- [ ] **Step 2: Run the focused test to verify it fails**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run -c vitest.integration.config.ts tests/integration/delegate-pause-durable.test.ts
```

Expected: FAIL because `PreparationOverview` has no `stop` field.

- [ ] **Step 3: Add the contract and persistence projection**

Add this contract directly above `PreparationOverview`:

```ts
export type PreparationStopView = {
  kind: 'run_failed';
  attemptId: string;
  message: string;
  occurredAt: string;
  affectedDelegateIds: string[];
};
```

Add `stop?: PreparationStopView` to `PreparationOverview`. In `PreparationRepository.overview`, when `run.status === 'failed'`, query the latest failed attempt ordered by `finished_at DESC, started_at DESC`; parse only its top-level string `message`, trim it, and use the fallback when missing, invalid, or longer than 500 characters. Query distinct non-null activity actors for that exact attempt ordered by `actor_id`. Return `{ ..., stop }` only when that attempt exists; otherwise return the existing overview shape without `stop`.

- [ ] **Step 4: Run focused and contract-adjacent tests**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run -c vitest.integration.config.ts tests/integration/delegate-pause-durable.test.ts tests/integration/attempt-terminalization.test.ts
```

Expected: PASS. The overview is durable, failures do not reclassify delegates, and terminal attempt behavior remains unchanged.

- [ ] **Step 5: Commit the stop-summary contract and projection**

```bash
git add packages/contracts/src/preparation.ts packages/persistence/src/preparation-repository.ts tests/integration/delegate-pause-durable.test.ts
git commit -m "feat: expose preparation failure stop summary"
```

### Task 3: Render precise delegate status instead of an idle fallback

**Files:**

- Create: `apps/web/src/components/workspace/preparation-display-state.ts`
- Create: `tests/unit/preparation-display-state.test.ts`
- Modify: `apps/web/src/components/workspace/PreparationSurface.tsx:369-445, 656-695, 920-945`

**Interfaces:**

- Consumes: `PreparationDelegateSummary`, live activity ids, controller type, run status, and `PreparationStopView | undefined`.
- Produces: `PreparationDisplayState` with `label`, `detail`, `tone`, and `icon` selection inputs for each delegate card.

- [ ] **Step 1: Write the failing pure display-state tests**

Create tests that call this exact helper shape:

```ts
const state = preparationDisplayState({
  delegateId: 'del_china', controller: 'agent', durableStatus: 'not_started',
  paused: false, ready: false, live: false, runStatus: 'failed',
  stop: { kind: 'run_failed', attemptId: 'sat_1', message: 'Tool web_search is not read-only.', occurredAt: '2026-08-13T00:00:00.000Z', affectedDelegateIds: ['del_china'] },
});
expect(state).toMatchObject({ label: 'Stopped — run failed', detail: 'Tool web_search is not read-only.', tone: 'failed' });
```

Add cases proving precedence: operator control wins over all other states; live and durable `working` return `Working now`; ready returns `Complete`; paused returns `Paused`; a non-affected failed-run delegate returns `Queued`; and an untouched non-running delegate returns `Not started`.

- [ ] **Step 2: Run the new unit test to verify it fails**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run tests/unit/preparation-display-state.test.ts
```

Expected: FAIL because the pure helper does not exist.

- [ ] **Step 3: Implement the pure status helper and wire the surface**

Create the exported input/output types and function:

```ts
export type PreparationDisplayState = {
  label: 'Under operator control' | 'Working now' | 'Complete' | 'Paused' | 'Stopped — run failed' | 'Queued' | 'Not started';
  detail: string | null;
  tone: 'blocked' | 'live' | 'complete' | 'paused' | 'failed' | 'queued';
};

export function preparationDisplayState(input: PreparationDisplayStateInput): PreparationDisplayState {
  if (input.controller !== 'agent') return { label: 'Under operator control', detail: null, tone: 'blocked' };
  if (input.live || input.durableStatus === 'working') return { label: 'Working now', detail: null, tone: 'live' };
  if (input.ready) return { label: 'Complete', detail: null, tone: 'complete' };
  if (input.paused || input.durableStatus === 'paused') return { label: 'Paused', detail: null, tone: 'paused' };
  if (input.stop?.kind === 'run_failed' && input.stop.affectedDelegateIds.includes(input.delegateId)) {
    return { label: 'Stopped — run failed', detail: input.stop.message, tone: 'failed' };
  }
  if (input.runStatus === 'running' || input.runStatus === 'failed') return { label: 'Queued', detail: null, tone: 'queued' };
  return { label: 'Not started', detail: null, tone: 'queued' };
}
```

In `PreparationSurface`, calculate this state once per `AgentWindow` from the overview delegate summary, `liveDelegateIds`, `run?.status`, and `preparation.data?.stop`. Replace the `active ? 'Working now' : ready ? 'Complete' : 'Standing by'` expression with `displayState.label`; render `displayState.detail` as a title/secondary line for the stopped state; map its tone to the existing loader/check/pause icons plus a failure icon. Keep intervention controls unavailable unless the run remains in preparation and the delegate is agent-controlled.

- [ ] **Step 4: Run UI-state and type verification**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run tests/unit/preparation-display-state.test.ts
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 run typecheck
```

Expected: PASS. Typecheck proves the expanded overview contract reaches the web app without unsafe casts.

- [ ] **Step 5: Commit the UI signal change**

```bash
git add apps/web/src/components/workspace/preparation-display-state.ts apps/web/src/components/workspace/PreparationSurface.tsx tests/unit/preparation-display-state.test.ts
git commit -m "feat: show truthful preparation delegate states"
```

### Task 4: Verify the integrated behavior and hand off safely

**Files:**

- Verify only: files changed in Tasks 1–3.

**Interfaces:**

- Consumes: the completed execution dispatch, overview stop contract, and web display helper.
- Produces: evidence that the regression is fixed without altering unrelated audit work.

- [ ] **Step 1: Run the complete targeted suite**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run tests/unit/tool-classification.test.ts tests/unit/preparation-display-state.test.ts
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 exec vitest run -c vitest.integration.config.ts tests/integration/delegate-tools.test.ts tests/integration/delegate-pause-durable.test.ts tests/integration/extension-isolation.test.ts tests/integration/attempt-terminalization.test.ts
```

Expected: PASS.

- [ ] **Step 2: Run static verification**

Run:

```bash
NODE22=/root/.npm/_npx/2ad0c2d1aba2dd61/node_modules/node/bin/node
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 run lint
TEMP=/tmp TMP=/tmp TMPDIR=/tmp PATH="$(dirname "$NODE22"):$PATH" npx --yes pnpm@10.15.0 run typecheck
```

Expected: PASS.

- [ ] **Step 3: Inspect the scoped diff before handoff**

Run:

```bash
git diff HEAD~3..HEAD -- packages/application/src/execution/tool-loop.ts packages/contracts/src/preparation.ts packages/persistence/src/preparation-repository.ts apps/web/src/components/workspace/preparation-display-state.ts apps/web/src/components/workspace/PreparationSurface.tsx tests/integration/delegate-tools.test.ts tests/integration/delegate-pause-durable.test.ts tests/unit/preparation-display-state.test.ts
git status --short
```

Expected: the feature commits contain only the files above; the pre-existing audit remediation changes remain unstaged and untouched.

## Self-review

- **Spec coverage:** Task 1 implements extension-read dispatch and its regression test. Task 2 exposes the durable, run-level stop reason without inventing delegate failures. Task 3 applies the required display precedence and gives the failure a visible reason. Task 4 checks integration, lint, type safety, and worktree scope.
- **Completeness scan:** The plan contains concrete tests, commands, and implementation snippets for every task.
- **Type consistency:** `PreparationStopView` is owned by contracts, projected by persistence, and consumed by the web helper as `PreparationStopView | undefined`; `PreparationDisplayState` is local to the web display layer.
