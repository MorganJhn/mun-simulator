-- Version 7: persistent run control and worker fencing (revision directive §6.7, §16).
CREATE TABLE IF NOT EXISTS run_control (
  run_id                  TEXT PRIMARY KEY REFERENCES runs(id),

  desired_state           TEXT NOT NULL CHECK (desired_state IN ('paused','running')),
  execution_mode          TEXT NOT NULL CHECK (execution_mode IN ('manual','continuous')),
  remaining_step_budget   INTEGER,
  pause_after_step        INTEGER NOT NULL DEFAULT 0,
  stop_requested          INTEGER NOT NULL DEFAULT 0,

  control_revision        INTEGER NOT NULL DEFAULT 0,

  worker_owner            TEXT,
  worker_epoch            INTEGER NOT NULL DEFAULT 0,
  lease_expires_at        TEXT,
  heartbeat_at            TEXT,

  active_attempt_id       TEXT REFERENCES step_attempts(id),
  updated_at              TEXT NOT NULL
);
