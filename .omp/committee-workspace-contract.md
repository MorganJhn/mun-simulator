# Committee Workspace — implementation contract

Status: authoritative adjustments for the coding agent. Specs: the corrective
"Committee Workspace Corrective Implementation Specification"
(`instructions(2).md`) supersedes `mun-agent-harness-ui-v2-implementation-spec.md`
for the Committee workspace; the corrective spec is implemented literally, and
where it conflicts with the earlier spec or with engine reality, this contract
records what was adjusted, added, or dropped, with corrective-spec sections
cited. The v4 UI report (`mun-harness-ui-report-v4.pdf`) is the baseline the
corrective spec was written against.

## Verified alignment (no change needed)

- Roster matches the fixture: paros-2024 = China, France, India, Russia, United States (spec §29).
- Committee/agenda: "United Nations General Assembly First Committee" / "Preventing an arms race in outer space" (§4.2).
- Command surface exists: `advance_one_step` (Play/Next), `run_to_pause` (pause after step), `pause` (Stop), `resume` (reset) — POST /api/v1/runs/:id/commands.
- Real stream data: `speech.delivered` (with actor + transcript), `motion.submitted` (payload.motionId), `chair.*`, `vote.cast`, `point.*` renderers, system events, research.updated.
- Real trace data: invocations (activity roots, reasons, status), tool calls (name/args/result/status), context telemetry, memory writes (draft content), provider messages incl. reasoning when the provider exposes it.
- Public View gating already lives in the query layer (`enabled: omniscient`); no private endpoint is requested in public mode.

## Adjustments (hallucinated or missing in the spec)

### A1. Points of order cannot occur in this scenario
`scenarios/paros-2024/scenario.yaml` and `smoke-paros` set
`allow_points_of_information: false`; the engine emits no `point.*` events.
The PointOfOrderEventRow renderer (§16.4) IS implemented and tested via unit
coverage of the renderer mapping, but no fixture/run can produce one. The
§36 acceptance line "motion and point-of-order events" is satisfied by
motions; point rows are documented as scenario-dependent.

### A2. Auto-run has no backend command
`run_to_pause` stops at natural pause boundaries; `resume` is a reset, not a
resume of continuous execution. Per §12.4's own escape clause ("only implement
this if backend semantics support it"), Auto-run is rendered as the fourth
button, permanently disabled, tooltip: "Auto-run requires runtime support".
Four buttons are visible (§36) without fabricating capability.

### A3. Stop now maps to the `pause` command
The engine holds a lease for the whole synchronous step, so a mid-step stop
returns 409 run_busy. Stop is wired to `pause`, enabled only while the run is
`running` and no command is pending (unreachable in mock; meaningful in
provider mode between opportunities). No confirm modal — the existing app uses
immediate destructive controls (§12.3). Errors surface in the existing
command-error toast.

### A4. Pause after step = `run_to_pause`
Backend semantics: set the run running, advance until the next natural pause
boundary (step types: preparation.completed, motion.ordered, caucus.fallback,
motion.ballot_closed, listener_batch.completed, session.compacted,
caucus.no_speakers, caucus.time_expired, run.completed), then pause. On an
idle paused run this means "continue to the next pause boundary" — which is
the only way to queue a pause in the sync engine, so the button is enabled
whenever the run can advance (not terminal, no command pending), NOT disabled
while paused as the §13 matrix's idle row suggests. "Pause queued" label while
the request is in flight; button disabled while pending.

### A5. Next Step is derived from the run phase, not a queue
The engine does not pre-plan steps; `resolution_steps` contains committed rows
only. Current Step = latest committed step (type label + committed status).
Next Step = humanized run phase (what the next advance will execute), or
"No further step" when terminal (§25.6). Status shown as "queued" is
synthesized UI, documented as such.

### A6. Ambient activity + tool summary rows are derived, not emitted
The engine records delegate work as invocations and tool calls in the DB; the
stream has no ambient/tool events. The stream therefore merges: committed
TraceEvents, ambient rows from invocations (one per delegate per opportunity,
label from reason: consulting research bank / preparing a motion / casting a
vote / requesting the floor / drafting a speech / writing conference notes /
drafting a response), tool rows from tool_calls (omniscient only), and phase
separators derived from step types. Ordering: step asc; within a step the
ambient/tool rows precede the step's committed events (engine inserts
invocations during execution, commits events at step end). Rows carry stable
ids (event.id / invocation id / tool call id).

