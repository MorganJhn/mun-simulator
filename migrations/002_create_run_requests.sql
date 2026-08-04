-- Version 2: durable idempotency records for run creation.
CREATE TABLE IF NOT EXISTS create_run_requests (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL);
