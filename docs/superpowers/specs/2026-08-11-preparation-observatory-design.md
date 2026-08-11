# Preparation Observatory Design

**Date:** 2026-08-11  
**Status:** Approved

## 1. Goal

Replace the current sequential preparation desk with a resilient, observable pre-conference preparation environment for AI Model United Nations delegates. The phase must model the work human MUN delegates perform before conference—research, position-paper drafting, conference-note preparation, and final readiness review—while making both artifacts and agent activity available for study.

The operator experience is a tmux-like observatory: four fixed agent windows occupy the main canvas, provider output streams into them, and a collapsible overlay inspector presents documents or full traces without resizing the windows below it.

## 2. Scope

This pass includes:

- Bounded parallel delegate preparation.
- A deterministic task scheduler and coverage ledger.
- Generated-token budgets with operator extensions.
- Validated preparation completion and an operator review hold.
- Genuine streaming for the current `opencode-go` provider.
- Normalized internal stream contracts that future provider adapters can implement.
- Preparation-specific provider/tool failure containment and recoverable provider pauses.
- Four fixed auto-placed agent windows with pinning, live-follow, pause/continue/nudge controls, and an overlay inspector.
- Durable activity, intervention, budget, validation, and streaming timing records.

This pass does not add another provider adapter, allow delegates to edit templates, or make the preparation document viewer editable.

## 3. Preparation lifecycle

1. The pre-run confirmation creates the run and immutable scenario/template snapshot.
2. The web app navigates to the Preparation Observatory and establishes the run live stream.
3. After the live connection is ready, preparation starts automatically.
4. The scheduler creates bounded parallel rounds, limited by the snapshotted provider concurrency.
5. Each unfinished, unpaused delegate receives a task opportunity chosen from the preparation ledger.
6. Delegate results settle independently. Successful sibling work is not discarded because another delegate fails.
7. A delegate becomes ready only after requesting completion and passing the required gates.
8. When every delegate is ready, incomplete, or otherwise unable to continue, the run enters `preparation_review`.
9. The operator resolves incomplete delegates and explicitly opens the first Committee Session.

Preparation does not transition directly from the final delegate response to the conference.

## 4. Preparation tasks and deterministic scheduling

Each delegate has four task tracks:

1. `research_foundation`
2. `position_paper`
3. `conference_notes`
4. `final_readiness`

Each track records status, opportunity count, generated-token usage, latest meaningful progress, consecutive-focus count, validation findings, and the reason it was last selected.

The scheduler is application code, not another language-model agent. It selects the most neglected incomplete task using deterministic priority:

1. An explicit queued operator nudge.
2. A hard validation deficiency.
3. A task with no meaningful progress.
4. A task neglected while another received repeated consecutive opportunities.
5. Final readiness after the other tracks meet their coverage gates.

Delegates receive the current task, their own ledger, required deliverables, and remaining generated-token budget in a small structured prompt card. The large scenario/system prefix remains stable for prompt caching. All scheduler decisions and operator overrides are persisted with their reasons.

## 5. Completion and validation

`end_preparation` becomes a completion request, not an unconditional terminal action.

### 5.1 Structural hard gate

The validator checks the snapshotted document template, required sections, non-empty substantive blocks, committee/country/topic metadata, unresolved placeholders, document bounds, suspicious duplicated sections, and required submission metadata.

### 5.2 Process evidence

The validator records source reads, research and note revisions, task coverage, document-review activity, repeated failures, and neglected tracks. Process signals do not claim semantic quality, but they prevent an existing file from being treated as sufficient evidence on its own.

### 5.3 Bounded semantic review

One isolated reviewer invocation runs when completion is requested. It uses a fixed rubric and returns evidence-linked findings: rule, severity, exact passage, and explanation. Style preferences are warnings, not hard failures. Semantic findings are presented to the operator by default rather than silently rejecting the delegate.

### 5.4 Incomplete completion requests