### A7. Reasoning steps are absent for mock runs
The mock adapter exposes no reasoning (`ParsedMessage.reasoning === null`).
The Reasoning cycle node renders the §11.1 exact copy: "No reasoning trace was
emitted for this activity." Provider runs with `exposedReasoning` render real
reasoning chunks as steps.

### A8. Draft node = memory-write tool calls
No separate draft artifact exists; drafted content IS the payload of
`write_research_bank` / `write_conference_notes`. Draft node label:
"Draft: research bank update" / "Draft: conference notes", preview = the
write arguments. Output/next-action node = the terminal tool call
(give_speech / end_turn / cast_vote / raise_motion / answer_point /
end_preparation) with its arguments.

### A9. Trigger node derives from the opportunity id
The engine does not link an activity to the exact preceding event. The
opportunity prefix names the phase window (`opp_motion_*` → "Motion window",
`opp_prepare_*` → "Preparation", `opp_vote_*` → "Ballot", `opp_floor_*` →
"Floor window", `opp_speech_*` → "Speech", `opp_listen_*` → "Listener batch",
`opp_point_*` → "Point window"). Trigger node: "Trigger: {window}" plus the
latest public event content at that step when available.

### A10. No flag assets exist
Roster renders a 24px circular avatar with the country's ISO-2 code (renders
on every platform; emoji flags do not render in headless Linux/Windows
Chromium). Everything else in §14 is implemented (42-46px rows, live dot,
current-speaker blue border + mic + "Speaking").

### A11. Delegates/Transcript destinations are removed
Per §2 (three columns, no fourth panel) and §3.4 (activity category tabs as
separate destinations), the roster + stream + inspector subsume them. Primary
nav is Runs | Workspace (§4.1). Diagnostics and Settings remain reachable via
the header More menu and the command palette; the spec keeps Diagnostics
explicitly (§3.9).

### A12. No virtualization
§15.2's threshold is ~300 rendered events. Mock runs peak around 200 rows
(incl. omniscient tool rows) and provider runs stay in the same band. The
existing VirtualList assumes fixed heights, which speech cards violate. Skip
virtualization; revisit when volumes exceed ~300 rows.

