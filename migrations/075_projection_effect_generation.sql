-- Projection effects are generation-scoped, just like stream moments. A
-- rollback rebuild must not let an old generation's event-to-moment mapping
-- remain addressable through the new active generation.
CREATE TABLE stream_projection_effects_new (
  run_id                TEXT NOT NULL,
  projector_name        TEXT NOT NULL,
  projection_version    INTEGER NOT NULL,
  projection_generation INTEGER NOT NULL,
  stream_seq            INTEGER NOT NULL,
  effect_kind           TEXT NOT NULL CHECK (effect_kind IN ('none','created','updated')),
  moment_id             TEXT,
  PRIMARY KEY (run_id, projector_name, projection_version, projection_generation, stream_seq)
);

INSERT INTO stream_projection_effects_new(run_id, projector_name, projection_version, projection_generation, stream_seq, effect_kind, moment_id)
SELECT e.run_id, e.projector_name, e.projection_version,
       COALESCE(s.active_generation, s.projection_generation, 0),
       e.stream_seq, e.effect_kind, e.moment_id
FROM stream_projection_effects e
LEFT JOIN stream_projection_state s ON s.run_id=e.run_id AND s.projector_name=e.projector_name;

DROP TABLE stream_projection_effects;
ALTER TABLE stream_projection_effects_new RENAME TO stream_projection_effects;

CREATE INDEX stream_projection_effects_active_generation
  ON stream_projection_effects(run_id, projector_name, projection_version, projection_generation, stream_seq);
