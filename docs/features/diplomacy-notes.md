# Backroom diplomacy — converged onto substream (2026-09-07)

Substream deliberation rooms ARE the backroom. The old
`diplomatic_channels` agent path (commit 673bca2) is retired;
`diplomatic_channels` tables and tools remain for the **operator notes
workspace only**. Converged in four commits:

- **C1 15fe554** — presence cost. Room reads floor at the join
  watermark (`entered_at_room_seq`) via `listMessagesPage`; a delegate
  with `active_room_id` set gets `New public events: None.` instead of
  the public tail (`prompt-context.ts`). Leaving the floor now costs
  main-room awareness; late joiners cannot back-read the transcript.
- **C2 e91857e** — groupchat surface. `ROOM_CONTEXT` carries a
  watermarked chat-style `transcript` (last 10, `{seq, sender, text}`);
  the lobby (`discoverableRooms`) lists all active rooms including
  `invite_only` (access flag shown, members hidden); new read tool
  `read_room_messages {room_id, after_seq?, limit?}` — membership-gated,
  watermark-clamped paged history.
- **C3 108e88d** — engine convergence. `backroom_diplomacy` rounds run
  ON deliberation rooms: one deterministic `bloc`/`invite_only` room per
  cursor group (`backroomRoomId` = sha over sorted members; re-entry
  reuses it), memberships + presence written pre-loop against the LAST
  COMMITTED step (lineage JOIN gotcha: future-step rows are invisible
  to the round's own prompts), messages via `CommitEffects.roomMessages`
  (step FK, CAS-serialized). Round tools are now `read_room_messages` +
  `submit_room_turn`; `send_channel_message` staged branch and
  `CommitEffects.channelMessages` deleted. Prompt shows
  `BACKROOM_CONTEXT` (room, members, transcript, lobby). Scheduler
  unchanged: `run.config.diplomacy` (intervalTurns/cursor/return phase).
- **C4 a24c806** — solo-room auto-kick. `sweepSoloRooms` at cycle
  settlement: any active/forming room with exactly one member gets the
  occupant kicked (leave + presence clear) and the room `idle_for_cycle`;
  guest-only splits are not solo. Runs before the early-idle check, so a
  swept-clean session closes naturally.

## Status / next steps

- Pinned by `tests/integration/c1-presence-cost.test.ts`,
  `c2-groupchat-surface.test.ts`, `c3-backroom-rooms.test.ts`, and the
  reworked `backroom-diplomacy.test.ts`; unit `solo-room-sweep.test.ts`.
- **Deferred**: co-delegation (one co-del stays on the floor while the
  other is in the backroom) — add only when live runs show backroom
  camping. Invariant slot: `presenceAllowsEntry`.
- **Not yet exercised on a live provider run** (mock-proven only);
  next step when unshelved: live mock run watching a full round in the
  rooms path, then a real-provider run.

# Diplomacy notes

Back-channel negotiation: direct delegate-to-delegate notes, substream
backroom rooms (above), and crisis updates with responses.

## Sub-features

- direct-notes: `GET /api/v2/runs/:runId/notes?delegateId=&otherDelegateId=&activityId=`, `POST .../notes` (operator send), delegate `send/read_direct_note(s)`.
- backroom rooms (substream): see top section — scheduled rounds on deliberation rooms + free enter/leave via `enter_room`/`leave_room`/`create_room` room actions.
- crisis: `read_crisis_updates`, `submit_crisis_response` tools. Tool-only surface — cover via `fault_injection` profile runs and mark UI gaps explicitly.
- note-exchange session record: notes persist into the session record for audit.

## How to get to it (user POV)

Operator workspace → inspector notes tab: filter by delegate pair or activity, read thread (CorrespondenceThread), send as any delegate (operator override records sender + operator principal). Delegate (API/tools): direct-note inbox, backroom rooms via room actions + `read_room_messages`, and crisis updates via `read_crisis_updates` / `submit_crisis_response` (tool-only; no dedicated panel). Crisis updates arrive as committee-wide interrupts.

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
- Pre-loop backroom room writes must use `run.stepSeq` (NOT stepSeq+1) — lineage-scoped room reads JOIN `resolution_steps`.
