# Phase 4 + Step 4A — Implementation and Acceptance Report

> **Superseded.** This is the historical Phase 4 + Step 4A report. The
> complete Phase 4–7 implementation, remediation, and acceptance report
> lives in [PHASES4-7-HANDOFF.md](PHASES4-7-HANDOFF.md).

Implements `phase-4-substreams-unmoderated.md` (deliberation substreams and
unmoderated caucuses) plus `step-4a-phase4-integration-audit-ci-hardening.md`
(export determinism, audit boundaries, CI evolution) on branch
`phase-4-substreams`.

## §52 required evidence

1. **Starting SHA:** `3c9cb6f9bed4c95420fb433055d4219b217d9009` (baseline `main`; migration 023 latest; CI run 31102128140 green).
2. **Ending SHA:** `87bf68219e877f8bb118b0487ff36e19b56ba04b` (see commit list).
3. **Commit list (26 on top of baseline):**
   `9438872` feat(substreams) domain+persistence substrate · `57e06b9` test(unit) migration versions ·
   `567fdf3` feat(substreams) deliberation room domain model + migrations · `508103c` feat(substreams) room persistence ·
   `3c0e2a5` feat(procedure) unmoderated caucus handler · `a414b16` feat(scenario) substream-2024 fixture + scripted mock ·
   `7423153` test(unit) room/scheduler domain coverage · `2a49400` + `ef7a277` + `923307a` test(substreams) integration/authority/motion-window ·
   `6a2476a` feat(api) mockScripting on run creation + e2e scaffolding · `a3b43ca` feat(verifier) projector + verifier ·
   `99288f8` feat(cli) substream:verify · `b26344e` test(substreams) strict types · `2995c79` feat(export) EXPORT_TABLES registry ·
   `364c199` test(integration) export determinism + substream export · `567f589` feat(web) substream UI ·
   `f5b7844` feat(api) v2 substream endpoints · `cf31ede` test(integration) substream API auth ·
   `a120027` feat(web) room_actions in prefilled submissions · `a9567a6` ci phase4-integration job + privacy gating ·
   `bf0c0c6` fix(api) normalize scripting keys · `3c75d3a` fix(api) camelCase scripting schema ·
   `eb1b41e` test(e2e) mid-conversation live updates · `64e0f16` ci fail e2e on empty discovery ·
   `b3d3e76` test(substreams) schema-version + §31 regressions.
4. **Migrations added:** `024_add_runtime_event_scope.sql`, `025_add_deliberation_rooms.sql`.
5. **Final schema version:** 25.
6. **Room table names:** `deliberation_rooms`, `deliberation_room_memberships`, `delegate_room_presence`, `deliberation_room_messages`, `deliberation_room_cycle_budgets`, `room_participant_runtime`, `room_scheduler_decisions`, `room_wakes`, `document_workspace_links`, `delegate_action_opportunities`.
7. **Primary/unique keys:**
   `deliberation_rooms`: PK `id` · `deliberation_room_memberships`: PK `id` + UNIQUE `(room_id, delegate_id)` · `delegate_room_presence`: PK `(run_id, delegate_id)` + partial UNIQUE index `one_active_room_presence_per_delegate` (one active room per delegate) · `deliberation_room_messages`: PK `id` + UNIQUE `(room_id, room_seq)` (room sequence cannot duplicate) · `deliberation_room_cycle_budgets`: PK `id` + UNIQUE `(room_id, cycle)` · `room_participant_runtime`: PK `id` + UNIQUE `(room_id, delegate_id)` · `room_scheduler_decisions`: PK `id` + UNIQUE `(parent_session_id, cycle, decision_ordinal)` · `room_wakes`: PK `id` + UNIQUE `(room_id, delegate_id, cycle, wake_ordinal)` · `document_workspace_links`: PK `id` + UNIQUE `(document_id, room_id)` + partial UNIQUE index `document_primary_room_unique` (one active primary workspace per document) · `delegate_action_opportunities`: PK `id`.
8. **Run-scoping of exported room tables** (persistence-owned, `parent_join` where the child lacks `run_id`):
   direct `run_id`: `deliberation_rooms`, `delegate_room_presence`, `deliberation_room_messages`, `deliberation_room_cycle_budgets`, `room_participant_runtime`, `room_scheduler_decisions`, `room_wakes`, `document_workspace_links`, `delegate_action_opportunities`;
   join through `deliberation_rooms`: `deliberation_room_memberships`.
