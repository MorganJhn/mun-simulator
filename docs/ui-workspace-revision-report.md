> **STATUS: SUPERSEDED** — Historical implementation report for the ui/application-workspace-revision branch (PR #2). The workspace it describes has been superseded by the current operator console; kept for audit trail only.
>
# ui/application-workspace-revision — Implementation report (§18)

Corrective implementation pass against `revision(1).md`, branch
`ui/application-workspace-revision`, PR #2.

## 1. Starting SHA

`6c4cdb0c014c1f2ca3244838b1b6269adc368058` (origin/main at branch point).

## 2. Ending SHA

`b5a8524` (branch head, pushed).

## 3. Commits in order

1. `ce85a82` fix(ui): corrective revision — operator-only console, participation projection, narrow navigation, status and inspector titles
2. `e67adf7` test(ui): operator console and narrow navigation regression coverage
3. `e36f137` docs(ui): record corrective revision — C14 reaffirmed, screenshots recaptured
4. `b5a8524` fix(ui): only user scrolls disable stream follow; reset follow on real run change only

## 4. Files changed/deleted

47 files, +1206/−593 across the four commits.

**Deleted**

- `.omp/ui-report/revised/workspace-public-1920.webp` (Public View screenshot)

**Added**

- `apps/web/src/operator-gate.ts` — `operatorConsoleMode(token) => 'console' | 'unconfigured'`
- `apps/web/vite.tokenless.config.ts` — tokenless build (no `VITE_OPERATOR_TOKEN` define), `dist-tokenless`, preview port 4414
- `scripts/capture-operator-screenshots.ts` — screenshot capture harness (e2e API 4412 + preview 4413, `paros-2024`/`happy_path`, 16 steps, 4 viewports)
- `.omp/ui-report/revised/workspace-operator-900.webp`
- Tests: `tests/e2e/operator-console.spec.ts`, `tests/e2e/narrow-navigation.spec.ts`, `tests/unit/participation.test.ts`, `tests/unit/workspace-status.test.ts`, `tests/unit/inspector-metadata.test.ts`, `tests/unit/operator-gate.test.ts`

**Modified (web app)**

- `apps/web/src/App.tsx` — view state/`switchView`/notice removed; SSE ticket comment; C14 invariant comment preserved
- `apps/web/src/AppHeader.tsx` — `view`/`onViewChange` props and the view `SegmentedControl` removed
- `apps/web/src/CommitteeWorkspacePage.tsx` — public/chair/integrity gates removed; participation lookup by `windowId + delegateId`; `workspaceStatusLabel`; `inspectorSheetMeta`; controls sheet renamed; stacked-sheet guards
- `apps/web/src/api/client.ts` — `ApiView`, `view` option, `operatorRequest` removed; `apiRequest` delegates to `request`
- `apps/web/src/api/query-keys.ts` — `PRIVATE_KEY_SEGMENTS`/`isPrivateQueryKey` removed
- `apps/web/src/api/{workspace,chair,document,substream,participation}-queries.ts` — view params/gates removed; dead `useDelegateOpportunities` removed
- `apps/web/src/workspace-model.ts` — `clearPrivateSelection`, `publicSafeSurface`, `inspectorSelectionForSurface`, `PRIVATE_INSPECTOR_KINDS`, `substream` selection variant removed; participation selection is `{ kind: 'participation'; windowId; delegateId }`
- `apps/web/src/components/workspace/ProceedingsStream.tsx` — play-by-play controls button removed; follow scroll handler ignores untrusted (programmatic) scrolls
- `apps/web/src/components/workspace/ProceedingsSurface.tsx` — follow reset fires only on a real run change
- `apps/web/src/components/{MotionInspector,ParticipationInspector}.tsx`, `workspace/{DocumentWorkspaceSurface,ParticipationSummary,WorkspaceHeader}.tsx` — view props removed; participation/status/metadata semantics updated
- `apps/web/src/lib.ts`, `apps/web/src/main.tsx` — tokenless fails closed at bootstrap (static `.operator-config-error`, App never mounts)
- `apps/web/src/styles.css`, `styles/app-workspace.css`, `styles/workspace.css` — `.workspace-grid--public`, `.app-header__view`, `.committee-stream__controls-btn` removed; `.ws-header__controls-trigger` (narrow-only) and participation item styles added; PBP controls grid fix
- `apps/web/src/view-models/participation.ts` — `ParticipationWindowView`/`ControllerAssignmentView`, `buildParticipationItems`, `isParticipationOutstanding`
- `apps/web/src/view-models/workspace.ts` — `sessionKindLabel`, `workspaceStatusLabel`, `inspectorSheetMeta`
- `apps/web/vite.e2e.config.ts` — token define comment; `dist-tokenless` in `.gitignore`

**Modified (infra/docs)**

- `.github/workflows/ci.yml` — e2e job builds the tokenless web app before running
- `playwright.prod.config.ts` — third webServer (tokenless preview on 4414)
- `.omp/committee-workspace-contract.md` — C14 reaffirmed
- `docs/ui-application-workspace.md` — corrective banner; Stage 3 annotated as regressed; Stage 10 + items 23/32/33/34 corrected
- `PHASE0-HANDOFF.md` — item 4 tokenless claim fixed
- `.omp/ui-report/revised/workspace-operator-{1280,1920,960}.webp` — recaptured

## 5. Public View / frontend symbols removed

- `ApiView` (type), the `view` request option, `operatorRequest` — `apps/web/src/api/client.ts`
- `PRIVATE_KEY_SEGMENTS`, `isPrivateQueryKey` — `apps/web/src/api/query-keys.ts`
- `view`/`onViewChange` props on `AppHeader`, `CommitteeWorkspacePage`, `ProceedingsSurface`, `ProceedingsStream`, `DocumentWorkspaceSurface`, `MotionInspector`, `QuestionQueueModule`
- `clearPrivateSelection`, `publicSafeSurface`, `inspectorSelectionForSurface`, `PRIVATE_INSPECTOR_KINDS` — `workspace-model.ts`
- `InspectorSelection.kind === 'substream'` variant
- view state, `switchView`, Public View notice toast, `CheckCircle2` — `App.tsx`
- CSS: `.workspace-grid--public`, `.app-header__view`, `.committee-stream__controls-btn`
- `useDelegateOpportunities` (dead query), `QueryOptions` export
- Tokenless builds render a static operator-configuration error at bootstrap; no App, no queries, no stream, no spectator workspace. Verified by `tests/e2e/operator-console.spec.ts` (tokenless 4414 probe).

## 6. Backend public/security surfaces intentionally preserved

- Server-side visibility filtering for public projections (`stream:verify` invariant `private_event_absent_from_public_projection`)
- Public exports (run/transcript/export commands)
- Stream tickets (short-lived, run+view scoped, reconnect-on-expiry; no silent downgrade)
- `tests/e2e/helpers.ts` `substreams(page, runId, view)` remains a backend-API test helper for server-side visibility — not a UI mode.

## 7. Participation projection rules

- One item per REQUIRED delegate with an ACTIVE human/assisted controller assignment; identity is `windowId:delegateId` (unambiguous, no delegate-id collisions across windows).
- `buildParticipationItems({ windows, controllers, steps, delegates })` is the single pure projection; `isParticipationOutstanding(item)` is the ONE predicate everywhere (`windowStatus === 'open' && !responded`).
- Outstanding counts in the rail (`ParticipationSummary`) and the play-by-play surface derive from the same predicate; "outstanding vs submitted vs settled" is shown truthfully.
- `ParticipationInspector` reads window+delegate semantics and never claims a delegate has responded when they have not.

## 8. Narrow navigation behavior

- Below 960 px a shared `Open workspace controls` trigger appears in the workspace header on every surface (proceedings, substreams, documents); the surface rail is hidden.
- The sheet is titled **Workspace controls** (renamed from Play-by-play controls); the proceedings-only toolbar button was removed.
- No stacked sheets: opening Chair actions, Run details, resource navigation, or a participation item closes the controls sheet first.
- Specificity fix: `.ws-header .ws-header__controls-trigger` beats the later `.btn { display: inline-flex }` rule; hidden above 960 px.
- Covered by `tests/e2e/narrow-navigation.spec.ts` (2 tests) and the updated responsive test in `committee.spec.ts`.

## 9. Tests added/changed

- Added: `operator-console.spec.ts` (4 — operator-only console incl. tokenless 4414 probe with runtime skip guard), `narrow-navigation.spec.ts` (2), `participation.test.ts` (8), `workspace-status.test.ts` (8), `inspector-metadata.test.ts` (3), `operator-gate.test.ts` (2).
- Changed: `tests/e2e/committee.spec.ts` — responsive controls-sheet test now targets the shared `Open workspace controls` trigger and `Workspace controls` sheet.
- Suite totals: unit 311 (30 files), integration 268 (49 files), e2e 68 tests.

## 10. Verification commands and results

| Command | Result |
|---|---|
| `pnpm lint` | 0 failures |
| `pnpm typecheck` (`tsc --noEmit`) | clean |
| `pnpm build` | green |
| unit (`vitest run tests/unit`) | 311/311 |
| integration (`vitest run -c vitest.integration.config.ts`) | 268/268 |
| `pnpm scenario:validate` | valid (cotw-2024, presentation-2024) |
| `pnpm stream:verify` | exit 0 — 8/8 checks ok |
| `pnpm substream:verify` | ok — 3 rooms, 17 invariants |
| `pnpm documents:verify` | exit 0 — 6/6 checks ok |
| `pnpm mock:smoke` | exit 0 |
| `pnpm test:e2e:prod` (`playwright.prod.config.ts`, workers 1) | 68/68 |
| e2e builds | `vite build --config apps/web/vite.e2e.config.ts` and `vite.tokenless.config.ts` both green |
| Flake stress | auto-follow spec: 1 failure per 6 runs before the fix; 27/27 after (root cause: programmatic scrolls disabling follow) |

## 11. Screenshots

All in `.omp/ui-report/revised/` (mock run `paros-2024`, `happy_path`, 16 committed steps, session execution):

| File | Viewport |
|---|---|
| `workspace-operator-1920.webp` | 1920×1080 |
| `workspace-operator-1280.webp` | 1280×800 |
| `workspace-operator-960.webp` | 960×700 (rail still visible) |
| `workspace-operator-900.webp` | 900×700 (workspace-controls trigger; rail hidden) |

`workspace-public-1920.webp` deleted — the Public View no longer exists.

## 12. Remaining limitations

- The `dist-tokenless` build is only exercised by the e2e probe when the 4414 preview is up; CI builds it explicitly in the e2e job, and the spec skips (with a visible skip marker) if the server is unavailable.
- The auto-follow scroll handler now ignores untrusted scroll events; user-originated wheel/touch/keyboard scrolling still disables follow as designed.
