# Stream and live

The public committee record and its live delivery: snapshot, incremental updates, anchor, SSE, transcript, and operator observability (activities/traces/steps).

## Sub-features

- stream: `GET /api/v2/runs/:runId/stream` (operator_audit snapshot), `GET .../stream-updates?after=&limit=`, `GET .../stream-anchor?stepSeq=`.
- live: `GET /api/v2/runs/:runId/live` (SSE, needs short-lived HMAC stream ticket from `POST /api/v1/runs/:runId/stream-ticket`, TTL 5s–1h; cursor-ahead replays `409`), polling-publisher fallback.
- transcript: `GET /api/v1/runs/:runId/transcript` (operator-only route; filters EVENT rows via `events(runId,'public')` — no anonymous transcript exists) vs `GET .../events` (full); `read_transcript` is the delegate in-sim reader.
- observability: `GET .../activities/:id`, `.../activities/:id/trace`, `.../steps/:stepId`, invocations/provider-calls/tool-calls/context views.
- diagnostics-panels: DiagnosticsPanel (`#diagnostics` page, tabs State / Context / Calls / Integrity): state cards + phase/speaker/caucus + Raw state viewer; context utilization table per delegate (tokens, thresholds, compactions); calls filters (delegate/reason/status/search/tools checkbox) + virtualized message list + zero-calls empty state; integrity report view. SessionHistoryPanel and PublicEventInspector for session record and public-event drill-down. (Tabs + panels verified in live DOM.)
- verifiers: `pnpm stream:verify` (projection vs committed steps in a temp copy).

## How to get to it (user POV)

Operator workspace → committee stream pane (virtualized transcript), StreamSearchJump, ActivityInspector/ActivityTraceInspector/StepInspector for the why behind each moment. RunDetailsSheet shows integrity + verify shortcuts. Live updates arrive over SSE; reconnect replays from the anchor. CommandPalette (Ctrl+K): Navigation (registry/scenario/conference/preparation/diagnostics ± tabs/settings), Run controls (next step Space, pause Shift+Enter, stop P disabled unless executing, auto-run), Utilities (Export run); arrows/Home/End + Enter to run.

## Driving it with API and CLI

```bash
T=$(curl -s -XPOST -H "Authorization: Bearer $TOKEN" $BASE/api/v1/runs/<id>/stream-ticket | python3 -c 'import sys,json;print(json.load(sys.stdin)["ticket"])')
curl -N -H "Authorization: Bearer $TOKEN" "$BASE/api/v2/runs/<id>/live?ticket=$T"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v2/runs/<id>/stream-updates?after=0"
pnpm tsx apps/cli/src/index.ts verify
```

- CLI `stream rebuild` / `stream moments` (projection rebuild + snapshot) are CLI-only; no HTTP equivalent.

- Live-publication-order, projection-gap-recovery, and stream-sse-transcript tests are the crucible trio.
- Public transcript excludes non-EVENT rows; operator_audit stream includes control/diagnostic moments — never expose the latter publicly.

## Gotchas

- SSE accepts the operator bearer directly; the ticket param exists for header-less clients (EventSource). All auth failures are `403` — no `401` exists.
- `stream-updates?after=` is a stepSeq cursor, not a timestamp — wall-clock polling skips rows.
- Never reconstruct provenance by parsing ids; use activity detail + trace endpoints.
