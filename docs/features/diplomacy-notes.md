# Diplomacy notes

Back-channel negotiation: direct delegate-to-delegate notes, bloc channels, and crisis updates with responses.

## Sub-features

- direct-notes: `GET /api/v2/runs/:runId/notes?delegateId=&otherDelegateId=&activityId=`, `POST .../notes` (operator send), delegate `send/read_direct_note(s)`.
- channels: `read_diplomatic_channels` / `send_channel_message` (bloc building).
- backroom-diplomacy: chair-timed backroom rounds (`run.config.diplomacy` = enabled/intervalTurns/delegatesPerRound). Every `intervalTurns` formal turns the engine pauses one stable seeded chunk of the roster (`diplomacyCursor` rotation, 1-member tail folds forward) into `backroom_diplomacy`, opens ONE persistent channel per group (deterministic id, inserted pre-loop so the CHANNELS prompt sees it), each participant sends once via `send_channel_message` (executed at commit via `CommitEffects.channelMessages` bound to the committing step), then the engine returns to the captured phase. Disabled by default. Pin: `tests/integration/backroom-diplomacy.test.ts`.
- crisis: `read_crisis_updates`, `submit_crisis_response` tools. Tool-only surface — cover via `fault_injection` profile runs and mark UI gaps explicitly.
- note-exchange session record: notes persist into the session record for audit.

## How to get to it (user POV)

Operator workspace → inspector notes tab: filter by delegate pair or activity, read thread (CorrespondenceThread), send as any delegate (operator override records sender + operator principal). Delegate (API/tools): direct-note inbox, bloc channels, and crisis updates via `read_crisis_updates` / `submit_crisis_response` (tool-only; no dedicated panel). Crisis updates arrive as committee-wide interrupts.

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v2/runs/<id>/notes?delegateId=<a>&otherDelegateId=<b>"
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"senderDelegateId":"<a>","recipientKind":"delegate","recipientJson":"{\"delegateId\":\"<b>\"}","text":"Caucus at 3?"}' \
  $BASE/api/v2/runs/<id>/notes
```

- Delegate-submission-auth tests gate this: a delegate cannot forge another sender — `403`, operator can with audit attribution.
- Note-exchange session-record test is the crucible for persistence into exports.

## Gotchas

- `recipientJson` is a JSON-encoded string, not an object — raw object bodies `400`.
- Crisis responses are phase-gated; submitting outside the crisis window `409`.
- Notes are delegate_private by default; operator_audit sees all — same privacy-matrix rule as documents.
