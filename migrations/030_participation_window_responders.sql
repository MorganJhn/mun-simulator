-- §remediation 8.2/8.3: participation windows expose the required responder
-- set so the authorized UI can show which delegates must still act, and the
-- settlement state machine gains the `expired` terminal state (forced
-- closure or policy abandonment). The received set is derived from
-- validated/consumed submissions (the authoritative responder records), so
-- no mirror column is stored.
--
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt with the
-- widened status CHECK; `revision` (migration 028) is carried over in place.

CREATE TABLE participation_windows_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  kind TEXT NOT NULL,
  phase TEXT NOT NULL,
  session_id TEXT,

  settlement_policy TEXT NOT NULL,
  status TEXT NOT NULL,

  opened_step_id TEXT REFERENCES resolution_steps(id),
  closed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  revision INTEGER NOT NULL DEFAULT 1,
  required_delegate_ids TEXT NOT NULL DEFAULT '[]',

  CHECK (kind IN ('motion_intent', 'procedural_vote', 'floor_request', 'recognized_speech', 'substream_room_turn', 'document_action', 'presentation_question', 'presentation_answer')),
  CHECK (settlement_policy IN ('all_required', 'deadline', 'chair_closes')),
  CHECK (status IN ('open', 'ready_to_settle', 'settling', 'settled', 'cancelled', 'expired'))
);

INSERT INTO participation_windows_new (id, run_id, kind, phase, session_id, settlement_policy, status, opened_step_id, closed_step_id, created_at, updated_at, revision)
SELECT id, run_id, kind, phase, session_id, settlement_policy, status, opened_step_id, closed_step_id, created_at, updated_at, revision FROM participation_windows;

DROP TABLE participation_windows;
ALTER TABLE participation_windows_new RENAME TO participation_windows;

CREATE INDEX IF NOT EXISTS participation_windows_run_status
ON participation_windows(run_id, status);
