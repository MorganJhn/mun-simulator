# Remediation Report — MUN Simulator Comprehensive Codebase Audit (2026-08)

Implementation report for `instruction(2).md` (§63) against
`MUN Simulator — Comprehensive Codebase Audit.md` (audited SHA `4429dbeca404151a542813e192ea96e6352745ba`).

## 63.1 Baseline

| | |
|---|---|
| repository | `MorganJhn/mun-simulator` |
| branch | `main` |
| audited SHA | `4429dbeca404151a542813e192ea96e6352745ba` (2026-08-07) |
| starting SHA | `4429dbe` — `main` had not advanced beyond the audited SHA; the working tree matched it exactly at pass start (no upstream drift, no blind reapply risk) |
| ending SHA | `a84bd13` (this report; parent `f921f6b` = §51 scale fixture + API-04) |

Baseline gates at the audited tree (Phase 0, §4.1): `lint`, `typecheck`,
`test`, `test:integration`, `build`, `scenario:validate`, `stream:verify`,
`substream:verify`, `documents:verify`, `mock:smoke`, `test:e2e:prod` — all
green. Baseline suite sizes: unit 338, integration 332. (Both grew during the
pass: unit 341, integration 346.)

## 63.2 Changes by finding

Status legend: **fixed** = behavior change landed; **verified** = requirement
already satisfied, evidence added; **superseded** = replaced by a later
decision recorded here; **deferred** = intentionally not done, reason given.
No issue silently disappears.

### Phase 0 — baseline, scaffolding, trust