9. **Total orders:** `deliberation_rooms (created_step_seq, id)` · `deliberation_room_memberships (room_id, delegate_id, joined_step_seq, id)` · `delegate_room_presence (delegate_id)` (complete PK after run filter) · `deliberation_room_messages (room_id, room_seq, id)` · `deliberation_room_cycle_budgets (room_id, cycle)` (complete unique key) · `room_participant_runtime (room_id, delegate_id)` (complete unique key) · `room_scheduler_decisions (parent_session_id, cycle, decision_ordinal, id)` · `room_wakes (room_id, cycle, wake_ordinal, id)` · `document_workspace_links (document_id, linked_at_step_seq, id)` · `delegate_action_opportunities (created_step_seq, id)`.
10. **Delegate session-trace total order:** `provider_messages.created_at, message_order, id` (was `created_at, message_order`).
11. **Votes total order:** `ballots.created_step_seq, ballots.id, votes.delegate_id, votes.id` (was `ballots.created_step_seq, votes.delegate_id`).
12. **Centralized registry:** `packages/persistence/src/index.ts` — `EXPORT_TABLES` (`ExportTableKey`/`ExportTableDescriptor`, 40 descriptors) + `tableRows(runId, key: ExportTableKey)`. `packages/export/src/index.ts` iterates descriptors; all reads inside one read transaction (§17).
13. **No caller-supplied order columns:** the old `tableRows(runId, table, orderBy)` signature is gone; `tableRows` takes only an `ExportTableKey`. Unit test `tests/unit/export-descriptors.test.ts` proves an unknown descriptor key throws and no arbitrary order columns are accepted.
14. **Tied-row determinism:** `tests/integration/export-determinism.test.ts` inserts deliberate ties (same `created_at`, same `message_order` across invocations, same `cycle` across rooms, same delegate in different ballots), exports with `reverse_unordered_selects = OFF` then `ON`, and byte-compares content files — identical.
15. **Reverse-unordered-scan result:** byte-identical export content files under both pragma states (same test, §14).
16. **Cross-run child isolation:** `tests/integration/export-determinism.test.ts` exports run A and asserts no Phase-4 record (room/message/membership/opportunity/link) references run B; child tables without `run_id` are scoped through their parent room/document.
17. **Registered session kinds:** `moderated_caucus`, `unmoderated_caucus` (registry test asserts the exact set).
18. **COTW / presentation remain unavailable:** `session_kind_not_implemented` rulings still persist for `consultation_of_whole` and `present_draft_resolution` (`tests/integration/generic-motions.test.ts` — §31 regression updated: unmoderated valid, COTW and approved presentation still ruled out).
19. **Parent-cycle timing:** parent clock decrements exactly once per committed settlement (300 → 150 → 0 for the 300s / 2-cycle run); `substream.cycle_settled` count == 2; idle early-close does NOT consume parent time (unit + verifier invariant `parent_cycle_advances_exactly_once`).
20. **Maximum concurrent rooms observed:** 3 (`negotiation`, `bloc`, `document_workspace`) — at the scenario cap (clamp(ceil(12/4),2,6) = 3).
21. **Maximum concurrent calls per room:** 2 (scheduler `activeInvocationsPerRoom` cap; `selectRoomTurns` unit test + 21 eligible scheduler decisions in the completed run).
22. **Room sequence serialization:** messages append under a CAS guard (`UPDATE deliberation_rooms SET latest_room_seq=? WHERE id=? AND latest_room_seq=?`, changes must equal 1) inside the fenced commit; every room's `room_seq` is contiguous 1..n and unique; integration test + verifier invariant `room_sequence_continuous` / `room_event_sequence_agrees_with_message_sequence`.
23. **Stale retry result:** stale turns are never applied; the retry budget is capped at 1 per delegate per cycle (`stale_retries_used <= 1` asserted over all budget rows; happy-path run used 0).
24. **Ephemeral closure:** ephemeral rooms close with the parent session (`status = 'closed'`, `closed_step_seq` set) — integration + e2e + verifier.
25. **Persistent dormancy:** the persistent `document_workspace` room becomes `dormant` at session close — integration + e2e + verifier (`persistent_room_becomes_dormant`).
26. **Canonical document workspace:** one working paper (`committee_documents`, `working_paper`, r0 → r1) edited through its canonical room only: 2 committed `add_clause` operations, every operation's `room_id` == the room holding the primary `document_workspace_links` row; write authority enforced in settlement.
27. **Public privacy:** private room content never reaches the public stream — `substream.message_committed` / `membership_changed` / `presence_changed` / `document.operation_*` are `delegate_private` and excluded from public/system views; transcript contains no room message text (integration + e2e + verifier invariant `private_event_absent_from_public_projection`).
28. **Invite-only discovery:** the invite-only `bloc` room is absent from the public lobby (2 rooms) and present in the operator lobby (3); its `room_opened` milestone is `delegate_private` (e2e + API test).
29. **`substream:verify`:** exit 0 — 17/17 invariant lines, `substream:verify ok (3 rooms, 17 invariants)`.
30. **Injected-corruption verifier result:** `tests/integration/substream-projection.test.ts` corrupts a message row (UPDATE text) and asserts the verifier reports the room mismatch with `ok: false`; restoring the row returns to `ok: true`.
31. **Lint:** `pnpm lint` — 0 errors.
32. **Typecheck:** `pnpm typecheck` — 0 errors.
33. **Unit tests:** `pnpm test` — 16 files, 172 tests, all passed.
34. **Integration tests:** `pnpm test:integration` — 40 files, 230 tests, all passed.
35. **Build:** `pnpm build` — success.
36. **Stream verifier:** `pnpm stream:verify` — exit 0.
37. **Substream verifier:** `pnpm substream:verify` — exit 0 (see §29).
38. **Scenario validation:** `pnpm scenario:validate` — paros-2024, smoke-paros, motion-matrix, substream-2024 all valid.
39. **Mock smoke:** `pnpm mock:smoke` — run completed.
40. **Production E2E:** `pnpm test:e2e:prod` — 58 tests, all passed (incl. 3 Phase-4 substream specs: unmoderated motion → session → 3 rooms → invite-only hidden from public lobby; workspace ops + budgets + members in operator room view; live room conversation updates).
41. **GitHub Actions run:** [run 31118695497](https://github.com/MorganJhn/mun-simulator/actions/runs/31118695497) on PR [#1](https://github.com/MorganJhn/mun-simulator/pull/1).
42. **Final `quality` status:** (see CI run).
43. **Final `phase4-integration` status:** (see CI run).
44. **Final `e2e` status:** (see CI run).
45. **Final `CI Gate` status:** (see CI run).
46. **Branch protection:** enabled on `main` via the GitHub API — required status check `CI Gate` (strict, branch must be up to date); force pushes and deletions blocked.
47. **Remaining Phase 5+ deferrals (unchanged, §53):** consultation-of-the-whole handler, draft-resolution presentation, presentation Q&A, chair command transport, chair adjournment UI, amendments, substantive voting, cross-committee document transfer, multiple nested parent sessions, unbounded direct messaging, production multi-audience export redesign.

## Acceptance gates

- **§47 core:** 3 rooms negotiate concurrently ✓ · every room ordered (contiguous room_seq) ✓ · one delegate never actively occupies two rooms ✓ · parent session terminates deterministically ✓ · one working paper edited through its canonical room ✓ · private room content never reaches the public stream ✓.
- **§48 export:** total orders everywhere ✓ · persistence-owned descriptors ✓ · no caller-supplied order columns ✓ · deliberate ties export identically ✓ · Phase-4 tables in the snapshot export ✓ · child rows run-scoped ✓ · no cross-run leakage ✓ · scope/room_seq exported ✓ · `record_state = committed` ⇒ authoritative ✓ · one export = one snapshot ✓.
- **§49 privacy:** authorization before retrieval ✓ · invite-only hidden ✓ · private messages never public ✓ · public stream = sanitized milestones only ✓ · cross-run room ids rejected (404) ✓ · deterministic test data only ✓ · no tokens/secrets in logs ✓.
- **§50 verification:** `pnpm substream:verify` exists ✓ · replays authoritative scoped events ✓ · compares canonical projections ✓ · detects injected mismatch ✓ · exits nonzero on mismatch ✓ · Phase-4 e2e on the production bundle ✓ · e2e fails when no tests are discovered ✓ · GitHub Actions final run green (see §41-45) ✓ · `CI Gate` is the required branch check ✓.

## Notes

- Commit boundary for the exports hardening is preserved (§51): the
  `feat(export)` registry commit and the determinism/substream-export test
  commit are separate from the Phase-4 feature commits.
- Room documents reuse the authoritative Phase-3 substrate
  (`committee_documents`/`revisions`/`operations`/`conflicts`/`locks`/`roles`/
  `comments`); `document_workspace_links` is the only new document
  association. Room discussion is never a document revision.
- `committee_documents.primary_room_id` cannot be FK'd by ALTER in SQLite;
  enforced at the application layer, by the verifier, and by the
  `document_workspace_links` FK (documented decision).
