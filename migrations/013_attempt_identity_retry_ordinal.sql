-- Version 13: step-attempt identity separates retry ordinal from fencing
-- epoch (remediation addendum §5.3-§5.4).
--
-- A coordinator worker keeps a CONSTANT lease epoch across its loop; retries
-- within that lease are disambiguated by retry_ordinal. The old unique key
-- (run_id, intended_step_seq, worker_epoch) forbade same-epoch retries, so
-- the table is rebuilt with the retry ordinal folded into the key. Table
-- rebuild is required because SQLite cannot alter a table-level UNIQUE
-- constraint in place.
CREATE TABLE step_attempts_new (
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
  state_before_hash   TEXT,
  retry_ordinal       INTEGER NOT NULL DEFAULT 1,

  UNIQUE(run_id, intended_step_seq, worker_epoch, retry_ordinal)
);

INSERT INTO step_attempts_new (id, run_id, retry_of_attempt_id, intended_step_seq, phase_before, resolution_type, status, worker_owner, worker_epoch, first_stream_seq, last_stream_seq, started_at, finished_at, failure_json, state_before_hash, retry_ordinal)
  SELECT id, run_id, retry_of_attempt_id, intended_step_seq, phase_before, resolution_type, status, worker_owner, worker_epoch, first_stream_seq, last_stream_seq, started_at, finished_at, failure_json, state_before_hash, retry_ordinal FROM step_attempts;

DROP TABLE step_attempts;
ALTER TABLE step_attempts_new RENAME TO step_attempts;

CREATE INDEX IF NOT EXISTS idx_step_attempts_run_step
  ON step_attempts(run_id, intended_step_seq, started_at);
