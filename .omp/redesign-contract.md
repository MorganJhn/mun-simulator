# MUN Agent Harness — UI Redesign Contract (Sol directive implementation)

Single source of truth for the rebuild. Supersedes all prior web UI work. Engine/API contracts are unchanged.

## 1. Workspace information architecture

- Routes: `runs`, `workspace`, `settings` (page-level, via hash as today).
- Workspace has exactly **four destinations**: `committee | delegates | transcript | diagnostics`.
- Diagnostics has local children: `state | context | calls | integrity` (local Tabs, not routes).
- **Overview is deleted.** No trace-as-stage. No top-level State/Context/Calls tabs.
- Assertions: only the 4 nav buttons exist in the workspace strip; Overview/Stage never render.

## 2. Shell (App.tsx owns these)

```
app-shell (grid rows 56px 44px minmax(0,1fr) 64px; height 100dvh)
├─ AppHeader           56px: [brand ≤132] [Runs][Workspace] | center committee 2-line | right: status·mode badge · visibility seg · palette icon · More menu
├─ WorkspaceStrip      44px: left 4 text-tabs (2px underline active); right: phase·clock · "Step n of N · Live|Historical" · alert summary (click→diagnostics)
├─ main.ws-main        grid: [activity rail?] [destination]
│    activity pinned on committee by default; hidden by default elsewhere; overlay via SideSheet when not pinned
│    destination renders Committee | Delegates | Transcript | Diagnostics
└─ CommandBar          64px: left [Back][Forward][Return live]; center position/feedback; right execution [Advance event][Run to pause][Pause]/[Export]
```

- Shell rows are FIXED; every inner region scrolls internally. No double vertical scrollbar.
- Historical mode is global state in App: `historicalStep: number | undefined`, `live`, `displayedStep`, `selectedStep`. All four destinations receive and render it. `selectStep(step)` sets historical (never a command). `setHistoricalStep(undefined)` = Return live.
- Activity visibility policy per destination (persisted `mun-harness:activity-<dest>`): committee→pinned default; delegates/transcript/diagnostics→hidden default. Below 1180px, "pinned" renders as overlay SideSheet. A global "Activity" toggle (icon + `a` key) opens the overlay when hidden.
- Execution controls disabled when `!live`, with an accessible tooltip stating why.
- Keyboard (App level): Ctrl+K palette; Escape closes palette→activity overlay→sheets→clear errors; `a` toggle activity overlay; space/shift+enter/p advance/run-to-pause/pause (live only); `i` → committee (removed inspector shortcut semantics).
- Live region & toast kept (polyglot). Z-index stack: skip 300 / modal-backdrop 280 / toast 270 / cmd-error 260 / menu 250 / tip 240 / code-sheet 230 / side-sheet 220 draw-scrim 215 / activity overlay 200 + scrim 195.

## 3. Design tokens (styles.css `:root`)

Adopt directive §6.2 verbatim where given; keep names exact so all area CSS composes:

```css
--canvas:#f5f7fa; --surface:#ffffff; --surface-subtle:#f0f3f7; --surface-selected:#eaf1ff; --surface-hover:#f7f9fc;
--text-primary:#111827; --text-secondary:#526071; --text-tertiary:#7b8797; --text-disabled:#a2acb9;
--border-subtle:#e2e7ee; --border-default:#d4dbe5; --border-strong:#b9c3d0;
--accent:#245fd1; --accent-hover:#1f50b2; --accent-soft:#e9f0ff; --accent-focus:#7aa4ff;
--success:#18794e; --success-soft:#eaf7f0; --warning:#946200; --warning-soft:#fff4d6;
--danger:#b42318; --danger-soft:#ffebe9; --info:#2f6fed; --info-soft:#eaf1ff;
--debug:#7a5200; --debug-soft:#fff4d6; --scrim:rgba(17,24,39,.46);
```

Plus: `--font-sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;`
`--font-mono: "SFMono-Regular", Consolas, "Liberation Mono", monospace;`
Radii `--r-s:[6px] --r-m:[8px] --r-l:[12px]`; shadows only for overlays. Type scale via `--fs-*`: label 12/17, body 14/20, reading 15.5/25, section 18/24, page 24/30, display 28/34. Spacing 4px base: 4 8 12 16 20 24 32 40 48 64. Durations 130/170/200ms.

