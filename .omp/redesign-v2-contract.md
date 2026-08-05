# Sol UI Rebuild v2 — Cross-Agent Contract

Directive: `C:\Users\morga\Downloads\mun-harness-ui-instructions(1).md` (2138 lines), the SOLE UI authority for this iteration. Read the directive sections cited below before editing your area.

Repository: `/projects/mun-simulator`. Run commands with `export PATH=/opt/node-v22.17.0-linux-x64/bin:$PATH` first.
NO e2e/vitest runs for UI patches. Typecheck owns your errors: `pnpm typecheck 2>&1 | grep <your-file>`.

## Lead-owned files (DO NOT EDIT)
`apps/web/src/styles.css`, `apps/web/src/components/primitives.tsx`, `apps/web/src/present.tsx`, `apps/web/src/App.tsx`, `apps/web/src/AppHeader.tsx`, `apps/web/src/WorkspaceBar.tsx`, `apps/web/src/CommandDock.tsx`, `apps/web/src/CommandPalette.tsx`, `apps/web/src/ActivityRail.tsx`, `apps/web/src/types.ts`, `apps/web/src/lib.ts`, `apps/web/src/main.tsx`.

## Your file(s)
- AgentCO: `apps/web/src/components/CommitteePanel.tsx` + `apps/web/src/styles/committee.css`
- AgentDE: `apps/web/src/components/DelegatesPanel.tsx` + `apps/web/src/styles/delegates.css`
- AgentTR: `apps/web/src/components/TranscriptDestination.tsx` + `apps/web/src/styles/transcript.css`
- AgentDI: `apps/web/src/components/DiagnosticsPanel.tsx` + `apps/web/src/styles/diagnostics.css`
- AgentRN: `apps/web/src/components/RunsPage.tsx`, `CreateRunSheet.tsx`, `RunDetailsSheet.tsx` + `apps/web/src/styles/runs.css`
- AgentST: `apps/web/src/components/SettingsPage.tsx` + `apps/web/src/styles/settings.css`

Old reference: `git show b0d7edd:apps/web/src/components/<File>.tsx`. Old area CSS at `b0d7edd:apps/web/src/styles/<area>.css`.

## Design tokens (styles.css `:root`, already rewritten)
Directive §4 names are CANONICAL. v1 names are aliases mapped centrally — both work in CSS:
- Surfaces: `--bg-app #eef1f4` (was --canvas), `--bg-canvas #f6f7f9`, `--surface #fff`, `--surface-subtle #f8f9fb`, `--surface-selected #edf4fc`, `--surface-history #f4f1fb`, `--surface-hover #f1f3f6` (alias).
- Text: `--text #171b22` (alias --text-primary), `--text-secondary #47515e`, `--text-muted #707b89` (alias --text-tertiary), `--text-disabled #9aa3af`, `--text-inverse #fff`.
- Lines: `--line #d8dde5` (alias --border-default), `--line-strong #b8c1cd` (alias --border-strong), `--line-subtle #e8ebef` (alias --border-subtle).
- Accent: `--accent #1f5fa8`, `--accent-hover #174b86`, `--accent-soft #dceafa`, `--accent-pressed #123d69`, `--accent-focus #7aa4ff` (focus ring).
- Status: `--success #147a57` + soft, `--warning #8a6200` + soft, `--danger #b42318` + soft, `--history #674ba4` + `--history-soft #efeafb`, `--info #2f6fed` + soft (running/active), `--debug`→alias of `--history`.
- `--scrim rgba(20,25,33,0.28)`, `--shadow-overlay 0 14px 34px rgba(20,25,33,0.18)` (alias --shadow-sheet/--shadow-menu).
- Radii: `--r-panel 2px`, `--r-s 4px` (controls), `--r-m 6px` (overlays; alias --r-l).
- Type: `--font-sans "IBM Plex Sans","Segoe UI",system-ui,...` (NO network font), `--font-mono "IBM Plex Mono","SFMono-Regular",Consolas,monospace`.
  `--fs-page 24px/30 650`, `--fs-display 28px/34 650` (Committee only), `--fs-section 18px/24 650`, `--fs-subsection 14px/20 650`, `--fs-body 13px/19 400`, `--fs-row 12.5px/17 400` (tables/lists/meta), `--fs-label 11px/15 600`, `--fs-mono 11.5px/17 400`. Never below 11px. No 700 weight for ordinary labels.
