# UI Application Workspace Revision — baseline audit and implementation record

Authoritative spec: `ui-revamp-instruction.md` (2898 lines, parallel UI revision).
Parallel backend remediation: `revision-instruction.md` (runs concurrently in
`/projects/mun-simulator` on `phase-4-substreams`; never touched from this branch).

Worktree: `/tmp/mun-ui` (branch `ui/application-workspace-revision`, starting SHA `2763e7e`).

---

## Corrective revision (2026-08-07) — operator-only console

**Current invariant (C14): the web application is an operator console with
omniscient access. There is no Public View UI, no Operator/Public toggle, and
no user-selectable spectator mode.** `.omp/committee-workspace-contract.md` C14 governs this
decision and supersedes any historical Public View requirement in
`ui-revamp-instruction.md`, `redesign-contract.md`, or `redesign-v2-contract.md`.

Stage 3 below accidentally re-introduced a switchable Operator/Public split
after C14's original removal. That implementation was a **regressed
intermediate** and has been removed by the corrective revision
(`revision(1).md`): `ApiView`, `view`/`onViewChange` props, the header
SegmentedControl, `clearPrivateSelection`, `publicSafeSurface`,
`isPrivateQueryKey`, `.workspace-grid--public`, `.app-header__view`, and the
`InspectorSelection` `substream` variant are gone. A tokenless build now
fails closed at bootstrap (`apps/web/src/main.tsx` operator-config gate)
instead of shipping a public-viewer UI.

Backend public/spectator behavior is a **first-class security contract**:
request principals, `PUBLIC_VISIBILITIES` server-side filtering, public
exports with their privacy allowlist, audience-bound stream tickets, and
substream privacy remain backend contracts, not UI modes. Post-remediation
revision A restored the spectator principal at the HTTP layer — anonymous
callers may read only routes explicitly classified `public_record`
(transcript, stream, public-scope documents, motions, roster, public
exports, run metadata subset), and nothing else. `PublicEventInspector` is
retained.

---

## Stage 1 — Baseline audit (frozen 2026-08-07)

### 1.1 Baseline gate results (starting SHA 2763e7e)

| Gate | Command | Result |
| --- | --- | --- |
| Lint | `pnpm lint` | 0 errors, 0 warnings |
| Typecheck | `npx tsc --noEmit` | pass (13 s) |
| Unit | `npx vitest run` | 219 passed (21 files) |
| Build | `pnpm build` | pass (3.6 s) |
| E2E build | `npx vite build --config apps/web/vite.e2e.config.ts` | pass |

### 1.2 Vite chunk sizes (baseline)

Production build (`apps/web/vite.config.ts`):

| Asset | Size | gzip |
| --- | --- | --- |
| `dist/index.html` | 0.70 kB | 0.40 kB |
| `dist/assets/index-DyUixcAG.css` | 95.30 kB | 16.03 kB |
| `dist/assets/index-Bj0UD2Gf.js` | 479.11 kB | 137.26 kB |

E2E build (`apps/web/vite.e2e.config.ts`): `index-B_4bgtSc.js` 479.15 kB (137.28 gzip),
CSS identical. No lazy chunks exist in the baseline; React Flow is not installed.

### 1.3 Baseline screenshots

Recorded on a mock run (`paros-2024`, `e2e-seed`, advanced 16 steps, phase
`session_execution`, step 16) with the production e2e servers (API 4412, web 4413):

- `.omp/ui-report/baseline/baseline-1920.webp`
- `.omp/ui-report/baseline/baseline-1280.webp`
- `.omp/ui-report/baseline/baseline-960.webp`

Baseline observations (from vision inspection of 1920 shot): three-column
workspace (left rail: play-by-play + Chair "chain controls" accordion + documents
list + roster; center: session header + "Committee stream" with `MomentCard`
cards; right: empty inspector); moment cards nest a header + public cards +
operation bundles + clusters inside one bordered card; dense small typography;
PAUSED/Mock status in the header; the right inspector is mostly unused.

