-- Version 8: stream projection (revision directive §6.8-§6.9, §11).
CREATE TABLE IF NOT EXISTS stream_moments (
  id                   TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL REFERENCES runs(id),

  first_stream_seq     INTEGER NOT NULL,
  last_stream_seq      INTEGER NOT NULL,
  revision             INTEGER NOT NULL,
  projection_version   INTEGER NOT NULL,

  kind                 TEXT NOT NULL,
  hierarchy_level      TEXT NOT NULL CHECK (hierarchy_level IN ('primary','secondary','ambient','technical')),
  visibility           TEXT NOT NULL CHECK (visibility IN ('public','delegate_private','omniscient','system')),

  activity_id          TEXT REFERENCES activities(id),
  step_attempt_id      TEXT REFERENCES step_attempts(id),
  committed_step_id    TEXT REFERENCES resolution_steps(id),
  actor_id             TEXT,

  status               TEXT NOT NULL,
  title                TEXT NOT NULL,
  summary              TEXT,
  metadata_json        TEXT NOT NULL,

  started_at           TEXT NOT NULL,
  completed_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_stream_moments_run_seq
  ON stream_moments(run_id, first_stream_seq, last_stream_seq);

CREATE TABLE IF NOT EXISTS stream_projection_state (
  run_id               TEXT NOT NULL REFERENCES runs(id),
  projector_name       TEXT NOT NULL,
  projection_version   INTEGER NOT NULL,
  last_stream_seq      INTEGER NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY(run_id, projector_name)
);