- Spacing `--sp-1..16` (alias `--space-*`). Geometry: `--header-h 52px`, `--strip-h 40px`, `--cmdbar-h 48px`, `--rail-w 304px`, `--ctrl-h 32px`, `--ctrl-h-sm 28px`, `--field-h 34px`, `--row-h 44px`, `--row-h-lg 58px`.
- Motion: `--dur-fast 100ms`, `--dur-med 150ms`, `--dur-sheet 150ms` ease-out.

## Shared components (primitives.tsx, already rebuilt — READ it before use)
`StatusIndicator{tone,label,detail}` (6px dot, no pill; pill variant `pill` only inline), `Badge{kind,tone,children}` (subtle bg, NO outline — used only for Provider/Mock mode tags), `Section{title?,description?,trailing?,children}` (18px title), `SectionHeader{title,detail?,trailing?}` (14px semibold, 12px bottom margin, NO card), `Surface{className?,children}` (white, 1px --line border, 2px radius, 16px padding, no shadow), `PageHeader{eyebrow?,title,description?,actions?}`, `DefinitionList{items,columns?}` (160px label col, rows 36px min, border-bottom --line-subtle; `DefItem={term,detail,mono?,copy?,wide?}`), `Metric{label,value,tone?}`, `SegmentedControl{options,value,onChange,ariaLabel}` (30px, one outer border, selected = white + stronger text), `Tabs{tabs,active,onChange,ariaLabel}` (underline style), `Toolbar{children,right?}` (40px), `EmptyState{icon?,title,text?,action?}` (top-third alignment, ≤360px), `SkeletonRows{rows?,narrow?}`, `InlineNotice{tone?,icon?,title,children?}` (in-flow, max 2 lines, NO toast), `Menu{label,items,align?,icon?}`, `Tip{label,down?,align?,children?}`, `CloseButton`, `UtilizationBar{pct,level,ceilingLabel?,max?}` (4px bar), `VirtualList`, `SideSheet{open,onClose,title,subtitle?,width?,maxWidth?,footer?,children}` (52px header; border-left; footer only when it has actions), `Dialog{open,onClose,label,width?,className?,children}`, `DataTable` (see below), `CodeViewer{open,onClose,title,kind?,value}` (860px ≥1200 / full-screen below; toolbar: search+count+prev/next, Wrap w/ text label, Rendered/Raw segmented, Copy, Download, Close; footer "chars · JSON · UTF-8"; class `.code-sheet`).

### DataTable<T>
Props: `{ columns: TableColumn<T>[]; rows: T[]; rowKey: (row)=>string; onRowClick?: (row)=>void; selectedKey?: string|undefined; empty?: ReactNode; rowClassName?: (row)=>string|undefined; dense?: boolean; className?: string }`.
`TableColumn<T> = { key; header: ReactNode; render: (row)=>ReactNode; width: string (CSS grid track, e.g. "96px" | "minmax(220px,1.4fr)"); align?: 'left'|'right'; hide?: 'md'|'lg' (hide <1200 / <1440) }`.
Renders: white surface, 1px --line border, sticky header (--surface-subtle fill, 11px semibold labels), 44px rows (36px when dense), row separators no zebra, selected row `--surface-selected` + 2px left accent rule (`.is-selected`), hover neutral fill, numeric cells `.aligned-right` tabular. Grid-based: wrapper `.data-table` (display:grid; grid-template-columns from column widths; overflow-x auto when narrow; page must never overflow).

## Shell facts (App.tsx, already rewritten — READ it for exact prop values)
- Breakpoints: WIDE ≥1440 (rail pinned only here), MEDIUM 1200-1439 (rail = 344 overlay; Calls detail = 620 side sheet), COMPACT 960-1199 (compact Run control in header; single-column content; 344 overlay), <960 reduced desktop (sheets full-screen).
- Rail pinned only when `dest==='committee' && activityState.committee==='pinned' && wide`. No rail gutter below 1440.
- Command dock: paused live → `Advance event` (btn--primary) + `Run to pause` (btn); running/pausing → `Pause` (btn--primary) only; historical → plain text `Execution unavailable while viewing history` (NO buttons); completed → EMPTY right zone (page header owns actions); failed → `Resume` (primary) + `Open diagnostics` (btn). Never two primary buttons.
- App header: brand(152) nav(142) identity(flex) status · mode tag · visibility segmented · palette trigger · More (text+chevron). Compact: brand mark+MUN, identity ≤280px, Run control popover (status dot+text; popover = status, mode, Public View, Omniscient Debug), palette + More kept.
- Workspace bar (40px): left 4 tabs; right: Activity toggle (only when not pinned), phase · clock(≥1200 only) · `Step n of N · Live` / `Historical · Step n of N` (historical position chip: --history text on --history-soft bg). No completed/paused repeat here.
- Mode change: brief toast ≤4s only.
- Keyboard: Ctrl+K palette, Space advance (paused live), Shift+Enter run-to-pause, P pause (running), a = activity toggle (not in inputs), i = committee, Escape closes topmost overlay.

