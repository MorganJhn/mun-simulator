# Chair controls

Operator-as-dais: chair commands, capability discovery, controller assignment, and per-delegate guidance.

## Sub-features

- chair-commands: `POST /api/v2/runs/:runId/chair-commands` (rule on motions, manage floor, open/close sessions).
- chair-capabilities: `GET .../chair-capabilities` — what the current phase allows.
- controllers: `GET .../controllers`, `POST .../delegates/:id/controller` (agent|human|assisted + principalId + expectedStepSeq).
- guidance: `GET .../guidance`, `POST .../delegates/:id/guidance` (dais nudges a delegate).
- timeline-commands: timeline-command-service ordering guard for chair actions.

## How to get to it (user POV)

Operator workspace → ChairControlPanel (or PlayByPlayControlPanel): capability list for the phase, command buttons (open/close, rule in/out of order, recognize), controller switcher per delegate (agent/human/assisted), guidance via the Journey/Preparation surfaces (no dedicated composer). Disallowed commands render disabled with a reason, never hidden silently. Live-observed heading: Play-by-Play Control.

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/chair-capabilities
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: cc1' -H 'Content-Type: application/json' \
  -d '{"command":{"commandId":"cc1","action":"<action-from-chair-capabilities>"},"expectedStepSeq":<from-GET-control>,"expectedPhase":"conference","expectedControlRevision":<n>,"expectedActiveSessionId":null}' $BASE/api/v2/runs/<id>/chair-commands
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"controllerType":"human","expectedStepSeq":42}' $BASE/api/v2/runs/<id>/delegates/<d>/controller
```

- Chair-command tests gate this: unauthenticated/delegate callers get `403`; wrong-phase commands get `409` with the capability reason.
- Controller switch to `human` parks the agent loop; switch back to `agent` resumes — assert both directions.

## Gotchas

- Always read `chair-capabilities` first; hardcoding command types across phases produces false `409`s.
- `expectedStepSeq` on controller assignment prevents lease races — stale values `409`, re-read `GET control`.
- Guidance text caps at 4000 chars; longer is `400`.
