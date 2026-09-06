# Substreams and COTW

Informal negotiation rooms (unmoderated caucus / committee-of-the-whole): lobby, rooms, messages, members, actions and submissions.

## Sub-features

- lobby/room: `GET .../substreams`, `GET .../substreams/:roomId` (delegate_private vs operator_audit).
- messages/members: `GET .../substreams/:roomId/messages|members` with paging.
- actions: `POST .../substreams/:roomId/actions` (floor, phase moves).
- submissions: `POST .../substreams/:roomId/submissions` (COTW speeches via `request/give_cotw_floor|speech`, `submit_room_turn`).
- verifier: `pnpm substream:verify` checks projection continuity.

## How to get to it (user POV)

Operator workspace → SubstreamRoom / SubstreamMembers: room list with membership, message pane, admit/close controls. Delegate (API/tools): lobby listing, room thread, request-floor → speak via `request/give_cotw_floor|speech`. COTW sessions interleave with formal procedure; the workspace shows which session is live. Surfaces: Substreams lobby + Substream room (`view-models/workspace.ts`); back navigates room → lobby.

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/substreams
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v2/runs/<id>/substreams/<room>/messages?limit=50"
pnpm tsx apps/cli/src/index.ts substream:verify
```

- Delegate audience sees only member rooms; operator sees all — assert both.
- `cotw-session` integration test is the crucible for floor → speech → settle ordering.

## Gotchas

- Message paging is cursor-based; `limit` without cursor replays from head — pin cursors in automation.
- Room actions are session-fenced like submissions; stale stepSeq `409`s.
- Substream projection has its own verifier; `stream:verify` passing does not imply substreams pass.
