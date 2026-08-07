# UI Application Workspace Revision — baseline audit and implementation record

Authoritative spec: `ui-revamp-instruction.md` (2898 lines, parallel UI revision).
Parallel backend remediation: `revision-instruction.md` (runs concurrently in
`/projects/mun-simulator` on `phase-4-substreams`; never touched from this branch).

Worktree: `/tmp/mun-ui` (branch `ui/application-workspace-revision`, starting SHA `2763e7e`).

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

Three-column workspace grid (`.workspace-grid`, `.workspace-col--left|center|right`),
surface switch (proceedings | substream lobby/room | documents | document
workspace), right inspector host, density control, `CommitteeWorkspacePage`
state, `App.tsx` Operator/Public view split with private-cache clearing and SSE
invalidation on `['workspace', runId, ...]` keys. Public View verified live at
1920 (screenshots `.omp/ui-report/revised/`). `CommitteeStream.tsx` and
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
- §17 presentation queue/linked exchanges: in progress.
- §18.8 workspace integrity (`27a50b9`): one-line status
  (`.workspace-integrity`, passed/warning/unavailable) linking to Diagnostics.

### Stage 9 — Phase 7 integration (seams ready; data binds after backend rebase)

Adapters with `[REMEDIATION]` markers: `api/participation-queries.ts`
(empty-inbox adapter, controller assignments, delegate opportunities, grant
options observe-only), `api/substream-queries.ts` (`X-MUN-Delegate` seam).
View models for §18.3-18.5 (`view-models/participation.ts`, forms per domain
kind, statuses open/ready_to_settle/settling/settled/cancelled/expired) are
complete and unit-ready. No push/rebase of this branch by the UI agent.

### Stage 10 — Verification (pending)

E2E selector updates for the new chrome (chair trigger + command sheet,
documents surface, session bar) committed (`feae798`); full suite run,
screenshots at 1280/960/1920, bundle evidence, §29 report — pending final gate.

