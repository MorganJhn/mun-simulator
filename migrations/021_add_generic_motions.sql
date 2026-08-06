-- Version 21: generic motions (Phase 2). New table; legacy moderated rows
-- are backfilled by the persistence layer (canonical JSON + sha256 hashes
-- cannot be computed in SQLite SQL), inside the migration transaction.
CREATE TABLE IF NOT EXISTS motions_v2 (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  step_attempt_id TEXT REFERENCES step_attempts(id),
  activity_id TEXT REFERENCES activities(id),

  proposer_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  motion_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,

  validity TEXT NOT NULL,
  ruling_code TEXT,
  ruling_summary TEXT,

  created_step_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,

  CHECK (
    motion_type IN (
      'moderated_caucus',
      'unmoderated_caucus',
      'consultation_of_whole',
      'present_draft_resolution'
    )
  ),

  CHECK (
    validity IN (
      'valid',
      'invalid',
      'withdrawn'
    )
  )
);

CREATE INDEX IF NOT EXISTS motions_v2_run_step
ON motions_v2(run_id, created_step_seq);

CREATE INDEX IF NOT EXISTS motions_v2_run_validity
ON motions_v2(run_id, validity);
