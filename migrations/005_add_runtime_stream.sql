-- Version 5: runtime event spine.
-- Append-only runtime events with per-run monotonically increasing stream
-- sequence (revision directive §6.1, §10).
CREATE TABLE IF NOT EXISTS runtime_events (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id),
  stream_seq          INTEGER NOT NULL,
  event_type          TEXT NOT NULL,

  authority           TEXT NOT NULL CHECK (authority IN ('observational','authoritative')),
  visibility          TEXT NOT NULL CHECK (visibility IN ('public','delegate_private','omniscient','system')),
  channel             TEXT NOT NULL CHECK (channel IN ('proceeding','ambient','trace','control','technical')),

  step_attempt_id     TEXT,
  committed_step_id   TEXT REFERENCES resolution_steps(id),
  activity_id         TEXT,
  invocation_id       TEXT,
  trace_node_id       TEXT,
  actor_id            TEXT,
  domain_event_id     TEXT,

  status              TEXT,
  summary             TEXT,
  payload_json        TEXT NOT NULL,
  occurred_at         TEXT NOT NULL,

  UNIQUE(run_id, stream_seq)
);

CREATE INDEX IF NOT EXISTS idx_runtime_events_run_seq
  ON runtime_events(run_id, stream_seq);

CREATE INDEX IF NOT EXISTS idx_runtime_events_activity
  ON runtime_events(run_id, activity_id, stream_seq);

CREATE INDEX IF NOT EXISTS idx_runtime_events_attempt
  ON runtime_events(run_id, step_attempt_id, stream_seq);

-- Per-run sequence counter. All stream_seq allocation happens inside the
-- transaction that locks this row (revision directive §10.1).
CREATE TABLE IF NOT EXISTS run_stream_sequences (
  run_id          TEXT PRIMARY KEY REFERENCES runs(id),
  next_stream_seq INTEGER NOT NULL
);