## Panel prop contracts (EXACT — read App.tsx, do not invent props)
- `CommitteePanel`: `{ run?, state?, delegates, events, invocations, selectedStep?, historicalStep?, live, displayedStep, latestStep, omniscient, pending?, onReadInTranscript(eventId), onOpenEvent(step), onOpenRunDetails(), onViewTranscript(), onExport(), onInspectCalls(), onInspectState(), onCreateRun() }`
- `DelegatesPanel`: `{ delegates, selectedId?, onSelect(id), run?, state?, invocations, delegateDebug?, context, omniscient, onInspectCalls(id), onOpenTranscript(step?) }`
- `TranscriptDestination`: `{ events, delegates, showTimes, showAnnotations, autoFollow, live, selectedStep?, onSelectStep(step), onShowTimes, onShowAnnotations, onAutoFollow, onJumpLatest }`
- `DiagnosticsPanel`: `{ tab, onTab, run?, state?, delegates, context, invocations, traces, calls, toolCalls, events, steps, historicalStep?, selectedStep?, live, displayedStep, omniscient, onStep(step), onSelectDelegate(id) }`
- `RunsPage`: `{ runs, runsLoading, scenarios, onCreate(), onOpen(run), onResume(run), onExport(run), onSettings() }` (unchanged)
- `CreateRunSheet`: `{ open, onClose, scenarios, scenarioId, seed, mode, mockProfile, draft, providerReady?, runtime?, pending?, error?, onScenario, onSeed, onMode, onMockProfile, onCreate, onSettings }` (unchanged)
- `RunDetailsSheet`: `{ open, run, onClose, onOpen(run), onResume(run), onExport(run) }` (520px; App renders it at root for Committee "Open run summary" too)
- `SettingsPage`: `{ settings?, draft, dirty, notice?, probeResult?, pending?, onProvider(name: keyof ProviderConfig, value: string|number), onLimit(name: keyof Limits, value: number), onSave, onReset, onProbe() }` — `dirty` is computed in App (draft vs baseline).

## Area requirements (read the full directive sections; highlights)
### AgentCO — Committee (§9) — highest priority
Eyebrow: LIVE / PAUSED / COMPLETE / FAILED / HISTORICAL RECORD. Headline = procedural phase or outcome (≤28px, ≤720px wide; NEVER "The run is ready for the next observer command"). One-line factual summary. Page actions belong HERE, not the dock.
- COMPLETE: `[Final public record 2fr | Run facts 1fr]` + `[Delegate outcome table full]`. Final record: latest public entry as flat record (title/actor/content/step); if final entry system-only and a prior meaningful public entry exists show both. Run facts DefinitionList: Status/Phase/Final step/Elapsed time/Execution mode/Unresolved errors. Outcome table: Seat/Delegate/Status/Speeches/(Calls, Context state only when omniscient). Actions: Open run summary (onOpenRunDetails), View transcript, Export trace.
- PAUSED: headline = phase ("Motions ordered"); summary `Paused after committed step 13`; right-side `Step 13 of 13`. `[Latest public record 2fr | Run facts 1fr]` + `[Current-step events full width]` — ALL events of the committed step as compact table (Actor/Event/Summary/Visibility/Artifacts). "Open step 13" tertiary aligned with section title. Run facts: Status/Phase/Committed step/Execution mode/Visibility mode/Last updated. Dock has Advance event + Run to pause; NO Pause anywhere here.
- ACTIVE LIVE (non-paused, non-completed): `[Current procedure 2fr | Run facts 1fr]` + `[Delegate state or active ballot/motion full]`. Only relevant fields; no empty placeholder panels.
- HISTORICAL: record-document layout. Header: `HISTORICAL RECORD` / event title / `Resolved at step 12 of 13` / Export trace if valid. Body: (1) event metadata DefinitionList in 4-col grid (border top+bottom, label above value, ≥1200) (2) Result (bordered block only when multi-line) (3) Public transcript entry section (4) State delta table Field/Before/After (5) Evidence. Use `.event-metadata` class for the grid.
- No provider-call data anywhere on Committee.