### 1.4 E2E selector map (tests/e2e, classes the suite depends on)

Stream: `.moment-card`, `.stream-step-section[data-step=N]`, `.stream-step`,
`.stream-step__toggle[aria-expanded=…]`, `.stream-bundle` (+ `.is-selected`),
`.stream-tool`, `.stream-motion`, `.stream-motion__text`, `.stream-motion__ruling`,
`.stream-system`, `.stream-slot[tabindex=0]`, `.stream-slot--tool`,
`.stream-historical`, `.stream-historical__text`, `.stream-sub`,
`[data-testid="motion-fields"]`, `.committee-stream__scroll`,
`.stream-bundle .delegate-identity`.

Trace: `.trace-tree`, `.trace-node__row` (+ `.is-focused`), `.trace-node__label`,
`.trace-line--v`, `.trace-preview`.

Workspace: `.workspace-grid`, `.workspace-col--left|center|right`, `.pbp__btn`,
`.pbp__value`, `.header-status`, `.app-header`, `.delegate-row`,
`.delegate-identity`, `.chair-panel__notice--ok`, `.document-inspector`,
`.inspector__eyebrow`, `.inspector__list-row`, `.inspector__list-label`,
`.inspector__list-text`, `.inspector__historic`, `.side-sheet button/input/select`.

The revision keeps these class names where behavior is unchanged, so e2e churn is
limited to selectors that encode removed/renamed UI (bottom substreams panel,
universal moment card).

### 1.5 Current API call map (apps/web/src/App.tsx + components)

v1 (audit/record layer, unfiltered in operator builds):

| Query | Endpoint |
| --- | --- |
| runs | `GET /api/v1/runs` |
| scenarios | `GET /api/v1/scenarios` |
| settings | `GET /api/v1/settings` |
| run | `GET /api/v1/runs/:id` |
| events | `GET /api/v1/runs/:id/events` (server filters to public when view=public) |
| state | `GET /api/v1/runs/:id/state[?stepSeq=N]` (1.5 s poll) |
| steps | `GET /api/v1/runs/:id/steps` |
| delegates | `GET /api/v1/runs/:id/delegates` |
| context | `GET /api/v1/runs/:id/context` |
| invocations | `GET /api/v1/runs/:id/invocations` |
| provider-calls | `GET /api/v1/runs/:id/provider-calls` |
| tool-calls | `GET /api/v1/runs/:id/tool-calls` |
| traces | `GET /api/v1/runs/:id/traces` |
| delegate debug | `GET /api/v1/runs/:id/delegates/:delegateId/debug[?stepSeq=N]` |
| stream-ticket | `POST /api/v1/runs/:id/stream-ticket` (operator only) |
| run commands | `POST /api/v1/runs/:id/commands` (export legacy path) |

v2 (workspace/phase layer):

| Query | Endpoint |
| --- | --- |
| stream | `GET /api/v2/runs/:id/stream?after=&limit=` (paged to 200, loop until hasMore) |
| control | `GET /api/v2/runs/:id/control` (1.5 s poll) |
| chair-capabilities | `GET /api/v2/runs/:id/chair-capabilities` (operator only) |
| documents | `GET /api/v2/runs/:id/documents` (2 s poll) |
| substreams | `GET /api/v2/runs/:id/substreams` (view-filtered) |
| substream detail | `GET /api/v2/runs/:id/substreams/:roomId` (view + X-MUN-Delegate) |
| room messages | `GET /api/v2/runs/:id/substreams/:roomId/messages[?after=&limit=]` |
| room members | `GET /api/v2/runs/:id/substreams/:roomId/members` |
| room actions | `POST /api/v2/runs/:id/substreams/:roomId/actions` (operator + X-MUN-Delegate) |
| room submissions | `POST /api/v2/runs/:id/substreams/:roomId/submissions` (operator + X-MUN-Delegate) |
| activity detail | `GET /api/v2/runs/:id/activities/:activityId` |
| activity trace | `GET /api/v2/runs/:id/activities/:activityId/trace` |
| control actions | `POST /api/v2/runs/:id/control` (play_next/start_auto/pause_after_step/stop_now/resume) |
| chair commands | `POST /api/v2/runs/:id/chair-commands` (via ChairControlPanel) |
| SSE | `GET /api/v2/runs/:id/live[?ticket=]` |

