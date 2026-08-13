# Architecture Invariants

This note is the single source of truth for the structural invariants that
the remediation enforces. Every invariant names the mechanism that makes the
entire class of failure impossible, and where possible the test/checker that
proves it. If a subsystem needs its own "special safe way", that is a bug in
this architecture, not a missing workaround.

## 1. Lineage taxonomy

Every durable fact belongs to a timeline branch. Branches are created by
rollback (which switches the active branch head) and by run creation. The
taxonomy is:

- **committed step** — immutable, owned by its branch;
- **active branch head** — the frontier the simulation advances from;
- **abandoned future** — a branch the run moved away from; preserved for
  audit, never fed back into simulation.

Enforcement: `packages/persistence/src/visible-lineage.ts` (lineage
predicates), `packages/persistence/src/timeline-repository.ts`
(branch-owned reads).
Tests: `tests/integration/timeline-branch-visibility.test.ts`
(abandoned-future isolation), `tests/integration/history-normalization.test.ts`,
`tests/integration/journey-guard.test.ts`.
## 2. Branch heads

Speaking stats, memories, documents, prompt context, and active stream
projection are derived from the active branch head only. New-branch
simulation must never observe abandoned-future state in those families.

Deliberation-room runtime state (room status and sequence, membership,
presence, participant runtime, and cycle budgets) is resolved from active
branch heads. Room messages and scheduler reads are constrained to the active
lineage, so abandoned-branch appends and wakes cannot affect a child branch.
Participation windows carry explicit attempt/branch ownership.

Enforcement: branch-sensitive repository methods take a lineage type rather
than a bare run id; the stream projection and prompt context reads filter by
`active_branch_id`.

## 3. Immutable historical snapshots

Rollback is a branch switch, never a history rewrite. A committed snapshot
is never overwritten; `procedural_snapshots` rows are keyed by
`(run_id, step_seq)` and rollback inserts a NEW row under the new branch.

Enforcement: timeline repository insert-only snapshot API; integrity check
`inactiveBranchHistoryImmutable`.

## 4. Fenced run authority

Provider work happens under a fenced authority: owner + epoch + TTL, held
in the database. Activation validates owner, epoch, expiry and control state
atomically; lease loss aborts in-flight provider work; a stale worker cannot
open new expensive work. The commit fence is authoritative — local
coordinator idleness is never a completion condition.

Enforcement: `packages/application/src/execution/attempt-lifecycle.ts`,
`packages/application/src/execution/provider-invocation.ts`, and the
`run_control` lease operations in `packages/persistence/src/control-repository.ts`.
Tests: `tests/integration/lease-loss-abort.test.ts`,
`tests/integration/attempt-terminalization.test.ts`,
`tests/integration/control-mode.test.ts`.

## 5. Command reservation

Create-run uses the generic reservation/idempotency infrastructure: same key
+ same request replays, same key + different request conflicts, expired owners
are safely taken over, and a stale owner cannot terminalize a command.
Journey, control, chair, and substream commands still use the older
`application_commands` mechanism and are not yet covered by this invariant.

Enforcement: `packages/application/src/create-run-idempotency.ts` and
`packages/persistence/src/command-reservation-repository.ts`.
Tests: `tests/integration/idempotency.test.ts`,
`tests/integration/export-idempotency.test.ts`,
`tests/integration/control-plane.test.ts`.

## 6. Attempt unit of work

Provider/extension side effects commit only with their attempt. Preparation
scheduler state cannot advance on a failed attempt, and an operator
intervention consumed by a failed attempt is restored (never silently
lost). Extension writes are staged and settle with the attempt outcome.

Enforcement: attempt lifecycle in
`packages/application/src/execution/activity-lifecycle.ts`; staged
extension write protocol in `packages/application/src/execution/tool-loop.ts`.
Tests: `tests/integration/attempt-terminalization.test.ts`,
`tests/integration/extension-isolation.test.ts`.

## 7. Identity allocation

Durable IDs come from one atomic allocator. No runtime allocation from
`COUNT`, `MAX+1`, `.length`, or rollbackable counters; existing populated
databases received a safe backfill; abandoned identities are never reused.

Enforcement: `packages/persistence/src/identity-repository.ts` (atomic,
persistent), architecture checker `check-architecture.mjs` (bans
collection-size-derived ID construction outside the documented allowlist),
migration 15 era fixtures in `tests/fixtures/migrations/`.
Tests: `tests/integration/migrations.test.ts`, `tests/integration/identity-allocation.test.ts`.

## 8. Extension execution safety

The extension runtime has no process-wide mutable singleton. Registries are
app-owned, injected at composition, and immutable after boot; two
application instances never share or mutate each other's behavior.
Provider-visible tool names are unique; procedure primitives fail closed at
registration when they do not implement a core runtime handler; extension
writes cannot bypass transactional staging; external effects carry
idempotency/receipt semantics.

Enforcement: `packages/extensions/src/registry.ts` (global id uniqueness,
fail-closed handler validation), architecture checker (domain never imports
the extensions runtime), per-app injection in the composition root.
Tests: `tests/unit/extension-registry.test.ts`,
`tests/integration/extension-isolation.test.ts`.

## 9. Security bootstrap mode

Local-only model: a non-loopback bind FAILS startup (never a warning), the
API refuses to start without an explicit `MUN_OPERATOR_TOKEN` (no
unrestricted predictable default — the only built-in token value is the
explicit local-dev token in `dev:api`), and route security is DECLARED WITH
THE ROUTE (`config.securityClass`) and enforced by one central preHandler
that fails closed: an unclassified route serves nobody. The only anonymous
route is `GET /health`. Public/spectator mode does not exist.

Enforcement: `apps/api/src/server.ts` (central preHandler),
`apps/api/src/index.ts` + `apps/cli/src/index.ts` (fail-closed bootstrap).
Tests: `tests/integration/route-security-matrix.test.ts` (walks the LIVE
route table: every route rejects anonymous, a valid operator token is never
403 — so an unclassified route fails the suite), `tests/integration/chair-security.test.ts`.

## 10. Wire models and provenance

Network DTOs are canonical: contracts host request/response shapes,
application re-exports them, and the web console imports them from
contracts (parsed trace shapes come from `packages/traces`). Source chunk
offsets are UTF-16 code-unit offsets into the ORIGINAL document:
`original.slice(startOffset, endOffset) === chunk.text` always holds,
including overlap tails and astral-plane characters.

Enforcement: `packages/contracts/src/settings.ts`, `apps/web/src/types.ts`
(re-exports only), `packages/scenario/src/index.ts` (`chunkText`).
Tests: `tests/unit/scenario-contract.test.ts` (offset exactness).

---

## The safe way is the default path

There is no per-subsystem "special safe way". If you find yourself about to
write a guard because some path bypasses an invariant above, fix the
invariant at its lowest shared layer instead. The failing-test policy is the
same: a pre-existing failing test that touches an invariant this note covers
must be fixed, not ignored (see `docs/remediation-2026-08-report.md` for the
failure classification ledger).