### A13. Fixture scenario = the deterministic mock run
The spec fixture (China's response-to-point trace, §29) cannot be reproduced:
points are disabled and the mock's scripted behaviors differ. The real
deterministic sequence (paros-2024, e2e-seed) replaces it: preparation (~12
steps), all five delegates raise the same caucus motion, ballot, caucus rounds
with speeches + listener notes. The e2e spec asserts the real sequence. The
required trace statuses (success/running/pending) exist in the real data.

### A14. Historical cursor is out of scope for the workspace
§3.3 removes bottom previous/next step navigation; the workspace is live-only.
Step browsing remains in Diagnostics (its existing step selector), and the
run registry + details sheet cover past-run facts. The old CommitteePanel
historical record view is deleted with the destination.

### A15. Tool-summary focus (§19.3)
Selecting a tool summary row opens the parent activity, auto-expands the tool
node, scrolls it into view, and highlights it. Node ids are stable
(`tool_<providerCallId>`), so expansion state survives refetches.

### A16. Panel/stream copy
Control panel labels use Appendix C copy: "Current Step", "Next Step",
"Play-by-Play", "Pause after step", "Run next step", "Stop now", "Auto-run",
"No further step". Stream empty state uses §25.2's copy verbatim; inspector
empty state and unavailable/private states use §17/§22.1/§25.4 copy.

## Contracts

- Selection: `{ kind: 'activity'; activityId } | { kind: 'delegate'; delegateId } | { kind: 'none' }`; delegate identity clicks `stopPropagation` (§7.1); closing the inspector → none.
- Stream pause ("Pause feed") is display-only; tooltip: "Stops new entries from being inserted into this view. The simulation continues." (§15.4).
- Header heights: 76px ≥1180, 68px below (§4.4). Grid: wide ≥1504 → 408/1fr(min 700)/396; 1180-1503 → 340/1fr/360; 900-1179 → 300/1fr + inspector overlay 420px (min(92vw,520)); <900 → left column behind "Committee controls" button, inspector full-height overlay (§24, adjusted per A17).
- Public View: stream shows public events + separators only; ambient/tool rows and private inspector data are not rendered and not requested (§22.1).
- Keyboard (§23): Tab order left → roster → stream → inspector; Enter/Space selects focused row; nested delegate buttons focusable; ←/→ collapse/expand trace nodes; Escape closes overlay inspector. Global: Ctrl+K palette, Space = run next step, Shift+Enter = pause after step, P = stop.
- `prefers-reduced-motion`: animated dots → static "Running" label; no insertion transitions (§23.2).
- Tokens: §5 canonical names added as aliases in styles.css; workspace.css uses only canonical tokens.
- **A17 — Breakpoint arithmetic.** The spec's §24.1 wide band (≥1440, left 408 / right 396) collides with §6's center minimum of 700 px: 408 + 700 + 396 = 1504 > 1440, so a 700 px center is impossible at 1440 and the three-column grid overflows the viewport. Implemented: the wide band starts at 1504 px (center ≥ 700 always); 1440 uses the standard band (340 / flexible center / 360). The standard band's center is `minmax(0, 1fr)` so 1180 (340 + 360 + 480 available) never overflows. Verified by the no-overflow suite at 1920/1600/1440/1280/1100/960.
## Corrective amendments (instructions(2).md)

The corrective spec's own breakpoints are arithmetically impossible at their
stated bounds (its §12 wide band 336+680+432 = 1448 > 1440; its §13 standard
band 300+620+400 = 1320 > 1180). Implemented bands below; the spec's target of
an 830 px center at 1600 is hit exactly by the wide band.

- **B1 — Breakpoint arithmetic (corrective §12–14).** Wide ≥1450 → `336px
  minmax(680px,1fr) 432px` (center at 1600 = 830 px, the spec's target).
  Standard 1322–1449 → `300px minmax(620px,1fr) 400px` (center ≥ 620 always).
  1180–1321 → inspector overlay sheet (440 px, min(92vw, 560)); grid
  `300px minmax(0,1fr)`. 960–1179 → same overlay, and the left rail collapses
  while the inspector is open (`selectShouldCollapseLeftRail`: viewport < 1180
  && inspector open). < 960 → single column; left controls live in the
  "Play-by-play controls" drawer; only one drawer open at a time. The v3
  contract's A17 bands (1504/1180–1503/900–1179) are superseded by B1.
- **B2 — Backend lifecycle mapping (corrective §20–25).** The engine exposes
  only `running | paused | completed | failed` run statuses (plus `abandoned`
  invocations); `stopped` is never displayed. Derived lifecycle
  (`RunLifecycleState`): pending `advance_one_step` → `running`;
  `run_to_pause` → `pause_queued`; `pause` → `stopping`; `paused` with zero
  committed steps → `idle` (a fresh run is created paused at phase
  `preparation`); otherwise `paused`. `completed`/`failed` are terminal; no
  timers or live labels render in terminal states.
- **B3 — pause_queued / stopping derive from the pending command only.** The
  engine applies `requestPause` synchronously (status flips to `paused`
  immediately, no interrupt, no emitted event). The transient states therefore
  come from the local pending-command cache, not from any event or status.
- **B4 — No pause system event.** The engine emits no pause/stop event; the
  PBP status block shows the transition (state chip + status line), which
  satisfies the corrective spec's pause-visibility rule without fabricating an
  event in the stream.
- **B5 — Auto-run stays disabled.** The engine has no continuous-execution
  command (`run_to_pause` stops at the next natural boundary; `resume` is a
  reset). Per the corrective spec's escape clause, Auto-run renders as a
  disabled fourth button with its tooltip; the §25 matrix's auto-run rows are
  not observable.
- **B6 — Failed-run recovery.** A `failed` run shows the terminal state;
  "Run next step" is disabled. Recovery is offered in the Run details sheet
  (its existing resume action), per corrective §24.3's exception.
- **B7 — Stop semantics (corrective §24.3).** Stop maps to the engine `pause`
  command; immediate stop while running is allowed (no confirm popover) — the
  engine's own synchronous-lease 409 is surfaced as an error toast. Same
  behavior as v3 A3, now justified by the corrective exception clause.
- **B8 — Narrow-only "Play-by-play controls" trigger.** The corrective §27.2
  ban on a "Committee controls" trigger applies to desktop widths where the
  PBP is permanently visible. Below 960 the left rail is hidden, so the stream
  header shows the "Play-by-play controls" trigger (opens the PBP drawer),
  which §27.2's intent permits.

## Corrective contract additions (A18–A25)

- **A18 — Stop has no system event** (see B4): the stream shows no stop row;
  the PBP block reflects the state transition.
- **A19 — Idle/stopped mapping** (see B2): a never-started run renders
  "Ready" (idle); `stopped` is never rendered.
- **A20 — Narrow controls trigger** (see B8): visible only below 960; hidden
  on desktop via high-specificity CSS (`.committee-stream__header
  .committee-stream__controls-btn`) because the bundled `.btn` rule would
  otherwise win the cascade.
- **A21 — Tool-group collapse.** Ambient rows with > 2 tool rows render the
  first two plus an inline "+N more {tool} calls" toggle; expanding inserts the
  remaining rows in place (no jump). Selecting any tool row opens the exact
  node in the trace inspector.
- **A22 — Reasoning compression (corrective §39/§55).** Reasoning prose is
  never split into fabricated child steps. A single node holds a ≤180-char
  excerpt plus the full text behind "View raw" (CodeViewer); structured
  reasoning steps (when a provider emits them) still render as real
  `reasoning_step` nodes.
- **A23 — Commit-time derivation.** A step group's "Committed" time = the
  earliest public event of the same actor+step (for speech) else the step's
  `completedAt` when the step is resolved; undefined when neither exists.
  Preparation work that was never committed shows "Executed T" without a
  commit time — never fabricated.
- **A24 — Public-event detail.** The PublicEventInspector renders only the
  committed public event's own content + meta (motion text / speech
  transcript / vote details); it never pulls private trace data.
- **A25 — View cursor.** The historical cursor is page-local state
  (`{mode:'live'} | {mode:'historical'; step; activityId?}`); selecting an
  activity from an earlier step (or any earlier step of a completed run) moves
  the cursor and shows the banner. "Return to final state"/"Return live"
  restores the cursor only — the selection persists. Banner copy: "Viewing
  step N of M · Historical activity [Return to final state]" for terminal
  runs; "Viewing step N · Live run is currently at step M [Return live]" for
  live runs.

---

# v6 iteration — Moment-based proceedings stream (instructions-v5.md)

The next iteration (`instructions-v5.md`, replacement master spec) rebuilds the
center stream as a moment-based proceedings timeline. This section records how
the literal spec maps onto engine reality and what was adjusted. Baseline for
this iteration: the v5 corrective UI (report `mun-harness-ui-report-v5.pdf`).

## C1 — Stream is a derived view model
`CommitteeStream` renders `MomentStepVm[]` produced by
`buildCommitteeMoments(events, invocations, toolCalls, steps, delegates,
traces, omniscient)` (`apps/web/src/committeeMoments.model.ts`). Raw events
are never rendered directly; the only top-level units are step sections and
moment cards. Levels: A = public floor cards (speech/motion/point/procedure),
B = operation bundles with aggregated facts, C = concurrent clusters, D =
technical notices. Tool rows exist only inside full-detail mode.

## C2 — Tool-call aggregation (§10)
`summarizeToolCalls` collapses repeated work into one fact per category,
derived only from recorded payloads: `N source queries · M results found`
(from `data.results` lengths), `N source reads`, `N context lookups`,
`notes/research bank updated N times · X code points added` (sum of
`data.codePoints`), and the terminal outcome ("Speech submitted for the
record"). Repeated identical tool calls are never listed individually except
in full-detail mode.

## C3 — Moment anatomy (§11)
A moment card = header (kind icon + headline + local chip + clock) + public
cards + operation bundles + optional concurrent cluster + optional outcome
block. Speech moments attach the speaker's own `recognized_speech` bundle
("drafted a speech"); motion moments attach `motion_intent`; point/ruling
moments attach `formal_point`/`answer_directed_point`; vote moments attach
`procedural_vote` bundles. Consecutive same-type chair events group into one
moment (`N delegations recognized`, `N votes cast`, `N motions submitted`).
Ballot steps compose `chair.ballot_opened` → `vote.cast`×N → result
("The motion passes." from `chair.ballot_result`).

## C4 — Cross-step listener clustering (§7.3) — engine adjustment
The engine commits listeners in the batch step AFTER the speech step. To keep
the §6.1 story ("While China was speaking …"), listener bundles of the
following step move into the preceding speech moment as a concurrent cluster
("While {delegate} was speaking"), keeping their own execution timestamps.
The emptied source step keeps its `listener_batch.completed` technical notice
and its summary is recomputed (listeners never count as "delegations
prepared"). Live rows spin with a single subtle spinner + elapsed ticker;
completed rows show a static dot (§8 — one spinner style, no animations
beyond the existing dot-pulse).

## C5 — Private/public semantics are local (§9.1)
The repeated full-width `PRIVATE EXECUTION` / `COMMITTED RECORD` bands are
gone (`.stream-sub` removed). Each bundle carries `Private operation` +
`Executed 11:26:30–11:26:59 · Result committed 11:27:19` (or the honest
sub-set); moment cards carry a `Public record` / `Private operation` /
`System notice` chip. Commit times derive from public events / step
`completedAt` only (unchanged A23 rules).

## C6 — Step headers summarize and collapse (§12)
`STEP N · PHASE — outcome summary` with a collapse toggle. Summary = result
title first (e.g. "The motion passes. · 4 votes cast"), then composed facts.
Steps with content only in private bundles still render (prep steps).
Collapse state is page state (`expandedSteps`/`collapsedSteps`), reset per
run; the step containing the selected activity auto-expands.

## C7 — Completed-run default opening (§12.3, §24.1)
`defaultOpenStep` opens a terminal run at the LAST step containing public
floor cards (never the earliest preparation step), with all earlier steps
collapsed; live runs open at the current step. Rationale: the final
`run.completed` event is `visibility: system`, so "latest substantive" =
last step with public anchors (e.g. step 38 in the smoke run, not 39).

## C8 — Density control (§9.2)
`story` = public cards + outcomes + technical notices (no bundles/clusters);
`story-plus-activity` (default, omniscient) adds bundles with facts +
clusters; `full-detail` additionally renders individual tool rows under their
bundle. Public View forces `story` and hides the control. Tool Inspect still
focuses the matching trace node (unchanged A21 mechanics).

## C9 — Terminal state refinement (§16.2)
Play-by-play control shows `Run completed · N steps · MM:SS elapsed` plus
`Rewind to step` (step picker → scrolls the stream to that step header) and
`Export record` (the existing `export` command). Disabled controls stay small;
no popover confirmation (unchanged A18).

## C10 — Roster dedup (§16.3)
The completed state line is `Completed · 3 speeches`; the separate speech
count chip is hidden in terminal state so counts never appear twice.

## C11 — Stream header (§18)
`Committee stream` title, moment count (`N moments · chronological`), density
control (omniscient), search/jump, `Follow latest: on/off`, historical banner
copy unchanged (A25). "Follow latest" never implies pausing execution.

## C12 — Selection rules unchanged (§23)
Bundle / spinner / tool clicks → activity trace; public cards → related trace
in omniscient (speech/motion) else the public-event detail; delegate identity
→ delegate inspector. Chair procedure cards are not clickable (no trace/event
detail exists for them) — matches §14.1 only for events that have content.

## C13 — What was dropped
- `.stream-sub` bands, `.stream-ambient` rows, `selectGroupedStepEvents`,
  `StepGroupVm`, `countStepGroupRows`, `flattenGroups` (corrective §11/§30-34
  row model) — replaced by the moments model. Trace tree, historical cursor,
  Public View gating, responsive overlay/rail behavior are unchanged.
- Individual tool calls as default top-level rows (§25 prohibitions).

## C14 — Public View removed (v6.1 follow-up)
Per user iteration (2026-08-05): the Public View / Omniscient Debug toggle is
deleted; the workspace is always omniscient. Removed: `AppHeader` segmented
control, `App.tsx` `omniscient` state/`toggleMode`/Public View effect, the
`/transcript` client query (events query is always `/events`),
`selectVisibleStreamEvents`, the `omniscient` parameter of
`buildCommitteeMoments` (private content always derived), density gating and
Public View branches in `CommitteeStream`, the `.workspace-grid--public` grid
collapse, CommandPalette Visibility entries, `DiagnosticsPanel` private-gating
empty states, and `tests/e2e/public-view.spec.ts`. Kept: the
`/api/v1/runs/:id/transcript` API route (read-only public probe still used by
e2e helpers) and the public-event inspector (public cards without a related
activity, e.g. `vote.cast`, still open `PublicEventInspector`).

**Reaffirmed (corrective revision 2026-08-07):** the later application-workspace
revision (ui-revamp Stage 3) accidentally re-introduced a switchable
Operator/Public split; that regression was removed again. This decision is
stable: the web application is an operator-only console; public/spectator
behavior is a backend security/export concern, never a frontend mode. Any
future UI document claiming a Public View mode is superseded by C14.

**Refined (post-remediation corrective revision 2026-08-10):** the backend
committee-public projection is an explicit HTTP contract. Routes classified
`public_record` in `apps/api/src/route-security.ts` (public transcript,
public stream + audience-bound public tickets, public-scope documents,
motions, roster, public exports, run metadata subset) resolve anonymous
callers to a limited spectator principal. The spectator is an authorization
concept with no operator/delegate authority and no mutation or diagnostics
access; every other route still rejects anonymous callers. This does not
reintroduce a UI mode.
