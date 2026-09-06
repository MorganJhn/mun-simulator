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

Operator opens web → Runs page (`#runs`, header OPERATIONS DESK / Simulation library, sub 'Open a committee run or prepare a new scenario'): stat chips RUNS / ACTIVE / SCENARIOS; actions New run ('Choose a scenario and execution mode'), Load runs, Import scenario (`.mun-scenario.json` picker), Create scenario, Document templates; SCENARIO LIBRARY panel (scenario card with Edit scenario + Create run from scenario); Saved runs panel with search ('Search name or run id'), Status / Mode / Scenario / Sort selects, runs table (Run, Status, Phase, Mode·model, Step, Updated, Action, More) with per-row Resume run / Open workspace + More actions menu (Details → RunDetailsSheet, Copy run ID, Export trace); filter-no-match empty state with Clear filters; footer status line (run status + committed step). Create Run sheet (side-sheet 'Create run'): Scenario select + card; Execution mode radios (Deterministic mock / Provider); Mock profile radios (Happy path / No action / Fault injection); per-country model selects; Seed + Generate; 3 snapshotted template selects; Private messaging Rotate / All-delegates + interval; Backroom diplomacy interval + participants; Limits and advanced numbers; Chair + Monitor model selects; Monitor deterministic / LLM radios + Open Monitor settings; Cancel / Review run; 'Configuration validated' + snapshot note. RunDetailsSheet: Scenario, Run status, Resolver configuration, Limits and concurrency, Audit and integrity, Export artifacts, Recovery state + Close / Open workspace / Resume / Export trace. TemplateManager ('Document templates'): DRAFT RESOLUTION / POSITION PAPER / WORKING PAPER groups, New from default, card editor (TYPE / PAGE / TYPEFACE / MARGINS, block list, SELECTED BLOCK panel). Header Command (Ctrl+K) palette: Navigation, Run controls (next step Space, pause Shift+Enter, stop P executing-only, Auto-run), Utilities (Export run). Header More menu: Diagnostics, Export run, Integrity details, Run configuration, Settings. Selecting a run opens the committee workspace; RunControlPanel offers pause-after-step, single-step (`play_next`: exactly one step, budget 0), stop, and AUTO text-button for continuous `start_auto`. Journey panel shows the tree-branch node graph (Preparation Phase / Committee Session X[.Y] names, active node colored, no predicted nodes) plus one sticky action bar (rollback, Load State via the historical cursor, Continue/Complete, voting slate); the graph pans by drag (pointer + mobile touch). RunStartReview confirms creation, WorkspaceQuietState is the no-run empty state. CLI equivalent: `run create`, `run step`, `run auto`, `run pause|stop`, `run recover`.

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
- Rollback works from failed runs: the checkpoint row is branch-scoped, conference failure never poisons prep; `failure_json` is cleared and the new branch resumes paused.

## Gotchas

- Provider snapshot is frozen at creation; later Settings changes do not affect existing runs.
- `run auto` on a provider run spends money; prefer mock for automation.
- Control intents are short-lived and fenced by worker lease — a stale `expectedStepSeq` gets `409`, re-read `GET control` and retry.
- CLI `run resume` is advertised in usage but unhandled (exit 2) — use `run recover` / `run:recover`. Colon forms (`run:create`, `run:list`, `run:show`, `run:events`, `run:export`, `run:recover`) mirror space forms.
- Layout/a11y probes (`accessibility`, `narrow-navigation`, `no-overflow`, `shell`, `mobile-shell` specs) have no dedicated area file; run with `npx playwright test accessibility narrow-navigation no-overflow shell mobile-shell` on any shell/chrome change.
- Default scenario root holds only `undp-waste-trade-2025`; fixture ids (paros-2024, …) need `MUN_SCENARIO_ROOT=tests/fixtures/scenarios`.
