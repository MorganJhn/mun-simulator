-- Version 40: projection effects + active-generation shadow reads (Phase 4).
--
-- §9.4: deterministic event -> affected-moment mapping. Written in the same
-- projection transaction as the moment update, so SSE historical replay and
-- the live delivery replay identify the exact moment an event touched
-- without re-running projector mutation logic. effect_kind: none | created
-- | updated; moment_id is NULL for 'none'. Rows are idempotent under
-- re-application (same event -> same effect).
CREATE TABLE IF NOT EXISTS stream_projection_effects (
  run_id            TEXT NOT NULL,
  projector_name    TEXT NOT NULL,
  projection_version INTEGER NOT NULL,
  stream_seq        INTEGER NOT NULL,
  effect_kind       TEXT NOT NULL CHECK (effect_kind IN ('none','created','updated')),
  moment_id         TEXT,
  PRIMARY KEY (run_id, projector_name, projection_version, stream_seq)
);

-- §9.3: the READ generation. projection_generation is the write target
-- (the rebuild claim bumps it so shadow chunks carry the next generation);
-- active_generation is what readers filter on. The two are equal outside a
-- rebuild and converge atomically at the flip.
ALTER TABLE stream_projection_state ADD COLUMN active_generation INTEGER NOT NULL DEFAULT 0;

-- Existing projections are their own active generation.
UPDATE stream_projection_state SET active_generation = projection_generation;
