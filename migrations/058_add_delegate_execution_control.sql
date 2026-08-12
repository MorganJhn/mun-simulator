-- §6: durable per-delegate execution control.
--
-- Replaces the process-local preparationPauseRegistry as the AUTHORITATIVE
-- pause mechanism. The executing worker keeps only a LOCAL AbortController;
-- the durable row below is the source of truth. The worker observes the
-- control revision at opportunity start and aborts its local controller
-- only when a NEWER pause revision appears — a stale pause signal can
-- never cancel a later opportunity after Continue.
--
-- Revision semantics: every command (pause/resume) bumps control_revision.
-- An observer that captured revision N ignores state changes at revision
-- <= N; it reacts only to a pause observed at a revision > N.

CREATE TABLE IF NOT EXISTS delegate_execution_control (
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  desired_state TEXT NOT NULL CHECK (desired_state IN ('running', 'paused')),
  control_revision INTEGER NOT NULL CHECK (control_revision >= 1),
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, delegate_id)
);

CREATE INDEX IF NOT EXISTS delegate_execution_control_paused
ON delegate_execution_control(run_id, desired_state);