Backend endpoints that will change under remediation (isolate behind adapters):
chair-commands authorization, X-MUN-Delegate resolution → delegate grants,
submissions (principalId removal), controller assignments, participation
windows, COTW/presentation participant identity, exports.

### 1.6 Accessibility behavior to preserve (current)

- Focus-visible rings and keyboard navigation (stream slots `tabindex=0`,
  trace tree arrow navigation, Enter/Space selection).
- Escape closes overlays (inspector, palette, sheets, dialogs).
- Focus restore after menu/sheet/dialog close (useModal onClose ref pattern).
- `aria-live` region for run status; `role=status`/`role=alert` notices.
- `prefers-reduced-motion` support (pulsing dots → static label).
- Skip-to-main link; semantic headings; labels on all form controls.
- Tooltips on hover AND focus (never hover-only for disabled actions — disabled
  buttons carry `title` + visible reason text).

### 1.7 Current workspace architecture (baseline)

```
App (owns queries + SSE patching + run selection + cursor + selection)
├─ AppHeader (Runs | Workspace, status, More menu)
└─ CommitteeWorkspacePage (three-column grid)
   ├─ left: PlayByPlayControlPanel + ChairControlPanel + documents entry + DelegateRoster
   ├─ center: SessionStatusHeader + CommitteeStream (moment cards)
   └─ right (desktop): ActivityTraceInspector | DelegateInspector |
      PublicEventInspector | StepInspector | DocumentInspector | empty
   └─ SubstreamsSection bottom panel (below the workspace, rooms > 0)
Overlays: CreateRunSheet, RunDetailsSheet, CommandPalette, notices
```

---

## Implementation record (filled in per stage)

### Stage 2 — Source-owned primitives (commit `ba21005`)

20 UI primitives under `apps/web/src/components/ui/` (button, input, checkbox,
separator, popover, alert-dialog, command, toast, badge, code-viewer, dialog,
dropdown-menu, empty-state, inline-alert, sheet, skeleton, status, tabs,
tooltip + index). Source-owned; no third-party component library.

### Stage 3 — Workspace shell + public view (commits `22f7d44`, `deb1aa7`)

> **Regressed intermediate (corrective revision):** the Operator/Public split
> built in this stage was removed again per C14. The workspace shell,
> surface router, right inspector host, density control, and
> `CommitteeWorkspacePage` state remain; the Public View branch does not.

Three-column workspace grid (`.workspace-grid`, `.workspace-col--left|center|right`),
surface switch (proceedings | substream lobby/room | documents | document
workspace), right inspector host, density control, `CommitteeWorkspacePage`
state. `CommitteeStream.tsx` and
`SubstreamsSection.tsx` deleted (bottom panel removed).

### Stage 4 — Proceedings revision (complete in `deb1aa7`-era commits)

Flat-row stream model: step header / procedure row / public card / bundle /
tool / ambient / result; `ToolSummaryRow`, `ConcurrentActivityRow`,
`ElapsedTicker`, `StreamSearchJump`, density wiring, `DelegateIdentityLink`,
`FlagAvatar`, `PUBLIC_DETAIL_TYPES`.

### Stage 5 — Trace revision + lazy graph explorer (commit `492084f`)

