-- §9: durable run-scoped identity allocation. IDs for durable artifacts
-- (committee documents, committee sessions) come from this sequence table,
-- never from entity counts or mutable procedural-state counters. Reservation
-- is a single atomic UPDATE inside the committing transaction.
CREATE TABLE IF NOT EXISTS run_identity_sequences (
  run_id TEXT NOT NULL REFERENCES runs(id),
  namespace TEXT NOT NULL,
  next_ordinal INTEGER NOT NULL,
  PRIMARY KEY (run_id, namespace)
);
