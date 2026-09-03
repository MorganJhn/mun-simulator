-- 081: one hold vocabulary — split revision counters, unify execution control, drop command_leases.
--
-- (a) run_control.control_revision splits in two: state_revision moves only
-- on execution-intent changes (desired_state/budget/pause/stop flags via
-- update()), lease_epoch moves only on worker/lease changes
-- (setWorker/acquire/release/clearActiveAttempt). Heartbeat moves neither.
-- control_revision is kept (bumped by both) for existing readers.
ALTER TABLE run_control ADD COLUMN state_revision INTEGER NOT NULL DEFAULT 0;
UPDATE run_control SET state_revision = control_revision;
ALTER TABLE run_control ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
UPDATE run_control SET lease_epoch = worker_epoch;

-- (b) execution_control is the ONE hold table: (run_id, delegate_id
-- NULLABLE) — a NULL delegate_id is the run-level hold. Same durable
-- desired_state + revision pattern as 058 (state_revision keeps the
-- delegate_execution_control numbering). The partial unique index enforces
-- a single run-level row per run (SQLite treats NULL PKs as distinct).
CREATE TABLE IF NOT EXISTS execution_control (
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NULL REFERENCES run_delegates(id),
  desired_state TEXT NOT NULL CHECK (desired_state IN ('running', 'paused')),
  state_revision INTEGER NOT NULL CHECK (state_revision >= 1),
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, delegate_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS execution_control_run_level
ON execution_control(run_id) WHERE delegate_id IS NULL;
CREATE INDEX IF NOT EXISTS execution_control_paused
ON execution_control(run_id, desired_state);

-- Delegate holds keep their revision history verbatim.
INSERT INTO execution_control(run_id, delegate_id, desired_state, state_revision, reason, updated_at)
  SELECT run_id, delegate_id, desired_state, control_revision, reason, updated_at
  FROM delegate_execution_control;
-- The legacy preparation paused flag folds in only where no durable row
-- already governs the delegate (ON CONFLICT never fires on NULLs, and
-- these rows are never NULL, so this is exact).
INSERT INTO execution_control(run_id, delegate_id, desired_state, state_revision, reason, updated_at)
  SELECT run_id, delegate_id, 'paused', 1, 'preparation_paused_flag', updated_at
  FROM preparation_delegate_states WHERE paused = 1
  ON CONFLICT(run_id, delegate_id) DO NOTHING;

DROP TABLE delegate_execution_control;
DROP TABLE command_leases;