### AgentDE — Delegates (§10, §15)
- ≥1200: `.delegates-layout { grid-template-columns: 240px minmax(0,1fr) }`, roster right border, detail 24px padding. <1200: roster becomes 280px overlay or compact selector (never <220px).
- Roster: filter 32px; rows min 64px; seat col 28px; name+status; secondary line speeches (calls ONLY omniscient); selected = accent left rule + fill; no country color-coding.
- Header: `China [status]` right `Seat 01`; flat metric strip separated by vertical rules. Omniscient: Speeches/Calls/Context tokens/Utilization. Public View: Speeches/Public actions/Status — NO calls/context/utilization values at all.
- Tabs: Omniscient Overview/Memory/Context/Calls; Public View Overview ONLY (remove hidden tabs entirely, no disabled tabs).
- Memory: reading col ≤780px, body 13.5px/21px, sentence-case headings, Rendered/Raw segmented, Copy tertiary, code-point count + revision in section header mono, Raw opens CodeViewer (NOT a textarea swap).
- Public View: ONE inline notice under the delegate header (`Public View — Private memory, context telemetry, and provider calls are not loaded in this mode.`), then public Overview. NO dark toast, NO large hidden-content card. Never claim data hidden while showing it.

### AgentTR — Transcript (§11)
- Header `Transcript · N public entries · chronological`. Toolbar order: search (260px min), Times, Annotations, Follow (live) / Jump to latest (historical), More.
- Rows: `.transcript-row { grid: 44px 132px minmax(0,760px); gap 16px; padding 14px 0; border-bottom --line-subtle }` — index mono muted, actor semibold, content ≤760px. NOT cards. Content: 1. title semibold 2. body 3. annotation/status 4. step/time. 2px left rule only for motions/speeches/selection/warnings.
- Historical: cursor entry `--surface-history` + 2px `--history` left rule; future entries 48% opacity + `Future` label; no full-width banner.
- Follow: stateful toggle; manual upward scroll disables it and shows small `Jump to latest` bottom-right of the region.

### AgentDI — Diagnostics (§12) — highest priority
Local tabs: underline only, inside content region (no cards/segmented).
- STATE: status strip (5 compact fields, vertical rules: Status/Operational state/Committed step/Execution mode/Warnings) full width; then `[Run state 0.9fr | Procedure 1.6fr]`, `[Active motion/ballot full]`, `[Speaker & caucus 1fr | Deterministic selection 1fr]`, `[Warnings & failures full, only when non-empty]`. Panels: white/1px/16px padding/2px radius/min-width 320px; NO equal-width cards; procedure value column ≥420px at ≥1280; topic long text wraps normally ≤72 chars. Stacks to one column <1280.
- CONTEXT: summary strip (Highest utilization/Warnings/Compactions/Reading coverage `82 / 82 readings`); table columns Delegate | Tokens(110 right) | Utilization(≥210) | Threshold state(120) | Session generation(110) | Compactions(90) | Count quality(112) | Last updated(116). Utilization cell: line1 token fraction + pct, line2 120px×4px bar. Threshold: Normal neutral dot / Watch≥70 warning / Compact≥80 orange / Hard stop≥90 danger; legend below (≤2 lines). Coverage as `82 / 82 readings`.
- CALLS: full rebuild. ≥1440 master-detail `minmax(520px,42%) minmax(0,1fr)`, height calc(100vh - shell heights). 1200-1439: full-width list + 620px detail sheet. Filters ≤80px: delegate(140)/reason(180)/status(120)/search(220 min) row 1; has-tools checkbox + clear + count row 2.
  Row (mandatory 2-line): `.call-row__primary { grid: 10px minmax(110px,0.8fr) minmax(150px,1.2fr) 88px; gap 8 }` — status dot, delegate, reason, time right; `.call-row__secondary { flex; gap 14; margin-left 18; mono 11px; nowrap }` — `Step 37 · 2 messages · 1 tool · 8,852 in / 143 out · 8,704 cached`. min-height 58px, padding 8px 10px. NEVER concatenate (no `validatedFrance`, no `United StatesListen to speech`). Selected fill + 2px accent rule; hover neutral.
  Detail: header `France · Listen to speech · Step 37 [Close]`; tabs Summary/Messages/Tools/Raw. Summary = DefinitionList (Invocation ID, Status, Reason, Stage, Phase, Model, Finish reason, Created, Tokens, Context estimate, Related step, Validation, Message count, Tool count). Messages: role+timestamp+content; system neutral bg; assistant/tool 2px semantic left rule; collapse after 20 lines `Show full message`. Tools: one section per tool call (name/status/args summary/result summary; args+results open CodeViewer). Raw: provider request ID/response ID/model/adapter/finish reason/prompt template/continuation/opportunity/allowed tools; `Raw payloads`: EXACTLY ONE `Open request` + ONE `Open response` when payload exists; `Not recorded` plain text when missing — no duplicate disabled rows.
