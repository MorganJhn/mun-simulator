# Preparation

Pre-committee phase: delegates research, write position papers, and reach the readiness gate before conference opens.

## Sub-features

- prep-overview: `GET /api/v1/runs/:runId/preparation` per-delegate task state.
- prep-feed: `GET .../preparation/feed?delegateIds=A,B&after=&limit=` staged research events.
- prep-commands: `POST .../preparation/commands` (pause/continue/nudge/extend_budget/accept_incomplete/return_for_revision/approve_review).
- position-paper: `GET .../delegates/:id/position-paper`, `POST .../revisions`, `POST .../submit`.
- research-bank: `read/write_research_bank`, `search_sources`, `read_source` tools during prep turns; `read/write_conference_notes` carry prep into conference; `end_preparation` exits prep when the readiness gate passes.

## How to get to it (user POV)

Operator opens workspace → preparation view (`#preparation`, PreparationSurface): Agent observatory surface with per-delegate cards (research_foundation → position_paper → conference_notes → final_readiness; Ready—prep status) — click a delegate for its feed and paper draft. Card actions: Nudge (per-delegate textarea + task select), extend budget, return for revision, approve review. Activity action buttons per item (Searched for sources, Read a source, Web Search, Reviewed/Updated research notes, Write Position Paper, Requested preparation completion). Find delegate search; deterministic Monitor scheduler line; provider banner alert when provider runs lack credentials. Delegate (API/tools) reads its own tasks and edits its paper via `write_position_paper`. (Card layout, Nudge inputs, action buttons verified in live DOM.)

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v1/runs/<id>/preparation
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/runs/<id>/preparation/feed?delegateIds=<a>&limit=50"
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"commandId":"c1","action":"nudge","delegateIds":["<a>"],"task":"position_paper","expectedStepSeq":12,"expectedPhase":"preparation"}' \
  $BASE/api/v1/runs/<id>/preparation/commands
```

- `prep-llm-monitor` tests are the crucible: approve_review only passes the verify gate when criteria hold.
- `accept_incomplete` is the escape hatch; assert it records who accepted, not silent progress.

## Gotchas

- Feed requires `delegateIds`; empty result with wrong ids is `200`, not `404` — check ids first.
- `return_for_revision` + `approve_review` need matching task state or they `409`.
- Position-paper submit is operator-surfaced; the delegate tool `write_position_paper` is the in-sim path — test the one your change touches.
- Prep advances (`play_next` from the prep commandbar, spacebar) stay on the preparation view; the conference view opens only once the run phase actually leaves prep.
- Mobile keeps the prep commandbar controls in one horizontal row (exception to the single-column mobile rule).
