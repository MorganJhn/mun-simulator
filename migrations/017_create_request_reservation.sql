-- Version 17: create-run idempotency reservation (remediation addendum §14.5).
-- result_json becomes nullable so the key can be reserved BEFORE the run is
-- created; the record is completed (result_json set) inside the bootstrap.
CREATE TABLE create_run_requests_new (
  id           TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  result_json  TEXT,
  created_at   TEXT NOT NULL
);

INSERT INTO create_run_requests_new (id, request_hash, result_json, created_at)
  SELECT id, request_hash, result_json, created_at FROM create_run_requests;

DROP TABLE create_run_requests;
ALTER TABLE create_run_requests_new RENAME TO create_run_requests;