If validation fails and safe generated-token budget remains, the request is rejected without losing work. The next opportunity targets the highest-priority deficiency and includes exact feedback.

If another complete response cannot safely fit, the delegate becomes `incomplete_budget_exhausted`. Existing artifacts are frozen, the delegate stops receiving opportunities, and the operator review hold exposes the incomplete state.

Delegate readiness states are:

- `not_started`
- `working`
- `paused`
- `coverage_met`
- `validation_flagged`
- `ready`
- `incomplete_budget_exhausted`
- `blocked_provider`
- `accepted_incomplete`

## 6. Generated-token budgets

The enforced preparation allowance counts provider-reported generated tokens, including reasoning tokens when the provider reports them as completion usage. Input and cached tokens remain separately recorded for cost and caching analysis.

The continuation cap remains as a safety bound against tiny-call loops. Source-read and artifact-size caps remain independent limits.

Before a provider call, the runtime calculates remaining budget and passes a safe `maxOutputTokens`. Partial streamed content and incomplete tool arguments are visible as trace evidence but never commit mutations. Responses with provider-reported generation usage consume budget even when their tool output is invalid. Transport failures with no response consume no preparation tokens.

Budget changes form an append-only ledger. The operator can extend one delegate, extend all incomplete delegates equally, accept incomplete work, or force-close unresolved preparation. Original allocation and every intervention remain recoverable in the audit record.

## 7. Bounded parallel execution

Preparation rounds select unfinished delegates in stable roster order and run up to the configured provider concurrency. Display capacity and execution concurrency are independent: more than four delegates may work while only four windows render detailed streams.

Provider/tool failures become typed per-delegate preparation outcomes rather than aborting the whole round. After all started work settles, successful outcomes commit in stable roster order together with failure records. No new round begins if a global provider circuit has opened or the operator requested a pause.

## 8. Streaming contract and persistence

`ProviderAdapter` gains an optional normalized streaming method. The `opencode-go` adapter implements it using the provider's streaming chat-completions response. Normalized deltas distinguish:

- assistant output
- provider-exposed reasoning
- tool-call name/argument deltas
- usage
- finish reason
- provider request identity
- provider lifecycle and error state

The runtime coalesces deltas at approximately 150–250 ms rather than persisting or rendering each token. The final canonical provider message and tool calls remain authoritative.

For research replay, durable stream segments record invocation, channel, ordinal, content range, and relative timing. They do not duplicate the complete message for every chunk. Live delivery batches segments through the existing SSE infrastructure. Providers that cannot stream fall back honestly to lifecycle events followed by the completed response.

Reasoning is always labeled **provider-exposed reasoning**. Its absence means only that the provider did not expose it.

## 9. Failure and retry policy

### 9.1 Delegate-local recoverable failures

- Invalid tool/schema output: one corrective continuation.
- Revision conflict: refresh the current revision and allow one correction.
- Oversized or invalid documents: schedule a targeted revision task rather than blindly repeating the call.
- Repeated correction failure: keep the delegate incomplete and schedule a later targeted opportunity if budget remains.

Synthetic safe `end_preparation` fallbacks are not allowed.

### 9.2 Provider retries

Defaults are snapshotted with the run:

- Three total attempts per provider request.
- 120-second request timeout.
- 480-second delegate-opportunity deadline.
- 60-second streaming idle timeout.
- Exponential backoff of 1 second then 2 seconds.
- Honor `Retry-After` up to 60 seconds.

Timeouts, transport failures, HTTP 429, and HTTP 5xx are retryable. Authentication failures, invalid models, request/configuration rejection, and unsupported required capabilities are not retried.

### 9.3 Circuit breaker and pause

The preparation provider circuit opens when three infrastructure failures affect at least two delegates inside 60 seconds, or at least half an active round fails for the same infrastructure reason. A non-retryable provider configuration/capability error opens it immediately.

The active round settles, successful work commits, then preparation enters a recoverable provider pause. The UI identifies the failure class, affected delegates, retry history, last successful provider response, and current circuit state. Resume first performs a lightweight connectivity/capability check.

