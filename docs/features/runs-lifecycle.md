# Runs lifecycle

Create runs, inspect them, and drive the run state machine (pause/resume/stop/step/auto) plus the journey guard.

## Sub-features

- run-create: `POST /api/v1/runs` with scenarioId, seed, mode (mock|provider), mockProfile, provider snapshot.
- run-list-get: `GET /api/v1/runs`, `GET /api/v1/runs/:runId`, state/steps/events views.
- run-control: `POST /api/v2/runs/:runId/control` (play_next/start_auto/pause_after_step/stop_now/recover), `GET control` view; per-run `GET /api/v2/runs/:runId/health`.
- stepping: CLI `run step`, `run auto`, `run boundary` (`run to-pause` alias), `run inspect`; journey reads `GET .../journey`, `GET .../journey/nodes/:nodeId` + mutations continue/complete/rollback/voting-slate.
- run-commands: `POST /api/v1/runs/:runId/commands` (e.g. export), idempotency-key fenced.
- delegates-view: `GET /api/v1/runs/:runId/delegates`, per-delegate debug view.

## How to get to it (user POV)

Operator opens web → Runs page (`#runs`) lists runs with status (Live/Paused/Completed/Failed). Create Run sheet picks scenario, seed, mock vs provider profile. Selecting a run opens the committee workspace; RunControlPanel offers pause/resume/stop/step. Journey panel offers continue/complete/rollback. AppHeader + CommandPalette frame navigation, RunStartReview confirms creation, WorkspaceQuietState is the no-run empty state. CLI equivalent: `run create`, `run step`, `run auto`, `run pause|stop`, `run recover`.

## Driving it with API and CLI

```bash
export TOKEN=dev-operator-token BASE=http://127.0.0.1:4310
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v1/runs
pnpm tsx apps/cli/src/index.ts run create --scenario undp-waste-trade-2025 --mode mock --profile happy_path --seed local-seed
pnpm tsx apps/cli/src/index.ts run auto <run-id>
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: k1' \
  -H 'Content-Type: application/json' -d '{"action":"pause"}' $BASE/api/v2/runs/<run-id>/control
```

- Create asserts `201` + run view; duplicate `Idempotency-Key` returns the same run, never two.
- `GET .../state?stepSeq=N` pins a historical view; omit for latest.
- Journey rollback needs `checkpointId`; voting-slate needs `documentIds` (min 1).

## Gotchas

- Provider snapshot is frozen at creation; later Settings changes do not affect existing runs.
- `run auto` on a provider run spends money; prefer mock for automation.
- Control intents are short-lived and fenced by worker lease — a stale `expectedStepSeq` gets `409`, re-read `GET control` and retry.
- CLI `run resume` is advertised in usage but unhandled (exit 2) — use `run recover` / `run:recover`. Colon forms (`run:create`, `run:list`, `run:show`, `run:events`, `run:export`, `run:recover`) mirror space forms.
- Layout/a11y probes (accessibility, narrow-navigation, no-overflow, shell specs) have no dedicated area file; run them with any shell/chrome change.
- Default scenario root holds only `undp-waste-trade-2025`; fixture ids (paros-2024, …) need `MUN_SCENARIO_ROOT=tests/fixtures/scenarios`.
