# Preparation Failure Signals and Extension Read Dispatch Design

## Context

In a live-provider preparation round, the provider emitted valid `web_search`
tool calls and delegates streamed reasoning and tool activity. The run then
failed with `Tool web_search is not read-only.` The delegate overview retained
its initial `not_started` status while its attempt activities were abandoned,
so the monitoring cards rendered `Standing by`. That is an inaccurate state:
the delegates were interrupted by a run-level failure, not idle or waiting.

## Goals

- Execute registered extension tools according to their manifest side effect,
  including read-only extensions such as `web_search`.
- Preserve the existing core read-tool path and all batch/retry semantics.
- Expose an authoritative, user-safe preparation stop reason when a run fails.
- Render delegate status from durable and live facts without claiming that
  interrupted work is idle, complete, or still active.
- Lock the behavior with regression tests.

## Non-goals

- Do not turn every affected delegate into an individual durable `failed`
  preparation state. A run-level executor failure can interrupt many delegates
  at once and is not evidence that each delegate independently failed.
- Do not alter provider retry policy, preparation completion rules, or the
  underlying `web_search` implementation.
- Do not expose raw provider payloads or stack traces to the workspace.

## Design

### 1. Dispatch by ownership before semantic class

`classifyTool` correctly returns `read` for a read-side-effect extension, but
the loop currently treats every read-class tool as a core read. The loop will
first determine whether a tool name is in `TOOL_NAMES`.

- Core `read` tools continue through `executeReadOnlyTool` with the existing
  memory/trace accounting.
- Every non-core registered tool, including classes `read`, `write`,
  `external`, and `terminal`, executes through `executeExtensionTool`.
- A successful extension read is a non-terminal tool result and returns to the
  provider transcript just like other non-terminal extension calls.
- Read-budget calculation still includes all tools classified as `read`, so
  an extension read cannot bypass conference reading limits.
- Batch retry calculation treats any non-core tool as an extension. This
  maintains retry scheduling for an extension-read-only batch and extension
  read budget exhaustion.

This preserves the canonical metadata classification while making ownership
(core implementation versus extension handler) explicit at the dispatch
boundary.

### 2. Add a run-level preparation stop summary

`PreparationOverview` will gain an optional `stop` value rather than a new
delegate status:

```ts
type PreparationStopView = {
  kind: 'run_failed';
  attemptId: string;
  message: string;
  occurredAt: string;
  affectedDelegateIds: string[];
};
```

The preparation repository will populate it only when the run is currently
`failed`, using the most recent failed attempt for that run. It will parse the
persisted attempt failure JSON and expose its `message`, falling back to a
fixed safe message if no usable message exists. The delegate ids come from
activities on that attempt with a delegate actor. The data is read-only,
derived from authoritative durable attempt/activity records, and naturally
disappears after the run leaves `failed`.

### 3. Render a truthful derived delegate state

`PreparationSurface` will derive a presentation status in this precedence:

1. A non-agent controller remains “Under operator control.”
2. A live activity or durable `working` state is “Working now.”
3. A ready/accepted result is “Complete.”
4. A durable paused state is “Paused.”
5. If `stop.kind === 'run_failed'` and the delegate id is affected, show
   “Stopped — run failed,” with the safe stop message available in the card.
6. Otherwise show “Queued” while preparation is eligible to run, or “Not
   started” when it has not begun.

The global preparation surface will expose the same stop message. The UI will
not infer a failure from abandoned trace rows alone; it consumes the
server-supplied stop summary. Activity and token counters remain observational
and do not imply active execution.

## Test strategy

1. A tool-loop integration test scripts a provider response with a registered
   read-only extension call and verifies its handler is invoked, its tool
   response is persisted, and the attempt does not fail with the core
   read-only error.
2. A preparation-overview repository/integration test creates a failed attempt
   with delegate activities, verifies the `run_failed` stop summary contains a
   sanitized message and affected delegate ids, then verifies no stop summary
   is returned once the run is not failed.
3. A component-level test verifies the stopped card copy and precedence over
   the legacy idle fallback, plus the normal working/complete states.

## Acceptance criteria

- A live provider can call `web_search` during preparation without an executor
  dispatch failure.
- The affected run records the real provider/tool result instead of failing
  with `Tool web_search is not read-only.`
- A failed preparation run visibly states it stopped and supplies the durable,
  user-safe reason.
- Delegates interrupted by that failure never render as `Standing by`.
- Existing core read-tool and extension terminal/write tests still pass.
