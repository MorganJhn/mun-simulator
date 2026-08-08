-- Version 41: generation-keyed moment rows (Phase 4 §9.3 shadow rebuilds).
--
-- stream_moments becomes keyed by (id, projection_generation) so a rebuild
-- builds the NEXT generation in bounded chunks while the active generation
-- stays readable. Reads filter on active_generation; the flip plus bounded
-- cleanup converge back to a single generation. Column list is 1:1 with
-- version 8 + 016 additions; no data is rewritten.
CREATE TABLE stream_moments_new (
  id                   TEXT NOT NULL,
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
  completed_at         TEXT,

  projector_name       TEXT NOT NULL DEFAULT 'committee-stream-v1',
  projection_generation INTEGER NOT NULL DEFAULT 0,

  PRIMARY KEY (id, projection_generation)
);

INSERT INTO stream_moments_new (
  id,run_id,first_stream_seq,last_stream_seq,revision,projection_version,kind,hierarchy_level,visibility,
  activity_id,step_attempt_id,committed_step_id,actor_id,status,title,summary,metadata_json,started_at,completed_at,projector_name,projection_generation
)
SELECT id,run_id,first_stream_seq,last_stream_seq,revision,projection_version,kind,hierarchy_level,visibility,
  activity_id,step_attempt_id,committed_step_id,actor_id,status,title,summary,metadata_json,started_at,completed_at,projector_name,projection_generation
FROM stream_moments;

DROP TABLE stream_moments;
ALTER TABLE stream_moments_new RENAME TO stream_moments;

CREATE INDEX IF NOT EXISTS idx_stream_moments_run_seq
  ON stream_moments(run_id, projector_name, projection_generation, first_stream_seq, last_stream_seq);
