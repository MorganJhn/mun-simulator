# Conference procedure

Formal committee procedure: motions, GSL (speakers list), roll call, points, speeches, and participation windows.

## Sub-features

- motions: `GET /api/v2/runs/:runId/motions[/:motionId]`; delegate `raise_motion`; generic + motion-gate variants.
- gsl: delegate request/cancel/speech; operator approve/remove/recognize/close (`/api/v1/runs/:runId/gsl/*`).
- roll-call: delegate get/respond, operator close (`/api/v1/runs/:runId/roll-call/*`, `submit_roll_call` tool).
- points: `raise_point` / `answer_point` tools; chair rules.
- participation: `GET .../opportunities`, delegate `POST .../opportunities/:id/submissions` with expectedStepSeq/Phase/Session.
- votes-turns: `cast_vote` (procedural + substantive), `end_turn`; operator tool twins `approve_gsl`, `remove_gsl`, `recognize_gsl_speaker`, `close_roll_call` mirror the GSL/roll-call routes.
- sessions/questions: `GET .../sessions/:sessionId/questions`.

## How to get to it (user POV)

Operator workspace → conference view (`#conference`): GSLQueuePanel (queue, recognize, approve/remove), RollCallStrip (open responses, close), MotionInspector (raise/rule), participation windows list, RoomTurnBudget spend meter. Delegate (API/tools): request floor, give speech, respond to roll call. ChairControlPanel rules on motions and points.

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/motions
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"delegateId":"<d>"}' $BASE/api/v1/runs/<id>/gsl/recognize
curl -XPOST -H "Authorization: Bearer $TOKEN" $BASE/api/v1/runs/<id>/roll-call/close
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/opportunities
```

- Delegate-class routes accept any authenticated principal — operator bearer reads succeed. `403` hits grant-enforced writes only (cross-delegate forgery; see chair-security/participation-forgery tests).
- GSL percent-vs-fixed allocation is scenario policy; both variants must resolve without starving the queue.

## Gotchas

- GSL recognize/approve/remove each take different body shapes; wrong shape is `400`, wrong phase is `409`.
- `gsl-resume-on-motion-failure`: a failed motion must not strand an open GSL speech — assert resume.
- Submissions carry `expectedStepSeq` fencing; stale submissions `409` — re-read opportunities first.