`ActivityTraceInspector` recursive tree per §11.1/11.2 (sticky header,
default-expanded ancestry, connector gutter, status icons, CodeViewer).
NEW lazy `TraceGraphExplorer`/`TraceGraphLazy` (commit `492084f`): the ONLY
importer of `@xyflow/react@12.11.2`, loaded via `React.lazy` so it never
enters the initial bundle. Top-to-bottom deterministic leaf-slot layout,
auto-fit, min/max zoom, branch collapse with hidden-count badges,
select→detail, running-edge animation gated by `prefers-reduced-motion`,
app-token custom nodes. Bundle split verified: main JS has NO React Flow;
`TraceGraphLazy-*.js` 188.70 kB (61.37 gzip) loads on demand.

### Stage 6 — Phase 1–3 integration (commits `63062ea`, `6c96432`, `663d087`, `22261ae`, `2c56965`)

- §12.2/12.3 Session history: NEW `view-models/sessionHistory.ts` (pure
  `SessionHistoryEntry[]` from committed events), `SessionHistoryPanel`
  inspector mode (Sessions button in the workspace header), 15 unit tests.
  `[REMEDIATION]` marker: forced-close distinction from backend later.
- §13.2 Motion-window module: `motionWindowState(events)` + in-stream live
  module (`motion-window-module`, `data-state=live|closed|historical`,
  collapsible `<details>` when historical, hidden at story density), 8 unit
  tests.
- §14 Document surfaces: `DocumentsSurface`/`DocumentWorkspaceSurface` already
  complete (Document/Revisions/Review tabs; Operations/Conflicts/Roles honest
  unavailable states).
- §18.7 Export audiences: RunDetailsSheet export section describes Public
  record vs Operator audit, backend-enforced (`2c56965`).

### Stage 7 — Phase 4 integration (complete)

`SubstreamRoom` (462 lines) form-based turn composer, `X-MUN-Delegate` headers,
grant options, represented-delegate abstraction, Idempotency-Key; lobby/room
surfaces; bottom panel removed.

### Stage 8 — Phase 5–6 integration (commit `3aa7daf`, `93074e1`, + pending)

- §16 COTW stream enrichments (`3aa7daf`): floor-request cluster
  (`.floor-request-cluster`, requesters from recognition payload + live
  floor_intent invocations, operator view), recognition procedure-row
  enrichment (recognized country + requester count, committed provenance
  only), `.speech-card__cotw-mark` chip (event-grounded COTW window scan),
  listener-batch cluster, empty-floor retry vs close both neutral; 21 unit
  tests.
- §18.6 human-input blocking state (`93074e1`): PBP shows "Waiting for
  delegate input" + non-executing banner when the corrected backend supplies
  `control.blockingReason` (additive `RunControlView` field; nothing renders
  until the rebase lands).
- §17 presentation queue/linked exchanges (`7ad38d6`): `api/document-queries.ts`
  questions adapter over `GET /api/v2/runs/:runId/sessions/:sessionId/questions`
  (raw `draft_resolution_questions` rows → typed view model), DocumentPresentationCard
  lead-sponsor + sponsors + revision + highlighted clauses,
  `view-models/presentation.ts` (submitted/eligible/selected/answered queue,
  linked question+answer objects, closing result cards: `no_questions`,
  presentation closed, unanswered), ProceedingsStream session threading; 16
  unit tests.
- §18.8 workspace integrity (`27a50b9`): one-line status
  (`.workspace-integrity`, passed/warning/unavailable) linking to Diagnostics.

### Stage 9 — Phase 7 integration (commit `fb09deb`, after backend remediation rebase)

Rebased `ui/application-workspace-revision` onto `origin/phase-4-substreams`
(`eb1d147`, the completed remediation). The only overlapping file
(`tests/e2e/chair-controls.spec.ts`) merged cleanly — UI-revamp selectors +
the backend's `substream.unmoderated_caucus_closed` close assertion. Then:

- `useParticipation` binds `GET /api/v2/runs/:runId/opportunities`
  (listParticipationWindows): one `ParticipationItemVm` per required
  delegate, actionKind from window kind, required from settlement_policy,
  revision, opening step resolved via steps. The rail summary now shows
  real open required responses; the inspector renders window facts.
- `useDelegateOpportunities` derives per-delegate items from the run-wide
  windows list (no per-delegate endpoint).
