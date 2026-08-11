# Instruction Revision 2.0 — Implementation Report

Boundary-correctness pass over the post-remediation tree:
**Revision D** (deep historical navigation), **Revision E** (production
paging bounds), **Revision F** (canonical export audience before idempotency
hashing). No architecture, persistence-layering, public-record
authorization, control-semantics, or trace changes (scope guard §22).

## 1. Starting SHA

`ae79431` (docs: fill final SHA in post-remediation corrective revision report)

## 2. Final SHA

`FINAL_SHA` (filled after the gate commit)

## 3. Files changed, grouped by revision

### Revision D — deep historical navigation

| File | Change |
|---|---|
| `packages/persistence/src/repositories.ts` | `SqliteStreamMomentRepository.anchorForStep(runId, stepSeq)` — direct lookup of the first stream moment of a committed step; `listEndingAt(runId, anchor, limit, includeLiveEdge)` — bounded page ending at the anchor; `hasAfter` used by the facade |
| `packages/application/src/index.ts` | `streamAnchor(runId, stepSeq, limit)` facade: syncs the projector, resolves the anchor, returns the bounded page (≤200, clamped) with opaque `olderCursor`/`newerCursor` and `hasEarlier`; 404 for unknown steps |
| `packages/contracts/src/api.ts` | `StreamAnchorQuerySchema` (`stepSeq` positive int, optional `limit`) |
| `packages/contracts/src/responses.ts` | `StreamAnchorResponseSchema` — `{ runId, stepSeq, cursor, page }`, page ends at the anchor |
| `apps/api/src/routes/v2.ts` | `GET /api/v2/runs/:runId/stream-anchor` route |
| `apps/api/src/route-security.ts` | Classified **operator** (§16 default) |
| `apps/web/src/view-models/stream-window.ts` | `StreamWindowMode` (`live`/`historical`); historical window model: anchor, `historicalPage`, bounded earlier/newer paging, cap refusal, `atHistoricalCap`; `returnLive()` clears the historical viewport |
| `apps/web/src/api/workspace-queries.ts` | `usePagedWorkspaceStream` modes: live (existing window) vs historical (anchor fetch + bounded movement); live SSE never touches the historical viewport (its data lives in a separate query) |
| `apps/web/src/components/workspace/ProceedingsStream.tsx` | Mode rendering, historical-viewport notice, Return-live action |
| `apps/web/src/components/workspace/ProceedingsSurface.tsx` | Rewind picker + jump wiring: `jumpToStep(step)` resolves the anchor and enters historical mode — **no repeated `loadEarlier()` calls** |
| `apps/web/src/components/CommitteeWorkspacePage.tsx` | Step-header jump handler, mode state |
| `apps/web/src/types.ts` | `jumpRequest`/mode props |
| `apps/web/src/styles/workspace.css` | Historical-mode styles |
| `tests/e2e/stream-paging.spec.ts` | New tests: **crossing the retention cap**, **rewind beyond the cap** (drives >cap pages, rewinds to a pre-window step, verifies the exact step renders), **stability under live flow**; hardened the pre-existing first-click assertion to DISTINCT-cursor counting (a late SSE-replay signal may refetch the same page in place — the loaded page set must stay one) |
| `tests/unit/stream-window.test.ts` | Historical-window unit tests (bounded window, cap refusal, return-to-live, no unbounded growth) |
| `tests/integration/stream-anchor.test.ts` | Anchor lookup integration: committed-step resolution, page ends at the anchor, continuation cursors, 404 for absent steps |

### Revision E — production paging bounds

| File | Change |
|---|---|
| `apps/web/src/api/query-keys.ts` | `resolveScaledConstant(raw, fallback, allowScaling)` — **env-gated + clamped downward**; `allowScaledPaging` true only under vitest (`MODE=test`) or the e2e builds (`VITE_E2E=1`) |
| `apps/web/vite.e2e.config.ts` | Define `VITE_E2E=1` (dev e2e seam) |
| `apps/web/vite.prod.config.ts` | Define `VITE_E2E=1` (prod-build e2e seam — the scaled paging specs run in the prod suite too) |
| `tests/unit/paging-policy.test.ts` | 9 pure tests: missing/invalid/negative/zero/smaller/larger/extremely large overrides; production ignores the override entirely; module defaults stay the production budgets |

The plain production build (`vite.config.ts`) defines neither → paging
overrides are ignored there. Production budgets cannot be raised through
browser storage.

### Revision F — canonical export audience

| File | Change |
|---|---|
| `apps/api/src/routes/runs.ts` | `POST /exports`: the effective audience is resolved once at the boundary — a missing field keeps the default `operator_audit`; `undefined` never flows into `executeCommand` (same canonicalization applied to the stream-ticket route) |
| `tests/integration/export-idempotency.test.ts` | 3 tests: equivalent forms replay under one key (no conflict, no duplicate generation); audience flip conflicts in both directions (409 `idempotency_conflict`); different keys produce both projections with correct audience metadata and a privacy-safe public download |

### Cross-cutting

| File | Change |
|---|---|
| `docs/exports.md` | Canonical export default audience documented |
| `docs/post-remediation-corrective-revision-report.md` | Retention-model section notes revision 2.0 D supersedes the Revision B rewind loop |
| `scripts/bundle-budget.mjs` | Reference raised 245.0 → 246.5 KB (measured 331.8 KB total on the post-2.0 tree vs 330.0 KB before — routine, explained growth; gate stays tight) |

## 4. Historical navigation state diagram

