-- Version 16: stream projection concurrency (revision directive §10.6-§10.7).
-- Adds rebuild generation + in-progress lease to stream_projection_state.
ALTER TABLE stream_projection_state ADD COLUMN projection_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stream_projection_state ADD COLUMN rebuild_in_progress INTEGER NOT NULL DEFAULT 0;
