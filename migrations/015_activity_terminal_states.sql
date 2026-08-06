-- Version 15: activity terminal-state guarantees (remediation addendum §7).
--
-- Activities gain an explicit 'skipped' terminal status for conditions the
-- planner cannot resolve up front (§7.3). The table is rebuilt because
-- SQLite cannot alter a CHECK constraint in place. No legacy rows change.
CREATE TABLE activities_new (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id),
  step_attempt_id     TEXT NOT NULL REFERENCES step_attempts(id),
  committed_step_id   TEXT REFERENCES resolution_steps(id),

  parent_activity_id  TEXT REFERENCES activities(id),
  retry_of_activity_id TEXT REFERENCES activities(id),

  opportunity_id      TEXT,
  actor_id            TEXT,
  activity_type       TEXT NOT NULL,
  trigger_type        TEXT NOT NULL,
  trigger_ref         TEXT,

  status              TEXT NOT NULL CHECK (status IN ('scheduled','running','waiting','completed','failed','cancelled','abandoned','skipped')),
  outcome_type        TEXT,
  outcome_ref         TEXT,
  summary             TEXT,

  started_stream_seq  INTEGER NOT NULL,
  ended_stream_seq    INTEGER,
  started_at          TEXT NOT NULL,
  completed_at        TEXT
);

INSERT INTO activities_new (id, run_id, step_attempt_id, committed_step_id, parent_activity_id, retry_of_activity_id, opportunity_id, actor_id, activity_type, trigger_type, trigger_ref, status, outcome_type, outcome_ref, summary, started_stream_seq, ended_stream_seq, started_at, completed_at)
  SELECT id, run_id, step_attempt_id, committed_step_id, parent_activity_id, retry_of_activity_id, opportunity_id, actor_id, activity_type, trigger_type, trigger_ref, status, outcome_type, outcome_ref, summary, started_stream_seq, ended_stream_seq, started_at, completed_at FROM activities;

DROP TABLE activities;
ALTER TABLE activities_new RENAME TO activities;

CREATE INDEX IF NOT EXISTS idx_activities_attempt
  ON activities(step_attempt_id, started_stream_seq);

CREATE INDEX IF NOT EXISTS idx_activities_run_actor
  ON activities(run_id, actor_id, started_stream_seq);
