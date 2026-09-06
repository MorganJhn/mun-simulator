# Delegate access

Authenticated delegate surface: tokens, procedural view, and fenced opportunity submissions. The trust boundary of the whole harness.

## Sub-features

- delegate-auth: per-delegate grants from the assignment store (never headers); `X-MUN-Delegate` selects among the caller's grants, so an operator bearer may impersonate any roster delegate. `securityClass: 'delegate'` routes reject cross-delegate forgery. `internal_e2e` routes (`script-motions`, `seed-draft-resolution`) need `MUN_E2E=1` + operator token. Caller/audience matrix: see README.
- procedural-view: delegate-scoped state (floor, queue position, entitled docs/rooms) via delegate-procedural-view; `inspect_current_state` tool reads it in-sim.
- submissions: opportunity submissions, GSL request/cancel/speech, roll-call responses, substream actions — all stepSeq/phase/session fenced. Operator `GET .../submissions` lists all delegate submissions.
- delegate-control: operator pause/continue per delegate via `POST .../preparation/commands` (`pause`/`continue` + `delegateIds`), durable across restarts.

## How to get to it (user POV)

No delegate web UI exists — the browser app is operator-only. An authenticated delegate works through API routes and tool calls (procedural prompts: speak / respond / submit; entitled rooms and documents). Operator sees all delegates in DelegateRoster + DelegateInspector and can pause, nudge, or take over any one.

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer <delegate-token>" $BASE/api/v1/runs/<id>/roll-call
curl -H "Authorization: Bearer <delegate-token>" $BASE/api/v1/runs/<id>/gsl
curl -XPOST -H "Authorization: Bearer <delegate-token>" -H 'Idempotency-Key: s1' -H 'Content-Type: application/json' \
  -d '{"delegateId":"<self>","actionType":"give_speech","payload":{},"expectedStepSeq":42,"expectedPhase":"conference","expectedSessionId":null,"expectedOpportunityRevision":3,"expectedContextVersion":1}' \
  $BASE/api/v2/runs/<id>/opportunities/<opp>/submissions
```

- Participation-forgery, delegate-submission-auth, and chair-security tests are the crucible: wrong-delegate sender `403`; operator bearer reads pass, grant-enforced writes reject.
- Human-control test covers agent→human→agent handoff without losing queue position.

## Gotchas

- `GET /health` is the only anonymous route; everything else without a token is `403`, not `401` — assert accordingly.
- Fencing fields (`expectedStepSeq/Phase/SessionId/OpportunityId`) are mandatory; omitting them is `400`, stale values `409`.
- Delegate pause is durable: paused delegates stay parked across API restarts until continued.