- `sessionHistory` closes unmoderated sessions on
  `substream.unmoderated_caucus_closed` (`forced: true` → chair_closed;
  natural close → time_expired) — resolves the forced-close gap.
- PBP blocking banner shows the open required-response count; the backend
  now supplies `control.blockingReason = 'awaiting_delegate_input' | null`.
- `[REMEDIATION]` markers removed (participation, blocking, X-MUN-Delegate
  seam — the header is now a grant SELECTION, server-verified).
- Operator auth: the client already sends `Authorization: Bearer <token>` +
  `X-MUN-View: omniscient` (VITE_OPERATOR_TOKEN injected in e2e builds), so
  the remediation's operator-gated routes (chair, controllers, submissions,
  notes, position-paper) authenticate unchanged.

### Stage 10 — Verification (commits `4c303d8`, then re-verified after rebase)

E2E suite green: **62/62 passed** on `playwright.prod.config.ts`
(`--workers=1`, production build, API 4412 / preview 4413, fresh DB per
boot) — twice: pre-rebase on the old backend, and post-rebase on the
corrected backend head. Full gate set on the post-rebase ending SHA:

- `pnpm lint` — 0 errors
- `npx tsc --noEmit` — clean (0 errors)
- `npx vitest run` — **290 passed** (backend remediation unit tests included)
- `npx vitest run -c vitest.integration.config.ts` — **268 passed**
  (participation-window, forced-closure, security, export-privacy tests
  included)
- `pnpm build` — green; main bundle 543.75 kB (154.45 gzip), CSS 123.32 kB;
  async `TraceGraphLazy-*.js` 188.70 kB (61.37 gzip) — React Flow stays out
  of the initial bundle (verified: `@xyflow/react` imported only by
  `TraceGraphLazy.tsx`)

Bugs found and fixed during verification (`4c303d8`):

- **Chair retry never succeeded**: `ChairControlPanel.doSubmit` awaited
  `onRefetch()` (a `void` arrow — returned immediately) then re-read the
  cache, so a stale 409 retry re-submitted with the same stale expectations.
  Retry now awaits `queryClient.refetchQueries` and re-reads the cache
  before the second attempt; `setNotice(undefined)` restored per submit so
  stale ok-notices never satisfy later submits.
- **Document inspector showed "No committed revision content"**: the
  revisions query was `enabled` only on the Revisions tab, but the Document
  tab's reading pane reads `revisions.data.at(-1)`. Enabled the query for
  the surface; added `workspaceKeys.documentRevisions`.
- **Inspector "Viewing step 0"**: v2 stream moments carry no `activityId`
  (backend projection gap), so the activity lookup failed. Added an
  invocation fallback (`invocations.find(activity_id === resolved || id ===
  resolved)`) in `CommitteeWorkspacePage.selectActivity`.
- **e2e DB path drift**: `controls.spec` hardcoded
  `var/playwright-4412.sqlite`; made env-driven (`MUN_DB_PATH ?? default`).
- **§20.2.2 raced the synchronous mock run**: the auto-run commits steps on
  the API event loop, so the UI's initial query burst can fail behind it;
  the test now polls the API for durable advancement before asserting the
  header.
- Selector drift: `.chair-trigger__button` opens the command sheet before
  `.chair-panel` is located; `.session-bar` replaces the old session-status
  header; documents rows are `.documents-surface__row` inside
  `.ws-surface--document`; committee spec anchors moved to `.stream-slot` /
  `.stream-step-section`.

Screenshots (revised, historical): `.omp/ui-report/revised/workspace-operator-
{1280,960,1920}.webp` — operator workspace mid-procedure (proceedings stream
with recognition/floor-request rows, play-by-play control, chair procedure,
delegates, resource tabs) at 1280×800, 960×700, 1920×1080. The
`workspace-public-1920.webp` shot of the regressed Public View was **deleted**
by the corrective revision; a Public View screenshot must not be regenerated.

---