## 4. Shared primitives — `src/components/primitives.tsx` (component grammar)

All destinations MUST compose these; never redefine metrics in area CSS. Exact exports:

- `StatusTone = 'neutral'|'active'|'success'|'warning'|'danger'|'debug'`
- `StatusIndicator({tone,label,detail?,compact?})` → `● label` (dot+text; filled badge only via `fill` prop default off)
- `Badge({kind:'provider'|'mock'|'public'|'debug', tone?})`
- `Section({title?,description?,trailing?,children})` (no border box by default)
- `Surface({className?,children})` (bounded block: light border + white bg)
- `DefinitionList({items, variant?'standard'|'compact', columns?:1|2})`; `DefItem={term,detail,mono?,copy?,wide?}`. Dividers between groups, not every row. copy → copy button.
- `DataTable({columns,rows,rowKey,onRowClick?,selectedKey?,empty?,dense?,stickyHeader?})`; `TableColumn<T>={key,header,render,sortValue?,align?,width?,priority?}` (priority for responsive hide). Rows ≥52px (dense 44).
- `Metric({label,value,tone?})` (inline only; max 4 per group)
- `SegmentedControl({options,value,onChange,ariaLabel})`
- `Tabs({tabs,active,onChange,ariaLabel})` (local sibling-content tabs; active underline)
- `Toolbar({children,right?})`
- `EmptyState({icon?,title,text?,action?})` (what's absent / expected? / next step)
- `PageHeader({eyebrow?,title,description?,actions?})` (Runs & Settings only)
- `SideSheet({open,onClose,title,subtitle?,width?,minWidth?,maxWidth?,footer?,children,scrollRef?})` — scrim, focus trap, Escape, focus restore, scroll lock, sticky header/footer, width variants.
- `Dialog({open,onClose,label,width?,children})` (palette, confirmations)
- `CodeViewer({open,onClose,title,kind?,value,titleRef?})` — side sheet (default 840, range 720-960); line numbers, syntax highlight (JSON only), wrap, copy, download, search; empty state text.
- `UtilizationBar({pct,ceiling?,level,exact?,showThresholds=true})` — bar with 70/80/90 tick marks, exact/estimated labels.
- `VirtualList({rows,rowHeight,overscan?,renderRow,empty?})` — fixed-row-height virtualization (used by Calls and DataTable-backed long lists).
- Keep: `Tip`, `Menu` (`MenuItem`), `SkeletonRows`, `CloseButton`, `StatusDot` (internal), `ContextMeter` → replaced by `UtilizationBar`; `DefRows` → replaced by `DefinitionList` (delete old).

## 5. `src/present.ts` — view models + label maps (centralized)

- `EVENT_LABELS: Record<string,string>` — union of ActivityRail + TranscriptPanel keys PLUS directive §21.3 names (speech.delivered→Speech delivered, chair.speaker_recognized→Speaker recognized, chair.speech_cutoff→Speech cutoff, listener_batch.completed→Listener batch completed, chair.caucus_closed→Caucus closed, motion.submitted→Motion submitted, chair.ballot_opened→Ballot opened, vote.cast→Vote cast, run.completed→Run completed). Raw keys never primary text.
- `REASON_LABELS` (preparation_research→Research preparation, motion_intent→Motion proposal, floor_intent→Floor request, listen_to_utterance→Listen to speech, …) exported from prior code.
- `eventLabel(type)`, `humanReason(reason)`, `actorLabel(actorId)`.
- `statusTone(status): StatusTone` for run/delegate/invocation statuses (completed→success, failed→danger, running/pausing→active, paused→neutral, created→neutral, warning/compact→warning, hard_stop→danger).
- `phaseLabel(phase)`, `title()` re-export from lib, `configLabel(mode)`.
- `renderMarkdown(source): ReactElement | null` — SAFE by construction (never uses dangerouslySetInnerHTML). Subset: `#/##/###` headings, `-/*` and `1.` lists, `**bold**`, `*italic*`, `` `code` ``, blockquote `>`, line breaks. All other text plain.
- `RunSummaryViewModel`/`ActivityItemViewModel` (directive §22.3) as types in present.ts.

## 6. File ownership (parallel-safe)

Area CSS lives in `src/styles/` and each file is imported ONLY by its owner component. Base `src/styles.css` imported by main.tsx. NO concurrent edits to styles.css or base primitives after this plan kicks off — agents add only their own area CSS + component tsx.

| File | Owner | Content |
|---|---|---|
| `types.ts` | main | add `WorkspaceDest`, `DiagTab`, `ActivityState`; remove `InspectorTab` |
| `present.ts` | main | all label maps / VMs / renderMarkdown |
| `primitives.tsx` | main | shared grammar (§4) |
| `styles.css` | main | tokens + reset + base + ALL primitives + app-header + strip + command bar + palette + side sheet/dialog/codeviewer + activity rail + responsive baseline |
| `App.tsx` | main | shell wiring |
| `AppHeader.tsx` | main | 56px header per §5.1 |
| `WorkspaceStrip.tsx` (new) | main | 44px strip per §5.2 |
| `CommandBar.tsx` | main | 64px rebuild |
| `CommandPalette.tsx` | main | 600px grouped rebuild |
| `ActivityRail.tsx` | main | row grammar rebuild (64px min rows, group headers, filters+search, windowing) + overlay variants |
| `CommitteePanel.tsx` (new; deletes StagePanel) | AGENT CO | phase-aware surface per §8, selected-event composition (§8.5), evidence row (§8.6), completion summary |
| `DelegatesPanel.tsx` (new) | AGENT DE | roster/detail per §11 + memory rendered/raw §11.5 |
| `TranscriptDestination.tsx` (new; deletes TranscriptPanel) | AGENT TR | re-typeset authoritative record §10 + search/follow/copy |
| `DiagnosticsPanel.tsx` (new) | AGENT DI | State/Context/Calls/Integrity per §12; calls master-detail §12.5; CodeViewer wiring §13 |
| `RunsPage.tsx` + `RunDetailsSheet.tsx`(new) | AGENT RN | §15 registry + 520 SideSheet |
| `CreateRunSheet.tsx` | AGENT RN | §15.6 → SideSheet 600 |
| `SettingsPage.tsx` | AGENT ST | §16 nav+form+sticky savebar |
| `styles/committee.css` | AGENT CO | Committee + evidence classes |
| `styles/delegates.css` | AGENT DE | roster/detail + memory + rendered doc |
| `styles/transcript.css` | AGENT TR | transcript typography |
| `styles/diagnostics.css` | AGENT DI | state/context/calls/integrity + call detail + threshold bars |
| `styles/runs.css` | AGENT RN | runs page + run details + create sheet |
| `styles/settings.css` | AGENT ST | settings layout |
| `tests/e2e/workspace.spec.ts` | AGENT DI diag + main reconcile | update selectors/assertions to 4 destinations |

Each agent: ONE component file + ONE css file + git mv deletes where noted. Do not modify main-owned files.

## 7. Cross-cutting rules for every agent

- TS strict; `.js` import extensions for TS imports; no-lint-clean required; do not run e2e.
- No interface text <11px; body ≥14px; transcript/memory reading 15-16px.
- Status via `StatusIndicator` only. Raw keys/mono only for identifiers/payloads. Copyable ids via DefinitionList `copy`.
- Exact vs estimated data labelled (`estimated` estimates); context ceiling 300,000 for the default provider (derive pct from `ContextReading.estimatedTokens / ceiling`; show exact + pct; thresholds 70/80/90 rendered in every UtilizationBar).
- No fake progress, no invented cognition (`thinking` etc.), no puzzle cards; sparse → intrinsic sections, never blank canvas.
- `No provider invocation for this step. The selected event was resolved by deterministic procedure.` style empty states (EmptyState 3-part).
- Print exact engine facts. `activeRun.status` is the single status authority; `phase` in one owner (strip+Committee, mirror in Diagnostics>State).
- No horizontal page scroll; internal regions scroll.
- Reduced-motion respected; focus rings visible; modal focus trap for SideSheet/Dialog/CodeViewer.

## 8. Per-destination acceptance (condensed)

- **Committee:** always shows procedural meaning — phase-aware headline/support/actions regardless of calls; latest public excerpt; selected-event composition (title, actor/step/time/visibility, plain-language result, related transcript entry, state delta, related calls/tools count, raw key secondary); completion = totals + actions + final public entry; empty = full EmptyState + "Create a run" when no run.
- **Delegates:** two-pane ≥900 (roster 300-340 + detail); roster row = seat/country/status/one activity line/warning icon; detail tabs Overview/Memory/Context/Calls; memory docs rendered/raw segmented with size metadata + copy + 720-840px read width; notebook empty → "Conference notebook is empty …"; Public View hides private research/notebook/context/calls (parent hides props).
- **Transcript:** header with count + search/times/annotations/follow/copy; entries: seq 44-56 / actor·type 150-180 / content max-read 860 / time 88-104 columns; speech full text 15-16px 1.6 lh; compact procedural repeats (absent/recognition); annotations; selection sync with Activity via parent; historical marker on selected step.
- **Diagnostics:** local Tabs State|Context|Calls|Integrity; State = grouped DefinitionLists (Run/Procedure/Active motion/Speaker/Selection/Warnings) + `Open raw state` → CodeViewer + (historical) Delta section; Context = summary inline metrics + table (delegate/tokens/util%/threshold/session gen/compactions/count quality/last updated; sort util desc; warn tone rows) + compaction history; Calls = toolbar filters (delegate/reason/status/step/has-tools/error text) + virtualized master list (status·delegate·reason·step·time·msgs·tools·tokens) + persistent detail (Summary/Messages/Tools/Raw tabs, CodeViewer for raw/tool args); Integrity = overall status + checks + exports + last audit + actions.
- **Runs:** PageHeader + 1120-1280 width container; toolbar search/status/mode/scenario/sort(updated desc default)/clear; table sticky header 52-56px rows; run cell display name + short id + roster size; actions = primary Open/Resume + overflow (Details/Export); run details → 520 SideSheet grouped; states: loading skeleton, empty registry, no-results, error+retry.
- **Create run:** SideSheet 600; sections Scenario(select+preview)/Execution mode(radio: mock/provider, conditional fields)/Mock behavior/Provider config(with inherited defaults note + link not detached)/Seed(generate+validate)/Limits(advanced collapsed)/Validation checklist; sticky footer with validation state; Create disabled only when invalid.
- **Settings:** PageHeader + 216 nav + 720-880 form; Provider section = connection status + fields + Test connection + result (provider warning at top of this section); Simulation limits two-col grid with units/ranges/helper; Runtime read-only surface; sticky unsaved-changes bar (Dirty/Discard/Save defaults); "changes apply to new runs only".

## 9. Responsive

- ≥1600: committee activity pinned; runs/settings max-width; calls side-by-side.
- 1280-1599: activity 276-296 (still pinned committee), inspector/overlay mode for activity when hidden.
- 900-1279: activity = overlay (overlay if opened); calls (& delegates) can stay split at upper end.
- 720-899: single column; activity ≤88vw; calls/delegates drill-in; command bar compact but Pause kept.
- <720: activity full-screen sheets; strip nav scrolls or collapses; two-row command bar max 112px if needed; Runs list; sheets full screen.
- Height <760: internal scroll only; never hide command bar.
- 200% zoom: no overlap; sheets stay in viewport.

## 10. Verification gates

- `pnpm typecheck` + `pnpm lint` clean (with PATH=/opt/node-v22.17.0-linux-x64/bin prepended).
- Browser: 1920, 1440, 1100 — all four destinations render; historical disables execution with reason; activity pinned/overlay; calls master-detail; delegates split; palette groups; CodeViewer opens.
- Update `tests/e2e/workspace.spec.ts` to 4 destinations; run `pnpm test:e2e` once.
- Do not run vitest/e2e for intermediate patches; only the final gate.
