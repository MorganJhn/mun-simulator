DROP TABLE source_chunks_fts;
CREATE VIRTUAL TABLE source_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  title,
  text,
  tokenize='porter unicode61'
);
INSERT INTO source_chunks_fts(chunk_id, title, text)
SELECT source_chunks.id, source_documents.title, source_chunks.text
FROM source_chunks
JOIN source_documents ON source_documents.id = source_chunks.source_document_id;

CREATE TABLE embedding_vectors (
  model_fingerprint TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions > 0),
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (model_fingerprint, input_hash)
);

CREATE TABLE source_embedding_segments (
  model_fingerprint TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  source_chunk_index INTEGER NOT NULL,
  segment_index INTEGER NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (model_fingerprint, source_hash, source_chunk_index, segment_index),
  FOREIGN KEY (model_fingerprint, input_hash)
    REFERENCES embedding_vectors(model_fingerprint, input_hash)
);

CREATE INDEX idx_source_embedding_segments_hash
ON source_embedding_segments(model_fingerprint, source_hash, source_chunk_index);

CREATE TABLE scenario_source_index_state (
  scenario_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  model_fingerprint TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  segment_count INTEGER NOT NULL CHECK (segment_count >= 0),
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (scenario_id, resource_id, model_fingerprint)
);

CREATE INDEX idx_scenario_source_index_hash
ON scenario_source_index_state(model_fingerprint, source_hash);