- CODEVIEWER: already rebuilt in primitives (shared) — use it everywhere.
- INTEGRITY: status line `[dot] Healthy · 11 of 11 checks passing · Last audit …`; checks table Check/Result/Details (36px rows, result = dot+text, details column with counts); EXPORT ARTIFACTS separate section below (Artifact/Updated/Hash/Action, mono paths, copy controls) — never mixed into checks.

### AgentRN — Runs (§8)
- Registry: content ≤1180px, LEFT-aligned. PageHeader + `Create run` (ONLY primary on page). Filter toolbar 20px below heading: Search(240 min)/Status(130)/Mode(120)/Scenario(160)/Sort(160)/Clear filters (only when dirty) — accessible labels, no placeholder-only. Table 12px below: columns Run(minmax(220,1.4fr))/Status(96)/Phase(minmax(140,1fr))/Mode·model(minmax(180,1.1fr))/Step(64)/Updated(132)/Integrity(104)/Action(104)/More(36). Run cell: name line1, mono ID + delegate count line2 (truncate-middle ID + tooltip). Status dot+text. Mode neutral tag + model mono. Integrity OK/Warning/Failed + export count below. Resume/Open = SECONDARY neutral (never blue). Row click → details sheet; button click performs action. More: Details/Copy run ID/Export trace/destructive.
- Details sheet 520: header `Run details` + name 13px semibold + mono ID copy + Close; body sections in order Scenario / Run status / Resolver configuration / Limits and concurrency / Audit and integrity / Recovery state — DefinitionList, NO cards, 24px spacing + 1px top rule except first; footer sticky: Close + ONE primary (Resume or Open workspace), Export trace secondary.
- Create sheet 560: NO numbered section headings (remove "1."/"3."/"5." prefixes). Scenario (select + compact summary panel ≤82px: committee/agenda/delegate count) / Execution mode (radio rows 56px min, radio left, title+one-line desc, selected = 1px accent border + surface-selected) / Mock behavior (same rows, only deterministic mock) / Provider readiness (only provider mode) / Seed (input + helper + validation message directly below) / Limits and advanced (collapsed by default). Footer: validation status left, Cancel + Create run right.

### AgentST — Settings (§13)
- ≥1200 `.settings-layout { grid: 180px minmax(0,760px); gap 28px; max-width 1040px }` LEFT-aligned (no centering). Nav: Provider/Simulation limits/Runtime text links, active left rule, no card.
- Section headings + horizontal rules; 2-col field grids only when each field ≥280px; inputs 34px; units as suffix; helper 11px muted.
- Provider: inline warning notice at top when key unavailable (`Provider key unavailable — Provider runs cannot start until the API process receives the required credential.`), Test connection disabled with tooltip then.
- Save bar: NOT rendered when clean. When `dirty`, sticky bar at bottom of the CONTENT COLUMN (not viewport): `Unsaved changes apply to future runs only.` + Discard (secondary) + Save defaults (primary). After save: bar removed + inline success ≤5s. No disabled bar.

## Verification discipline (directive §18)
- No full e2e until Gate 3/4. No test watch. Inspect only your route in the running browser.
- `pnpm typecheck 2>&1 | grep <file>` for your errors; fix before handing back.
- Keep your area CSS in your file; never touch styles.css or other areas' CSS.
- Old classes you no longer use: delete them from YOUR area CSS only. Shell-level obsolete classes get removed by lead at Phase 6.
