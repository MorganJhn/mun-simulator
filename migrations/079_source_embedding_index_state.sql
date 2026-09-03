CREATE TABLE source_embedding_index_state (
  model_fingerprint TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  segment_count INTEGER NOT NULL CHECK (segment_count >= 0),
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (model_fingerprint, source_hash)
);

INSERT INTO source_embedding_index_state (model_fingerprint, source_hash, segment_count, indexed_at)
SELECT model_fingerprint, source_hash, MAX(segment_count), MAX(indexed_at)
FROM scenario_source_index_state
GROUP BY model_fingerprint, source_hash;