Internal invariants and persistence failures still fail the run because continuing may be unsafe.

## 10. Operator controls

The header provides Pause all, Continue all, Nudge all, provider health, aggregate readiness, active/paused/incomplete counts, and token consumption. Immediate stop remains a visually separate destructive action.

Each agent window provides Pause delegate, Continue delegate, Nudge delegate, Pin/unpin, Open document, and Open trace.

Pause is safe-boundary behavior: an in-flight response may finish and commit, but no new opportunity is dispatched. A task nudge targets Research, Position paper, Conference notes, or Final review, includes optional text, overrides the scheduler once, and is recorded. Roster-wide nudges apply to all unfinished delegates; paused delegates receive them after continuation.

Human-control assignment remains distinct from pause/continue.

## 11. Preparation Observatory UI

The preparation surface uses most of the available viewport.

### 11.1 Header

A compact status bar shows phase state, active/ready/paused/incomplete totals, total and per-delegate budget pressure, provider health, live connection state, and global controls.

### 11.2 Agent windows

Four fixed slots form a 2×2 grid on wide screens. Slots are not draggable. Auto-placement prioritizes delegates needing attention, active delegates, and incomplete delegates. Placement remains sticky to avoid visual thrashing. Operators may pin a delegate to a slot.

Each window owns its vertical history and scroll position. It renders one chronological feed of assistant output, provider-exposed reasoning, tool calls/results, validation feedback, scheduler decisions, and operator nudges. Reasoning and verbose payloads are collapsible. Scrolling away from the live edge disables automatic following and shows a new-activity counter.

The responsive display limit becomes two fixed windows on narrower desktop widths and one on small screens; execution concurrency is unchanged.

### 11.3 Overlay inspector

The selected document/trace inspector slides over the right side of the canvas without resizing or reflowing the four windows. It can switch between formatted read-only documents and the full activity trace, retains the selected delegate/event identity, closes with Escape, and restores focus. The underlying window dimensions and scroll positions remain unchanged.

### 11.4 Preparation review

The terminal preparation state groups delegates into Ready, Needs review, Incomplete, and Provider blocked. The operator can inspect artifacts/traces, add individual or equal incomplete-roster budget, return a delegate for revision, accept incomplete preparation, and open the first Committee Session when all blocking decisions are resolved.

## 12. Data and API boundaries

New preparation records are run-scoped and branch-aware where applicable:

- delegate preparation state and task ledger
- preparation rounds and per-delegate outcomes
- generated-token budget ledger
- scheduler decisions and operator nudges
- completion requests and validation findings
- provider retry/circuit state
- coalesced provider stream segments

Commands use optimistic run/phase/step expectations and idempotency keys. Bulk controls produce one command record plus per-delegate effects. Query responses are bounded: the window selector receives lightweight delegate status summaries, while detailed streamed history and documents load only for visible or inspected delegates.

## 13. Performance and retention

- Coalesce provider deltas before database writes and SSE delivery.
- Render detailed live content only for visible windows.
- Virtualize completed history and memoize formatted Markdown.
- Keep window status summaries small and run-wide.
- Store canonical final content once; stream timing metadata references channel ranges.
- Preserve raw provider payloads under the existing operator-audit policy.
- Include preparation records in operator exports; public exports exclude private provider and reasoning data.

## 14. Verification

Implementation verification should cover:

- Pre-run confirmation to connected observatory to automatic dispatch.
- Parallel delegates with stable result ordering.
- Four-window selection, pinning, live-follow, and overlay inspector behavior.
- Genuine output/reasoning/tool streaming through `opencode-go` and completed-response fallback.
- Completion validation, targeted revision, budget exhaustion, extensions, and accepted-incomplete flow.
- Delegate-local tool/provider errors that do not discard sibling work.
- Circuit-breaker pause, capability recheck, and resume.
- Preparation review hold and explicit transition to Committee Session 1.
- Typecheck, migration loading, and browser smoke with no console errors.