## §29 Final report (ui-revamp)

1. **Starting SHA** `2763e7e` (pre-revamp head; phase-5-7 acceptance report).
2. **Ending SHA** `fb09deb` (post-rebase; code commits through `fb09deb`).
3. **Ordered commits** (19): `3467b6c` stage-1 baseline audit → `ba21005`
   app primitives → `22f7d44` workspace shell/navigation → `deb1aa7` shell +
   public-view styles → `492084f` lazy trace graph → `63062ea` motion-window
   module → `6c96432`/`663d087`/`22261ae` session history → `2c56965` export
   audiences + CSS import fix → `27a50b9` workspace integrity →
   `3aa7daf` COTW enrichments → `feae798` chair e2e adaptation →
   `93074e1` blocking state → `babaac2` docs stages 2-8 → `7ad38d6`
   presentation queue → `4c303d8` verification fixes → `742faca` docs stage
   10 + report → `cffe79b` revised screenshots.
4. **Files added** 66 (apps/web/src/components/*: ChairControlPanel,
   DocumentInspector, DocumentPresentationCard, QuestionExchangeCard,
   SubstreamRoom/Lobby/Members, trace-graph/*, workspace surfaces, ui/*
   primitives; api/*: chair/workspace/document/participation/substream
   queries + client + query-keys; view-models/*: sessions, proceedings,
   documents, participation, presentation, sessionHistory, workspace;
   tests: cotw-stream, presentation-queue, session-history,
   motion-window, unmoderated-session, chair-controls/committee e2e specs,
   unit suites; docs: ui-application-workspace.md, .omp/ui-report/*).
5. **Files removed** 1: `SubstreamsSection.tsx` (replaced by the phase-4
   lobby/room surfaces).
6. **Dependencies added**: `@xyflow/react@^12.11.2` (trace graph renderer;
   the only added runtime dep — approved).
7. **Dependencies considered but rejected**: react-flow-renderer (superseded
   by @xyflow/react), dagre/d3-hierarchy layout engines (deterministic
   top-to-bottom leaf-slot layout implemented in `view-models/trace.ts`),
   @radix-ui primitives kept internal, no chart/PDF libs (export surfaces
   are backend-served).
8. **Initial bundle** `index-*.js` 479.11 kB (137.26 gzip) → **final**
   542.18 kB (154.01 gzip); CSS 95.30 → 123.32 kB.
9. **Lazy trace chunk** `TraceGraphLazy-*.js` 188.70 kB (61.37 gzip) + CSS
   20.33 kB.
10. **React Flow absent from the initial bundle**: confirmed — `@xyflow/react`
    is imported only by `TraceGraphLazy.tsx`, loaded on demand.
11. **Workspace architecture**: left rail (play-by-play control, chair
    procedure, delegate roster, resource tabs, participation region,
    integrity line) + main surface (Proceedings stream with density control,
    search, follow; Sessions inspector; Substreams lobby/rooms; Documents
    list/workspace). One `CommitteeWorkspacePage` + surface router; SSE
    stream patches moments and invalidates workspace queries in batches.
12. **Obsolete UI removed**: old `.diagnostics`-era bottom panel
    (`SubstreamsSection`), `.document-inspector` sheet (replaced by
    `DocumentWorkspaceSurface`), session-status header (replaced by
    `SessionBar`), `.documents-entry__item` rows, chair panel moved into the
    command sheet.
13. **Proceedings stream changes**: moment-card event renderers (motion
    window live module, COTW floor-request clusters + recognition
    enrichment + speech chip + listener batches, presentation/DRP cards,
    question-exchange cards, blocking banner, session-kind stage labels,
    density modes story/story+activity/full-detail).
14. **Trace inspector**: lazy React Flow graph (`.trace-graph`), min/max
    zoom, auto-fit, branch collapse with hidden counts, select→detail with
    the invocation fallback for activity-less moments; raw trace rows in the
    inspector sheet.
15. **Phase 1 integration**: workspace shell, proceedings density, session
    history inspector, motion-window module, export-audience descriptions.
16. **Phase 2 integration**: motion rows + generic motion views
    (`.stream-procedure`), invalid-motion rulings, ballot procedure rows.
17. **Phase 3 integration**: document list + workspace surfaces (tabs,
    revisions, review; honest unavailable states for operations/conflicts/
    roles), document inspector e2e.
18. **Phase 4 integration**: substream lobby/rooms, form-based turns with
    `X-MUN-Delegate` + idempotency, room conversation live updates,
    invite-only privacy, budgets/members in operator room view.
19. **Phase 5 integration**: COTW stream enrichments (event-grounded window,
    honest requesters/recognition provenance), chair command sheet + panel,
    capabilities-driven action availability, workspace integrity line.
20. **Phase 6 integration**: presentation question queue + linked
    exchanges, lead sponsor + highlighted clauses, closing result cards.
21. **Phase 7 integration**: COMPLETE on the rebased branch (`fb09deb`) —
    participation windows bound from `GET /opportunities` (one item per
    required delegate, settlement-policy-aware), `blockingReason` rendered
    ("Waiting for delegate input" + open-response count), submissions
    contract matches (server-derived identity; validated submissions
    auto-resume). All 62 e2e + 290 unit + 268 integration tests pass on the
    rebased ending SHA — the §30 gate is now claimed.
22. **Backend-remediation adaptation points**: participation windows adapter
    (windows are run-wide; per-delegate items are a client-side derivation);
    `substream.unmoderated_caucus_closed` added to session-history close
    detection with the `forced` flag; X-MUN-Delegate is a grant selection
    (server-verified); inspector activity fallback for the missing stream
    `activityId`; COTW window detection never infers session kind from empty
    caucus payloads.
23. ~~**Public View privacy**~~ — **Removed by the corrective revision** (C14).
    The frontend has no view mode; operator queries are always enabled and
    authorization is the server's job. Stream density story mode still hides
    private operation rows at the UI's discretion.
24. **Human/assisted UI**: SubstreamRoom turn composer (form-based, delegate
    header, idempotent), participation projection (corrective §5: one row per
    active human/assisted required delegate, responded state per delegate),
    chair command sheet for operator-only actions.
25. **Responsive**: 960/1280/1920 operator screenshots in
    `.omp/ui-report/revised/` show the three-column workspace collapsing
    without overlap or clipping; the corrective revision adds a 900×700
    narrow shot verifying the shared Workspace controls trigger.
26. **Accessibility**: `tests/e2e/accessibility.spec.ts` passed (a11y tree
    names, keyboard palette, skip-to-content); focus management in
    primitives (onClose ref), reduced-motion gating for the trace graph.
27. **Lint** `pnpm lint`: 0 errors.
28. **Typecheck** `npx tsc --noEmit`: clean.
29. **Unit tests** `npx vitest run`: 290 passed.
30. **Integration tests** `vitest run -c vitest.integration.config.ts`: 268
    passed.
31. **Build** `pnpm build`: green (vite 6.4.3), chunk warning for the main
    bundle size accepted.
32. **E2E** `playwright.prod.config.ts --workers=1`: 62 passed / 0 failed
    (post-rebase); the corrective revision adds the operator-console and
    narrow-navigation specs (see the revision report).
33. **Screenshots**: `.omp/ui-report/revised/` (operator 1280/960/1920,
    + 900×700 narrow from the corrective revision); the regressed public
    1920 shot was deleted. Baseline set in `.omp/ui-report/baseline/`.
34. **Remaining limitations**: participation rows show responded state but
    the human submission forms are not yet interactive (server contract
    verified by the integration suite; wiring the forms is the next slice);
    stream moments lack `activityId` (inspector uses the invocation
    fallback); main-bundle growth (+65 kB) accepted for the
    session-history/motion-window/presentation modules; the 409-retry path
    and e2e control tests assume the mock's synchronous commit loop
    (documented in the spec).

---