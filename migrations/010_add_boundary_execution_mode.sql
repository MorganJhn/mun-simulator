-- Version 10: extend run_control.execution_mode with 'boundary' (§16.4, §22).
-- SQLite cannot alter CHECK constraints, so rebuild the table in place.
ALTER TABLE run_control RENAME TO run_control_v10_old;

CREATE TABLE IF NOT EXISTS run_control (
  run_id                  TEXT PRIMARY KEY REFERENCES runs(id),

  desired_state           TEXT NOT NULL CHECK (desired_state IN ('paused','running')),
  execution_mode          TEXT NOT NULL CHECK (execution_mode IN ('manual','continuous','boundary')),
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

INSERT INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at)
  SELECT run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at FROM run_control_v10_old;

DROP TABLE run_control_v10_old;
