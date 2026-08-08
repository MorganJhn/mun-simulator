# Stream Viewer — Blockers Handoff for Expert Debug

Date: 2026-08-08. Author: prior debugging session. State: committed with the in-progress F1/F2 stream-viewer work; one e2e flake unresolved.

## 1. The bug being chased

`tests/e2e/stream-viewer.spec.ts` (or the stream-viewer portion of the e2e suite) flakes: the **question_exchange moments never appear** when the web app is open during a mock run.

Reproduction (deterministic on this machine):

1. Boot e2e API (port 4412) + e2e vite (4413) with a **fresh** DB (kill stale servers first; see memory notes).
2. Run the mock run to completion (55 steps, `autoStart`), with the app open and polling the stream.
3. Inspect `var/playwright-4412.sqlite`:

| Run | App open | runtime_events | projection state | stream_moments | question_exchange |
|---|---|---|---|---|---|
| `run_752679ad…` | no | 2565 | (v4, seq 2565, gen 0) | 338 | 4 |
| `run_8adc06d8…` | yes | 2565 | (v4, seq 2565, gen 0) | **259** | **0** |

Same engine, same 55 steps, same 2565 runtime events, same projection version/generation. The projector's `last_stream_seq` reached 2565 in both — every event was "applied" — yet with the app open, **79–80 moments are missing**:

- `proceeding`: 11 present vs 63 (app closed). Present evt ids: 1–5, 44, 59, 65, 79, 94, 100; missing: 6–43, 45–58, 60–64, 66–78, 80–93, 95–99.
- `step_boundary`: 43 vs 55 (missing ≈ steps 31, 33, 36, 38, 39, 42, 43, 45, 48, 49, 51, 52, 54).
- `technical_notice`: 43 vs 55.
- `question_exchange`: 0 vs 4 (question events at stream seqs 1331, 1368, 1550, 1587, 2287, 2324, 2506, 2543 — runtime payloads verified to carry `"type":"document.question_selected"`).
- `activity`: 130 = 130 (no loss); `control_notice`: 31 vs 30.

Runtime event payloads are byte-identical in structure across runs (checked `proceeding.public_event_committed` at seq 1331: has `type: "document.question_selected"`, `questionId`, `committedStepId`, etc.). The projector's `apply()` for that event has no early return that could skip it (verified by reading `packages/application/src/stream-projector.ts` lines 160–630; `APPLY_CRASH` never appears in the API log).

Missing moments are **not contiguous blocks** — steps with boundaries present (37, 40, 53, 55) still lost their question moments. This looks like a **concurrency race**, not a deterministic filter.

## 2. What the app-open run does differently

- App subscribes to the live SSE stream → API calls `applyForSse(event)` per event, each inside its own `store.transaction` (projector.ts:83–93).
- App polls `streamSnapshot(runId, offset, limit, view)` → API calls `syncTo(runId, upto)` in its own transaction (projector.ts:70–90).
- Both paths write moments AND `setProjectionState` inside their transactions. No write-serialization between them beyond SQLite's writer lock. **Suspicion: projection-state regression** — SSE applies event N (state → N), a poll transaction that started earlier commits state → M < N, then a replay from M+1 re-applies already-applied events. The moment CAS (`WHERE excluded.last_stream_seq > stream_moments.last_stream_seq`, repositories.ts:465) should make re-application idempotent, but the create path reads `this.moments.get(momentId)` inside the transaction, which is NOT protected against the concurrent commit — a torn read can cause the upsert to be skipped or the state to advance without the moment write.

- Note: `applyForSse` also runs for app-closed runs (the command path publishes live updates internally — see `SSE_APPLY`/`BOUNDARY_APPLY` debug logs in the API log for run `run_752679ad…` too). So the race is specifically between **polling `syncTo`** and **live `applyForSse`**, which only happens when the app (or any stream poller) is open during the run.

## 3. Hypotheses tested and eliminated

1. **Moment IDs collide across runs** (mock scenario is deterministic). → ELIMINATED: no `stream_moments` row has >1 row per id; the mock generates per-run actor hashes (`act_60e614aa…` vs `act_a826b13f…`).
2. **Payload type mismatch** (question events lacking `type`). → ELIMINATED: payloads carry `type: "document.question_selected"`.
3. **Projector crash mid-apply** (`APPLY_CRASH`). → ELIMINATED: no crash in log; projection state still reached 2565.
4. **Rebuild wiped moments** (generation bump). → ELIMINATED: `projection_generation` stayed 0, no rebuild claims.
5. **Cross-run CAS regression** (upsert updating another run's rows). → ELIMINATED (see #1).

## 4. Where the expert should look next

1. `packages/application/src/stream-projector.ts` — `applyForSse` (line ~83) and `syncTo` (line ~70): transaction boundaries, `latestProjectedSeq` reads inside transactions, and `setProjectionState` semantics (is it a plain write or a CAS? — repositories.ts `setProjectionState`).
2. `packages/persistence/src/repositories.ts` — `SqliteStreamMomentRepository.upsert` (line ~450): the `ON CONFLICT … WHERE excluded.last_stream_seq > …` CAS and whether the create path can silently no-op under concurrency.
3. The e2e API's stream-snapshot route (`apps/api/src/routes/v2.ts`) and the live SSE handler — verify both call `syncTo`/`applyForSse` and whether any third path advances projection state without applying events.
4. Deterministic repro: with the API up, open a run in the web app (or just poll `GET /api/…/stream` in a loop from a script) while driving the mock run, then count `question_exchange` moments. The `var/playwright-4412.sqlite` from the last repro is still on disk with both runs for inspection.

## 5. Repro recipe (exact commands used)

```bash
export PATH=/opt/node-v22.17.0-linux-x64/bin:$PATH
# kill stale e2e servers, delete var/playwright-4412.sqlite, then:
pnpm --filter @mun/api dev:e2e   # port 4412, API log → /tmp/e2e-api.log
pnpm --filter @mun/web dev:e2e   # port 4413
# drive run to completion (mock scenario, autoStart, 55 steps) with app open
python3 - <<'EOF'
import sqlite3
db = sqlite3.connect('var/playwright-4412.sqlite')
r = db.execute("SELECT id FROM runs ORDER BY created_at DESC LIMIT 1").fetchone()[0]
print(db.execute("SELECT COUNT(*) FROM stream_moments WHERE run_id=? AND kind='question_exchange'", (r,)).fetchone())
EOF
```

Expected with app open: 0. Expected with app closed: 4.

## 6. Note on the committed work

Everything else in this commit (F1/F2 stream-viewer, participation inspector, substream room, corrective passes, migrations 033–038, integration/unit test updates) is believed complete and green per the last full gate run (11/11) before this debug session. The failing e2e is the `stream-viewer` question-exchange assertion only.