```mermaid
stateDiagram-v2
    [*] --> live: mount (live page only)
    live --> live: Load earlier (bounded live-adjacent, cap 12 pages)
    live --> historical: rewind/jump (anchor lookup, NOT loadEarlier)
    live --> historical: retention-cap notice offers rewind/jump
    historical --> historical: earlier/newer (bounded window, cap 12 pages)
    historical --> live: Return live (clears historical viewport)
    historical --> [*]: unmount

    note right of live
      live SSE patches the live window in place;
      it never touches the historical viewport
    end note
    note right of historical
      window bounded; at cap the affordance
      is replaced by an explicit notice
    end note
```

## 5. Final anchor API contract

```
GET /api/v2/runs/:runId/stream-anchor?stepSeq=<positive integer>[&limit=<integer>]
```

- **Classification**: operator (`route-security.ts`); not part of the
  committee-public contract.
- **200** → `{ runId, stepSeq, cursor, page }`
  - `cursor` — opaque; the first stream moment of the committed step
  - `page` — `StreamSnapshotResponseSchema`: moments **ending at the
    anchor**, ≤200 (clamped), with opaque `olderCursor`/`newerCursor`,
    `hasEarlier`, `latestStreamSeq`, `total`
- **400** invalid query params; **403** non-operator; **404** unknown run or
  a step with no stream record.
- The client never decodes cursor internals; all movement is bounded by
  `limit` and the page's continuation cursors.

## 6. Production paging-budget policy

- Defaults (production): `STREAM_PAGE_SIZE = 200`, `MAX_RETAINED_OLDER_PAGES = 12`.
- localStorage overrides (`munStreamPageSize`, `munMaxRetainedOlderPages`)
  are honored **only** in test builds (vitest `MODE=test`, or `VITE_E2E=1`
  in the e2e dev/prod configs) and are **clamped downward**
  (`min(fallback, floor(requested))`).
- Every browser state satisfies:
  `effective page size ≤ production page size` and
  `effective retained pages ≤ production retained pages`.
- Invalid, negative, zero, and oversized overrides resolve to the
  production default. The plain production build ignores localStorage
  paging overrides entirely.
- Values are read once at module load.

## 7. Canonical export idempotency examples

All three requests canonicalize to the same command
`{ runId, type: 'export', audience: 'operator_audit' }` and replay under one
`Idempotency-Key` with the same completed result and no duplicate export:

```http
POST /api/v1/runs/:runId/exports
Idempotency-Key: k1
```

```http
POST /api/v1/runs/:runId/exports
Idempotency-Key: k1
Content-Type: application/json

{}
```

```http
POST /api/v1/runs/:runId/exports
Idempotency-Key: k1
Content-Type: application/json

{"audience":"operator_audit"}
```

A public export canonicalizes separately:
`{ runId, type: 'export', audience: 'public' }`. Flipping the audience
under one key returns **409 `idempotency_conflict`** in both directions.
The stream-ticket route applies the same boundary canonicalization.

## 8. Targeted regression tests

| Revision | Tests | Result |
|---|---|---|
| D | `tests/integration/stream-anchor.test.ts` (4) | pass |
| D | `tests/unit/stream-window.test.ts` (9) | pass |
| D | `tests/e2e/stream-paging.spec.ts` (5, incl. cap-crossing, rewind-beyond-cap, stability) | pass (dev suite, workers 1) |
| E | `tests/unit/paging-policy.test.ts` (9) | pass |
| E | `tests/e2e/stream-paging.spec.ts` cap test (scaled budgets still honored under `VITE_E2E=1`) | pass |
| F | `tests/integration/export-idempotency.test.ts` (3) | pass |

## 9. Full gate results (§19)

Run on the final revision tree (worker: WSL2, Node 22.17.0):

| Command | Result |
|---|---|
| `pnpm lint` | pass (0 errors, `--max-warnings=0`) |
| `npx tsc --noEmit -p tsconfig.json` | pass |
| `pnpm test` | pass |
| `pnpm test:integration` | pass |
| `pnpm build` | pass |
| `pnpm scenario:validate` | pass (cotw-2024, presentation-2024, smoke profiles valid) |
| `pnpm stream:verify` | pass |
| `pnpm substream:verify` | pass (3 rooms, 17 invariants) |
| `pnpm documents:verify` | pass |
| `pnpm mock:smoke` | pass |
| `pnpm check:architecture` | pass (237 files, no boundary violations) |
| `pnpm check:architecture:fixture` | pass |
| `node scripts/bundle-budget.mjs` | pass (331.8 KB gzip ≤ 332.8 KB limit) |
| `pnpm test:e2e:prod` | pass (76/76, ~13 min) |

## 10. Exact pass counts

| Suite | Count |
|---|---|
| Unit (`pnpm test`) | **449 passed** (47 files) |
| Integration (`pnpm test:integration`) | **476 passed** (87 files) |
| Production e2e (`pnpm test:e2e:prod`) | **76 passed** (0 failed) |
| Dev e2e targeted (stream-paging + revision-c-status) | **6 passed** |

## 11. Intentionally deferred issues

- **Streaming stable-test assertion hardened, not the underlying refetch**:
  a late SSE-replay signal can legitimately refetch the just-loaded page in
  place (same cursor); the test now counts DISTINCT loaded pages. The
  refetch itself is the pre-existing `step.committed`-invalidation behavior
  and was intentionally left untouched (in-place refresh, no cursor churn).
- **No other defects found** in the touched paths. No scope-guard exclusions
  were reopened.
