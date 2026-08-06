-- Version 18: Phase 0 residual integrity and projector isolation.
-- New rows carry explicit reservation state, projector ownership, and commit fencing evidence.
ALTER TABLE create_run_requests ADD COLUMN status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('reserved','completed','failed'));
ALTER TABLE create_run_requests ADD COLUMN lease_expires_at TEXT;
ALTER TABLE create_run_requests ADD COLUMN completed_at TEXT;
ALTER TABLE create_run_requests ADD COLUMN failure_json TEXT;
UPDATE create_run_requests SET status=CASE WHEN result_json IS NULL THEN 'reserved' ELSE 'completed' END,
  completed_at=CASE WHEN result_json IS NULL THEN NULL ELSE created_at END;

ALTER TABLE step_attempts ADD COLUMN commit_worker_owner TEXT;
ALTER TABLE step_attempts ADD COLUMN commit_worker_epoch INTEGER;
ALTER TABLE step_attempts ADD COLUMN commit_lease_expires_at TEXT;
ALTER TABLE step_attempts ADD COLUMN committed_at TEXT;

ALTER TABLE stream_moments ADD COLUMN projector_name TEXT NOT NULL DEFAULT 'committee-stream-v1';
ALTER TABLE stream_moments ADD COLUMN projection_generation INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stream_moments_projector_id
  ON stream_moments(run_id, projector_name, id);
CREATE INDEX IF NOT EXISTS idx_stream_moments_projector_seq
  ON stream_moments(run_id, projector_name, first_stream_seq, last_stream_seq);
