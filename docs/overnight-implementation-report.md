# Overnight Implementation Report — OMP / MUN Agent Harness

Executed against `MorganJhn/mun-simulator` per `overnight-implementation.md`
(audited HEAD `9fba2b2e9a953a807aef322bf9ec1987e0d622bc`).

## Base SHA

`9fba2b2e9a953a807aef322bf9ec1987e0d622bc` (clean working tree at start)

## Baseline test counts (Phase 0, before any change)

| Gate | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | up to date |
| `pnpm typecheck` | PASS (~15s) |
| `pnpm test` | 376 passed (37 files) |
| `pnpm test:integration` | 409 passed (73 files) |
| `vite build --config apps/web/vite.e2e.config.ts` | PASS |
| `vite build --config apps/web/vite.tokenless.config.ts` | PASS |
| `pnpm test:e2e:prod` | 71 passed (5.5m), **0 retries observed** |

## Known failures at baseline

None observed.

## Phase commits

| Phase | Commit | Content |
| --- | --- | --- |
| 1–2 | `61f42b9`, `d8cbcb3` | lint gate real; §7 resilience (cancellation taxonomy, abortable sleeps, per-request timeout budgets, deterministic mock faults) |
| 3 | `a78d1c4` | live delivery consolidated into `RuntimeDeliveryBroker` (per-run contiguous cursor, projector applied once per event); `SqlitePollingPublisher` thin; legacy `LivePublisher`/`NodeLivePublisher` removed |
| 4 | `afc5084` | scalable projection: bounded `syncTo` pages, shadow rebuilds, generation-keyed `stream_moments` (migration 041), `stream_projection_effects` (040), `StreamQueryService` delta replay |
| 5+6 | `d5fc5cc` | schema-first contracts (§10.2/§10.5): one canonical `ParticipationWindowContextSchema`/`ParticipationTerminalContractSchema`, derived `Static<>` types; web `types.ts` drops 22 mirrored wire types; `InvocationRegistry` (§11) owns tools/terminal/mandatory/point-gating tables, executor/planner/tools derive from it |
| 7+11 | `d4d9815` | `ActivityExecutor` split into 8 `execution/` services behind a 309-line facade; constant-time stream-ticket HMAC + TTL bounds; legacy `/stream` SSE removed; providers split into types/serialization/mock/opencode/redaction; redaction normalized-key set; e2e retries → 0 |
| 12–14 | `44be250` | query-plan audit (2 new indexes, migrations 042/043), projection scale 50k/10k, export-memory bound, SSE transcript + client-model equivalence, poller/batching resilience, 8 negative contracts, drift-test trim, CI architecture + focused stream steps, docs rewrite |
| 8+9+10 | `f35f169` | persistence decomposition (DB kernel + 14 repositories + facade), HarnessApplication service decomposition (5 services + composition root), web live transport (use-live-run hook, pure cache functions, O(1) patching, signal coverage, anti-entropy polling 10s/30s) |

## Final gate (local, after `f35f169`)

| Gate | Result |
| --- | --- |
| `pnpm check:architecture` | PASS (203 files, no boundary violations) |
| `pnpm lint` | PASS, 0 errors (real ruleset over apps/packages/tests/scripts) |
| `pnpm typecheck` | PASS |
| `pnpm test` | 414 passed (43 files) |
| `pnpm test:integration` | 442 passed (81 files) |
| `vite build` (e2e + tokenless) | PASS |
| `pnpm test:e2e:prod` | 71 passed (5.4m), **retries: 0** |

Baseline at start: 376 unit / 409 integration / 71 e2e. End: 414 / 442 / 71.

## GitHub Actions evidence

Local gate evidence only. No push performed (push requires user
confirmation); CI workflow updated (§19) but no workflow run exists for
the new commits — the GitHub-side gate has not executed yet (§19.5).

## Remaining / deliberately not done

- None of the planned phases were skipped; §18.4 had no matching
  mislabeled test (the projection gap-recovery test was already
  accurately named). `retries: 0` for e2e landed in `d4d9815`.
- Cosmetic: `MaxListenersExceededWarning` (drain listeners > 10) appears
  in e2e server logs under heavy SSE load — benign, no gate impact.
