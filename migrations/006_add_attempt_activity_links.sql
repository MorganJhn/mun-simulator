-- Version 6: step attempts, activities, trace nodes, and attempt/activity
-- links on existing raw records (revision directive §6.2-§6.6).
CREATE TABLE IF NOT EXISTS step_attempts (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id),
  retry_of_attempt_id TEXT REFERENCES step_attempts(id),

  intended_step_seq   INTEGER NOT NULL,
  phase_before        TEXT NOT NULL,
  resolution_type     TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('running','committed','failed','cancelled','abandoned')),

  worker_owner        TEXT NOT NULL,
  worker_epoch        INTEGER NOT NULL,

  first_stream_seq    INTEGER NOT NULL,
  last_stream_seq     INTEGER,

  started_at          TEXT NOT NULL,
  finished_at         TEXT,
  failure_json        TEXT,

  UNIQUE(run_id, intended_step_seq, worker_epoch)
);

CREATE INDEX IF NOT EXISTS idx_step_attempts_run_step
  ON step_attempts(run_id, intended_step_seq, started_at);

CREATE TABLE IF NOT EXISTS activities (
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

  status              TEXT NOT NULL CHECK (status IN ('scheduled','running','waiting','completed','failed','cancelled','abandoned')),
  outcome_type        TEXT,
  outcome_ref         TEXT,
  summary             TEXT,

  started_stream_seq  INTEGER NOT NULL,
  ended_stream_seq    INTEGER,
  started_at          TEXT NOT NULL,
  completed_at        TEXT
);

CREATE INDEX IF NOT EXISTS idx_activities_attempt
  ON activities(step_attempt_id, started_stream_seq);

CREATE INDEX IF NOT EXISTS idx_activities_run_actor
  ON activities(run_id, actor_id, started_stream_seq);

CREATE TABLE IF NOT EXISTS activity_trace_nodes (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id),
  activity_id         TEXT NOT NULL REFERENCES activities(id),
  parent_node_id      TEXT REFERENCES activity_trace_nodes(id),

  ordinal             INTEGER NOT NULL,
  revision            INTEGER NOT NULL DEFAULT 1,
  node_type           TEXT NOT NULL,
  status              TEXT NOT NULL,

  label               TEXT NOT NULL,
  summary             TEXT,
  input_ref_json      TEXT,
  output_ref_json     TEXT,
  metadata_json       TEXT NOT NULL,

  started_at          TEXT,
  completed_at        TEXT,

  UNIQUE(activity_id, parent_node_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_trace_nodes_activity
  ON activity_trace_nodes(activity_id, parent_node_id, ordinal);

-- Attempt/activity links on existing raw records. Existing committed rows may
-- keep NULL links; every new record must populate them where applicable.
-- record_state replaces the legacy staged flag for new code paths.
ALTER TABLE invocations ADD COLUMN step_attempt_id TEXT;
ALTER TABLE invocations ADD COLUMN activity_id TEXT;

ALTER TABLE provider_messages ADD COLUMN step_attempt_id TEXT;
ALTER TABLE provider_messages ADD COLUMN activity_id TEXT;
ALTER TABLE provider_messages ADD COLUMN record_state TEXT NOT NULL DEFAULT 'committed' CHECK (record_state IN ('staged','committed','abandoned'));

ALTER TABLE tool_calls ADD COLUMN step_attempt_id TEXT;
ALTER TABLE tool_calls ADD COLUMN activity_id TEXT;
ALTER TABLE tool_calls ADD COLUMN record_state TEXT NOT NULL DEFAULT 'committed' CHECK (record_state IN ('staged','committed','abandoned'));

ALTER TABLE context_telemetry ADD COLUMN step_attempt_id TEXT;
ALTER TABLE context_telemetry ADD COLUMN activity_id TEXT;
ALTER TABLE context_telemetry ADD COLUMN record_state TEXT NOT NULL DEFAULT 'committed' CHECK (record_state IN ('staged','committed','abandoned'));

ALTER TABLE source_accesses ADD COLUMN step_attempt_id TEXT;
ALTER TABLE source_accesses ADD COLUMN activity_id TEXT;
ALTER TABLE source_accesses ADD COLUMN record_state TEXT NOT NULL DEFAULT 'committed' CHECK (record_state IN ('staged','committed','abandoned'));

-- Backfill: legacy staged=1 rows become staged record_state; the default
-- already covers staged=0 as committed.
UPDATE provider_messages SET record_state='staged' WHERE staged=1;
UPDATE context_telemetry SET record_state='staged' WHERE staged=1;

-- Committed steps become linked to their successful attempt and stream range.
ALTER TABLE resolution_steps ADD COLUMN attempt_id TEXT;
ALTER TABLE resolution_steps ADD COLUMN first_stream_seq INTEGER;
ALTER TABLE resolution_steps ADD COLUMN last_stream_seq INTEGER;
ALTER TABLE resolution_steps ADD COLUMN phase_before TEXT;
ALTER TABLE resolution_steps ADD COLUMN phase_after TEXT;
ALTER TABLE resolution_steps ADD COLUMN state_before_hash TEXT;
ALTER TABLE resolution_steps ADD COLUMN state_after_hash TEXT;
ALTER TABLE resolution_steps ADD COLUMN effects_json TEXT;