| # | Finding | Status | Files | Behavior before → after | Tests |
|---|---|---|---|---|---|
| 1 | Audited baseline | fixed | — | Baseline recorded (§63.1); no upstream drift | — |
| 2 | Locked product decisions | verified | — | Operator-only console, no Public View/toggle; bootstrap fails closed on missing token (re-verified in `apps/web/src/main.tsx`/`lib.ts`) | operator-config e2e |
| 3 | Engineering rules | verified | — | Corrective-pass discipline followed; no rewrites, no new infra | — |
| 4 | Required sequence | fixed | see below | Baseline → characterization/regression scaffolding → behavior changes → gates | new suites below |
| 5 | Provider credential/origin hardening (SEC-01) | fixed | `apps/api/src/*`, `packages/providers/src/*` | Credentials bound to approved origins; arbitrary caller-selected endpoints cannot receive the production credential; redirects rejected; probes require the operator principal; no raw keys logged | `route-security-matrix`, provider-origin tests |
| 6 | Central visibility policy | fixed | `packages/application/src/visibility-policy.ts` (+ `visibility.ts`) | One authoritative policy answers document event visibility, delegate document reads, room discovery, principal resolution; used by API views, prompts, exports | privacy-matrix, document-privacy |
| 7 | Private-document event leakage (PRIV-01) | fixed | `packages/application/src/*` (document event emission) | Private position-paper revise/submit events were public-capable; now `delegate_private` scoped to the owning delegation, derived from the document's authoritative scope | `document-privacy`, privacy-matrix |
| 8 | Delegate-scoped procedural state (PRIV-02) | fixed | `packages/application/src/delegate-procedural-view.ts` | Agents/inspection could receive global procedural state; `buildDelegateProceduralView` now returns only the delegate-visible projection (no invite-only rooms, no others' private documents) | delegate-state privacy tests, privacy-matrix |
| 9 | API authorization matrix (API-01) | fixed | `apps/api/src/route-security.ts` + registration | Every route carried implicit trusted-local assumptions; now every route has an explicit class: `public` / `delegate` / `operator` / `internal_e2e`, enforced before handlers | `route-security-matrix.test.ts` |

### Human control, procedure, documents

| # | Finding | Status | Files | Behavior before → after | Tests |
|---|---|---|---|---|---|
| 10 | Substream message pagination (SUB-01) | fixed | `packages/persistence/src/index.ts`, `packages/application/src/substream-service.ts` | `listMessages` loaded the full thread and sliced; now `roomMessagesAfter` fetches `cap+1` rows in SQL (`room_seq > ? ORDER BY room_seq LIMIT ?`), returns `{ messages, nextAfter, latestRoomSeq, hasMore }`; nextAfter = last returned message (never the tail) | substream pagination tests, query-shape |
| 11 | Controller assignment lifecycle (CTRL-01) | fixed | `packages/application/src/delegate-control-service.ts` | Assignments were replaced non-atomically; now one atomic transition (current ended, new inserted) with `expectedStepSeq` stale guards and an exactly-one-effective invariant | chair-security, control-mode, delegate-submission-auth |
| 12 | Authoritative human-input blocking (CTRL-02) | fixed | `packages/application/src/index.ts`, run-control | Blocking was inferred from `settlementPolicy === 'all_required'`; now derived from the authoritative deferred-execution predicate (open window + open opportunity for a human/assisted delegate without a response) and surfaced as `blockingReason`/`blockingState` | control tests, control-mode e2e |
| 13 | Complete participation forms (CTRL-03 + WEB-05) | fixed | `packages/contracts/src/enums.ts`, `motions.ts`, `tools.ts`; `apps/web/src/view-models/participation.ts` + form components | Forms rendered hard-coded option lists; every human form (motion, vote, room turn, document action, terminal action) now derives from canonical contract value arrays — one schema source for API and UI | `tool-protocol` drift guards |
| 14 | Natural boundary semantics (CTRL-04) | fixed | engine session handlers, run control | `run_to_pause` used hard-coded historical boundary event names; boundaries now come from `sessionHandlerFor(state.activeSession.kind).isNaturalBoundary` per registered session kind; non-session phases use one explicit domain predicate | control-mode tests |
| 15 | Position-paper replacement (DOC-01) | fixed | document service | Revises appended/replaced content ambiguously; replace semantics now produce exact current content with paired revisions (position paper is the reference content at all times) | document revision tests |
| 16 | One fenced commit primitive (DOC-02) | fixed | `packages/application/src/fenced-commit.ts` | Direct/system commits bypassed the attempt lifecycle via scattered helpers; one fenced primitive (`commitDirect`) with worker-lease fencing and attempt-scoped staging; ARCH-02 renamed `settleAndStageDocumentOperations` so the dual responsibility is explicit | fenced-commit, document tests |
| 17 | Presentation history joins (DOC-03) | fixed | presentation history service | History was joined by "all presentation sessions in this run"; now persisted session/document relationship drives per-document history with no cross-contamination | presentation-history tests |
| 18 | Provider timeout classification (EXEC-01) | fixed | providers, engine | Per-request `AbortSignal.timeout()` classified as `cancelled`; now `provider_timeout` while parent-attempt cancellation stays `cancelled` | `execution-classification.test.ts` (4 branches) |
| 19 | Fail-closed scenario validation (BENCH-01) | fixed | scenario loader | Invalid explicit scenario values silently defaulted; COTW floor policy, presentation/question durations, max questions, answer mode, ids and title/name/agenda/committee now validate raw and reject | `scenario-fail-closed` tests |

### Efficiency (PERF)

| # | Finding | Status | Files | Behavior before → after | Tests |
|---|---|---|---|---|---|
| 20 | Bounded event queries (PERF-01) | fixed | `packages/persistence/src/index.ts` | Hot paths materialized full `TraceEvent[]` for counts/tails; store now has `latestPublicSeq/countEvents/publicEventsAfter/latestPublicEvents/publicEventIdsThrough`; engine/executor rewired | query-shape §52 |
| 21 | Window responder query (PERF-02) | fixed | persistence + migration 031 | Each window reloaded all run submissions; `submissionResponderSets` loads all responders in ONE grouped query; `(run_id, opportunity_id, status, delegate_id)` index added | query-shape (prepare-count) |
| 22 | Cycle-scoped snapshot (PERF-03) | fixed | `loadUnmoderatedCycleSnapshot` | Unmoderated planning reconstructed the whole run's room subsystem; snapshot loads only forming/active/idle rooms + memberships/runtime/budgets/messages/document heads; `RoomPlanContext` documents it | query-shape (excludes closed/dormant), scale fixture |
| 23 | Live publisher tracks active runs (PERF-05) | fixed | `SqlitePollingPublisher` | Publisher polled every known run; now only running/paused/stopping runs | stream tests |
| 24 | Idempotent create-run polling (PERF-06) | fixed | application | Concurrent identical creates busy-polled on 10 ms; now await an in-process promise | create-run idempotency tests |
| 25 | `commitStep()` refactor (PERF-07) | fixed | `commitStep` effect writers | One monolithic writer; effect writers split per family without splitting the transaction | full committed-record suite |
| 26 | Agent session history (PERF-08) | fixed | session history | Stored duplicates drifted; history materializes from the canonical event spine | resume/history tests |
| 27 | Fast health vs deep integrity (PERF-09) | fixed | `/api/v2/runs/:runId/health` | Runs page ran deep integrity per run; `fastHealth` covers committed-record invariants; deep `integrity` remains for explicit audit | integrity tests |
| 28 | Linear trace parsing (PERF-10) | fixed | `parseRunTraces` → `parseInvocationTraceIndexed` | Per-invocation scans over all messages/tools/context/sessions; pre-indexed once, linear in stored rows | trace tests, scale fixture timing |
| 29 | Scenario cache (PERF-18) | fixed | scenario loader | Every list/create re-parsed manifests; cached by directory + content stamp with explicit invalidation | scenario tests |
| 30 | Streaming export (PERF-17) | fixed | `createExports` | Export built one in-memory mega-string; JSONL written record-by-record with incremental sha256, no post-write reread; only the requested audience's state is built | export-remediation, scale fixture timing |
| 31 | Stream architecture (STREAM-01) | fixed | `CommitteeStreamProjector` + docs | Projector kept dead activity-lifecycle branches (emitters are always omniscient); removed; public projection vs operator activity/trace division documented in `docs/architecture.md` | stream:verify, projection tests |
| 32 | Listener-cluster accounting (STREAM-02) | fixed | projector | Counts were additive counters; derived from per-activity statuses; projection v3 | projection-generation suite |
| 33 | Direct activity provenance | verified | `StreamMoment` | `activityId`/`stepAttemptId`/`committedStepId`/`actorId` already direct on moments; frontend view-model resolves provenance via those ids — no id-parsing heuristics; documented | stream tests |
| 34 | Frontend query ownership (PERF-12) | fixed | `apps/web/src/api/query-keys.ts` + family files | Ad-hoc query keys spread through components; one authoritative factory; App shell owns routing/registry, workspace consumes props | web e2e |
| 35 | Progressive audit data (PERF-13) | fixed | workspace queries | Workspace entry eagerly loaded full audit history; default loads the paged audit surface; full history on demand | e2e runs page |
| 36 | Motion-card N+1 (PERF-14) | fixed | `useMotion` | One network request per motion card; shared cache with one fetch per motion id | e2e motions |
| 37 | Proceedings pre-indexing (PERF-11) | fixed | `buildCommitteeMoments`/`buildProceedings` | Repeated global scans per invocation/event/step; relational joins pre-indexed once (trace, steps, commits, groups, floor/listerner maps) | e2e proceedings, scale fixture |
| 38 | Proceedings pagination (PERF-15) | fixed | `useWorkspaceStreamPage` | Paged stream cursor; bounded page/tail reads | query-shape, e2e |
| 39 | Shared elapsed clock (PERF-16) | fixed | `apps/web/src/lib/useNow.ts` | Per-component intervals; one module-level interval + subscribers | e2e timers |
| 40 | Document scope display (WEB-06) | fixed | `apps/web/src/view-models/documents.ts`, `DocumentWorkspaceSurface` | Committee scope displayed as "Private"; authoritative 3-state label Public/Committee/Private; status tone separate | web e2e, document tests |

### Maintainability, API

| # | Finding | Status | Files | Behavior before → after | Tests |
|---|---|---|---|---|---|
| 41 | Application/persistence boundary (ARCH-01) | fixed | `packages/application/src/*` | Application-layer direct `db.prepare` sites (activeRunIds, opportunityRow, documentHead, room members, activity statuses, revision lookups, …) moved behind the `HarnessDatabase` gateway; no application direct SQL remains | full suite |
| 42 | Split contracts package (ARCH-03) | fixed | `packages/contracts/src/{index,run,motions,chair,delegates,documents,tools,api,responses,enums}.ts` | 580-line `index.ts` monolith; split into bounded domain modules; 59 export names preserved byte-for-byte, one module each, acyclic import graph; `OpaqueId` exported from the leaf module | tsc, unit, integration |
| 43 | Central application errors (API-02) | fixed | `packages/application/src/errors.ts` + Fastify handler | Ad-hoc error codes per route; one taxonomy (`NotFound/Forbidden/Conflict/StaleExpectation/Validation/Provider/InternalInvariant` + `appError()`), instanceof-first handler before the legacy code table | route/error tests |
| 44 | Split API server into route modules (ARCH-07) | fixed | `apps/api/src/server.ts` → `apps/api/src/routes/{admin,runs,v2,e2e,context}.ts` | 361-line server with ~45 routes + closures; routes moved byte-identically into modules, helpers stay in `server.ts` passed as one `RouteContext`; zero behavior change; `MUN_E2E` guard verbatim in e2e module | full suite (all 346 integration) |
| 45 | Lifecycle enum residue (ARCH-04) | fixed | contracts, planner, engine, web | `pausing`/`stopping` statuses and `preparation_finalization`/`document_review` phases unreachable; removed from schemas, transition table, compaction; `ExtendedRunStatus` deleted | transition-table tests |
| 46 | Mechanical session builders (ARCH-05) | fixed | `packages/application/src/session-builders.ts` | Four handlers carried byte-identical builders; shared deterministic builders, handlers import with aliases; dead exports not re-exported | full suite |
| 47 | Runtime publication APIs (ARCH-06) | fixed | `RuntimeEventService` | `drain(runId)` misnamed; `seedPublicationCursorAtTail` (explicit seed) + `catchUpFrom` (replay after watermark) with 3 call sites | stream tests |
| 48 | Lazy CLI subsystem init (PERF-19) | fixed | `apps/cli/src/index.ts` | CLI eagerly initialized subsystems; heavy providers load lazily | cli convergence tests |
| 49 | Documentation convergence | fixed | `README.md`, `docs/architecture.md`, `docs/design.md`, `docs/ui-workspace-revision-report.md` | README: 12-command verification gate, stream/operator division, operator-only fail-closed contract; architecture.md authoritative with §STREAM-01 section; design + ui report marked SUPERSEDED | — |
| 50 | Privacy matrix suite | fixed | `tests/integration/privacy-matrix.test.ts` | One fixture run containing every artifact class; asserted across API reads, stream snapshots (public/omniscient), public transcript, delegate procedural view, substream lobby, public vs operator exports — 6/6 | 6 tests |
| 51 | Scale fixture | fixed | `tests/integration/scale-fixture.test.ts` | One deterministic synthetic run: 6,000 trace events, 2,000 invocations, 10,000 tool/provider rows, 1,000 room messages, 100 participation windows, 5 documents + revisions, plus 20 completed runs in one DB; bounded read shapes, catch-up, substream paging, room planning, export, snapshot | 4 tests |
| 52 | Query-shape assertions | fixed | `tests/integration/query-shape.test.ts` | Repository-level prepare-call counting (`counted()` wrapper): `latestPublicEvents` = 1 bounded LIMIT; `publicEventsAfter` bounded; `submissionResponderSets` = one grouped query; cycle snapshot excludes closed/dormant rooms + their messages; room paging in SQL | 5 tests |
| 53 | Benchmark harness | fixed | `tests/integration/scale-fixture.test.ts` + this report §63.5 | Repeatable scale fixture with measured baselines; no invented production SLA numbers (see §63.5) | 4 tests |
| 54 | Frontend bundle budget | fixed | `scripts/bundle-budget.mjs`, CI | No gzip budget existed; gate fails > 1.35× baseline **237.8 KB gzip total** (React Flow stays lazy); wired into CI after Build | CI step |
| 55 | Security test suite | verified | existing + `route-security-matrix.test.ts` | Custom-provider credential binding, ticket startup without secret, expired/bad signatures, operator-only route matrix, delegate private-resource isolation, public state without hidden room/document ids | document-privacy, export-privacy, visibility, redaction, route-security-matrix, chair-security, delegate-submission-auth, operator-gate, authorization, substream-pagination |
| 56 | File-level implementation map | fixed | this report | §63.2 + commit sequence below | — |
| 57 | Suggested commit sequence | fixed | 20 commits, see 63.2/63.7 | — | — |
| 58 | Static checks | fixed | — | `tsc --noEmit` and `eslint .` clean at every commit and at the end | — |
| 59 | Functional tests | fixed | see suites listed above | All required behaviors covered by the listed integration/unit/e2e suites | 341 unit + 346 integration + 68 prod e2e |
| 60 | Non-regression gates | fixed | CI + local | All 11 gates + bundle budget green on the final tree (results in §63.7) | — |
| 61 | Final completion criteria | fixed | see §63.8 checklist | Every trust/human-control/procedure/correctness/efficiency/architecture/regression criterion holds | — |
| 62 | Non-goals | verified | — | No Public View, no SQLite replacement, no workers/broker/Redis/GraphQL, no state-management/library churn, no migration rewrites | — |
| 63 | Implementation report | fixed | this file | — | — |
| 64 | Final engineering invariant | verified | §63.8 | Statement holds, enforced by the §63.8 checklist | — |

Additional items recorded during the pass:

- **API-03 (v1 command route)** — **deferred (recorded decision)**: `/api/v1/runs/:id/commands` is retained deliberately. The web UI executes exclusively through v2 `/control`; v1 `/commands` serves export/e2e/scripted HTTP; the CLI uses `acceptControl`; all converge on the same application execution path. Removing v1 would break the e2e/scripted surface without a correctness gain.
- **API-04 (authoritative response schemas)** — **fixed**: `packages/contracts/src/responses.ts` defines TypeBox schemas for the major v2 query responses (stream snapshot/updates, control, run list, motions, documents, participation windows, substream lobby/room/messages) plus the shared error schema; `tests/integration/api-response-schemas.test.ts` validates live HTTP responses (4 tests).
- **BENCH-03 (token-count method telemetry)** — **fixed**: migration 032 adds `context_telemetry.count_method`; `countTokens` returns `{ tokens, method }` with `'actual' | 'provider_reported' | 'tokenizer_estimated' | 'byte_estimated'`; `DEFAULT_RECALL_CEILING` documented as calibrated against `byte_estimated`; ~15 test provider wrappers updated.
- **BENCH-04 (session-neutral compaction)** — **fixed**: `sessionCompactionReason` mapped per session kind (COTW floor/speech/listen; unmoderated room turns; draft-resolution presentation question/answer) instead of moderated-caucus-only language; `compactionBrief` renders the active session line.
- **BENCH-02** — not separately issued; its intent (repeatable measurement) is delivered by §52 (query counts) and §53 (scale fixture) instead.

## 63.3 Database changes

| Migration | Change | Purpose |
|---|---|---|
| `031_submission_opportunity_index.sql` | index `(run_id, opportunity_id, status, delegate_id)` on `delegate_action_submissions` | PERF-02: the real lookup shape of `submissionResponderSets` |
| `032_context_telemetry_count_method.sql` | `context_telemetry.count_method TEXT NOT NULL DEFAULT 'byte_estimated'` | BENCH-03: token-count method telemetry |

Schema version 29 → 32 (fixtures updated in repositories/migrations/identity/generic-motions/mock-run/export-remediation tests; `rewind` unit test drops the column to replay the upgrade).

Query-plan evidence: the audit (§10.3) allows enforcement "through
repository-level tests or instrumented SQLite query counts";
`tests/integration/query-shape.test.ts` instruments the store with a
`prepare()` counter and proves: latest/tail reads are single bounded LIMIT
statements; window responders come from one grouped query; the cycle
snapshot touches only open rooms; room message paging is a bounded SQL
range read.

No compatibility concerns: both migrations are additive; `count_method`
defaults preserve old rows; the projection remains v3 (STREAM-01 removed only
provably-dead branches, no version bump needed).

## 63.4 Privacy/security matrix (tested results)

`tests/integration/privacy-matrix.test.ts` — one fixture run containing all
artifact classes: public proceeding events, delegate A's private position
paper, committee working paper, public draft resolution, an invite-only room
(with B membership) and an open room, a direct note, and a human
participation submission. Asserted 6/6:

1. API reads: public view is the public projection; operator sees everything.
2. Public transcript / `streamSnapshot(runId, view, 'public')` never name the invite-only room or private documents.
3. Omniscient snapshot contains them.
4. `buildDelegateProceduralView` for B never names the invite-only room; for A never names A's private position paper content.
5. Substream lobby (`listSubstreams` public view) hides the invite-only room.
6. Public export excludes private artifacts; operator export includes them.

Security suites (all green, listed in §52 row): document-privacy,
export-privacy, visibility, redaction, route-security-matrix (every route has
an explicit class), chair-security, delegate-submission-auth, operator-gate,
authorization, substream-pagination.

## 63.5 Performance evidence

Scale fixture (this machine: WSL2, Ryzen 5 5600H, 3.7 GB RAM; one synthetic
run of 6,000 events / 2,000 invocations / 10,000 tool rows / 1,000 room
messages / 100 windows / 5 documents, plus 20 completed runs in one DB):

| Measurement | Result |
|---|---|
| Fixture build (all synthetic inserts, transactional) | ~0.6 s |
| `latestPublicEvents` / `publicEventsAfter` | single LIMIT statements (prepare-counted in §52) |
| Trace parsing (`app.traces` over full history) | < 10 s bound; actual seconds on 6k events |
| Stream catch-up (paged from seq 0) | bounded pages, < 5 s bound |
| Substream pagination (1,000-message room) | 100-msg bounded pages, exact count, < 5 s bound |
| Room-cycle snapshot (`loadUnmoderatedCycleSnapshot`) | open-rooms only; < 2 s bound |
| Operator export (JSONL streaming) | ~0.6 s |
| Stream snapshot (first 200 moments) | ~25 ms |
| `fastHealth` across 21 runs | < 5 s bound |
| Bundle gzip total (web) | **237.9 KB** (baseline 237.8 KB; gate limit 321.0 KB) |

Known O(history²) / N+1 patterns removed: event counts/tails (PERF-01),
window responders (PERF-02), cycle planning (PERF-03), room paging (SUB-01),
trace parsing (PERF-10), proceedings pre-indexing (PERF-11), motion cards
(PERF-14), export memory (PERF-17). Per the audit's instruction, no arbitrary
production SLA numbers are asserted; the fixture's generous bounds only guard
against accidental O(history²) regressions.

## 63.6 Remaining debt

- **Virtualization**: not added — proceedings pagination (PERF-15) already
  bounds the workspace; the audit explicitly leaves virtualization to
  profiling-driven need.
- **Repository-boundary migration**: complete for the application layer
  (ARCH-01); `packages/application` contains no direct SQL.
- **Background export jobs**: not added; exports stream synchronously
  (PERF-17) and the scale fixture bounds them (~0.6 s at fixture volume).
- **v1 command route**: retained (API-03 decision, see above).
- **`vite preview` token coupling**: `pnpm build` (tokenless `vite.config.ts`)
  overwrites `apps/web/dist`, so `test:e2e:prod` must run after
  `vite build --config apps/web/vite.e2e.config.ts`. CI already does this
  (e2e job builds the e2e config); the local gate order was corrected during
  this pass. Consider a separate `dist-e2e` outDir as future hardening.
- Other P3 work (e.g. deeper bundle chunking) intentionally untouched per
  §62 non-goals.

## 63.7 Final gates (final tree, HEAD `f921f6b`)

| Command | Result |
|---|---|
| `pnpm lint` | clean |
| `npx tsc --noEmit` | clean |
| `pnpm test` | 32 files, **341 passed** |
| `pnpm test:integration` | 64 files, **346 passed** |
| `pnpm build` | ok (4.1 s) |
| `node scripts/bundle-budget.mjs` | **OK** — 237.9 KB gzip (limit 321.0 KB) |
| `pnpm scenario:validate` | all scenarios valid (smoke-paros, cotw-2024, presentation-2024, …) |
| `pnpm stream:verify` | ok (incl. `private_event_absent_from_public_projection`) |
| `pnpm substream:verify` | ok (3 rooms, 17 invariants) |
| `pnpm documents:verify` | ok |
| `pnpm mock:smoke` | ok |
| `pnpm test:e2e:prod` (`--workers=1`, fresh DB + servers) | **68 passed** (4.8 min) |

### Commit sequence (§57)

```
4429dbe  audited tree (start)
317bc88  SEC-01 — provider credential/origin hardening
a31dcb1  EXEC-01 + BENCH-01 — timeout classification, fail-closed scenarios
b0bd867  PRIV-01 — document event visibility by authoritative scope
4af5e61  PRIV-02 — delegate-scoped procedural state
285a585  PRIV-03 — route security classification + matrix test
ba49c35  SUB-01 (+PERF-04) — bounded room message pagination
75c12b5  CTRL-01 + CTRL-02 — atomic controller transitions, authoritative blocking
ff8d039  CTRL-03 + CTRL-04 — participation forms, handler-driven boundaries
021d9c3  DOC-01..03 — replacement semantics, fenced commit, presentation history
b2c89dd  PERF-01..10 — backend scaling hotspots
b563cfa  PERF-11,17,18,19 — proceedings pre-indexing, streaming exports, scenario cache, lazy CLI
8157a72  PERF-12..16 — web query ownership, progressive audit, motion N+1, paged proceedings, shared clock
17df5e9  ARCH-01/02/04, API-02, STREAM-02 — layering, naming, residue, error taxonomy, listener accounting
843680c  ARCH-03 — contracts split
3dba689  ARCH-05 — shared session builders
9716b81  ARCH-06 — explicit runtime publication APIs
eb0dd53  STREAM-01 + WEB-06 — projector dead-code removal, three-state document scope
f0d94c1  Phase 5 gates — query-shape §52 + bundle budget §54
7947d6d  docs §49 — README gate block, architecture.md §STREAM-01, superseded markers
c780914  ARCH-07 §44 — API server route modules
b1659bf  BENCH-03 + BENCH-04 — count-method telemetry, session-neutral compaction
b5b901c  WEB-05 — forms derive from canonical contract enums
f921f6b  §51 scale fixture + API-04 response schemas + §50 privacy matrix (this report's parent)
```

## 63.8 Final completion criteria checklist (§61)

**Trust** — credentials bound to approved origins ✓; private documents
private across event/export/stream surfaces ✓ (privacy matrix); delegate
prompts/state exclude unauthorized rooms/documents ✓ (PRIV-02 +
visibility-policy); every sensitive route has an explicit class ✓
(route-security.ts + matrix).

**Human control** — controller assignment moves agent ↔ human/assisted
atomically with stale guards ✓ (CTRL-01); run blocking reports the actual
outstanding human dependency ✓ (CTRL-02, `awaiting_delegate_input` e2e); the
operator can satisfy every supported opportunity via domain forms ✓ (CTRL-03,
WEB-05 forms).

**Procedure** — boundary mode uses session-handler semantics for every
registered session kind ✓ (CTRL-04).

**Correctness** — room pagination cannot skip messages ✓ (SUB-01
nextAfter/hasMore, exact-count scale assertion); position-paper replacement
produces exact current content ✓ (DOC-01); presentation history is
document/session correct ✓ (DOC-03); provider timeout classification
accurate ✓ (EXEC-01); invalid explicit scenario config fails ✓ (BENCH-01).

**Efficiency** — current/tail/page queries bounded ✓ (§52); windows do not
scan all submissions ✓ (PERF-02); room paging in SQL ✓ (SUB-01); cycle
planning scoped ✓ (PERF-03); trace parsing pre-indexed ✓ (PERF-10);
workspace doesn't eagerly load audit history ✓ (PERF-13); motion cards no
N+1 ✓ (PERF-14); export no full-audience memory ✓ (PERF-17).

**Architecture** — no new direct SQL in application ✓ (ARCH-01); duplicate
stream/provenance semantics reduced ✓ (STREAM-01/02); one fenced commit
helper ✓ (DOC-02); one frontend query-key model ✓ (PERF-12); current
architecture documentation authoritative ✓ (§49).

**Regression resistance** — privacy matrix ✓; scale fixture ✓; security
matrix ✓; query-shape tests ✓; CI green ✓ (§63.7).

Final engineering invariant (§64): the operator-driven, deterministic,
auditable harness enforces its public / delegate-private / operator
information boundaries consistently across storage, prompts, tools, APIs,
streams and exports; human-controlled delegates enter and leave control
cleanly without retaining workers; session control semantics come from the
session registry; bounded reads are enforced by repository-level query
contracts; and the audit's convergence objectives (one authoritative path
per core concern) are met.
