-- Version 24: runtime-event scope (Phase 4 — deliberation substreams).
--
-- The stream_seq remains globally monotonic; `room_seq` is monotonic within
-- one room. `scope`/`scope_id` let the substream verifier replay exactly the
-- events of one room without deriving ordinals from export positions.

ALTER TABLE runtime_events
  ADD COLUMN scope TEXT NOT NULL
  DEFAULT 'committee';

ALTER TABLE runtime_events
  ADD COLUMN scope_id TEXT;

ALTER TABLE runtime_events
  ADD COLUMN room_seq INTEGER;

CREATE INDEX IF NOT EXISTS runtime_events_room_sequence
ON runtime_events(
  run_id,
  scope,
  scope_id,
  room_seq
);
