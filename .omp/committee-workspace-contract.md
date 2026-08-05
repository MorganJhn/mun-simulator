# Committee Workspace — implementation contract (spec: mun-agent-harness-ui-v2-implementation-spec.md)

Status: authoritative adjustments for the coding agent. The spec was drafted by
GPT Sol from discussions + the v3 UI report, without codebase access. Every
line below maps a spec requirement to the actual engine/API and records what
was adjusted, added, or dropped. Spec sections are cited.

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
