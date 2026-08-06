-- Phase 1: committee session kernel — durable session history.
-- Historical sessions live here; runs.state_json holds only the active one.
CREATE TABLE IF NOT EXISTS committee_sessions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  session_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,

  topic TEXT NOT NULL,
  total_seconds INTEGER NOT NULL,
  remaining_seconds INTEGER NOT NULL,

  origin_type TEXT NOT NULL,
  origin_ref_id TEXT,

  suspended_phase TEXT NOT NULL,
  return_phase TEXT NOT NULL,

  config_json TEXT NOT NULL,
  final_state_json TEXT,

  opened_step_id TEXT
    REFERENCES resolution_steps(id),
  closed_step_id TEXT
    REFERENCES resolution_steps(id),

  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS
  one_open_session_per_run
ON committee_sessions(run_id)
WHERE status IN ('opening', 'active', 'closing');

CREATE INDEX IF NOT EXISTS
  committee_sessions_run_status
ON committee_sessions(run_id, status);
