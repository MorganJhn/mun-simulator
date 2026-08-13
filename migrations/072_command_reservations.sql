-- Version 72: generic durable command reservation (v2 §11 Workstream H).
--
-- Generalizes the create-run reservation (create_run_requests, §14.5/§corrective
-- F0) into the canonical command record of §11.2: one table for every
-- idempotent command surface (run control, Journey, rollback, voting slate,
-- chair commands, delegate submissions, substream actions, preparation
-- interventions, exports, create run). run_id is nullable for global
-- commands; every reservation is owned by a random holder token + monotonic
-- lease generation, and every ownership mutation is a CAS on that pair.
--
-- Existing create-run reservations are copied verbatim (command_type
-- 'create_run') so no idempotency state is lost; the bespoke table is dropped.
CREATE TABLE command_reservations (
  command_id       TEXT PRIMARY KEY,
  run_id           TEXT,
  command_type     TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','completed','failed')),
  holder_token     TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TEXT,
  result_json      TEXT,
  failure_json     TEXT,
  created_at       TEXT NOT NULL,
  completed_at     TEXT
);

CREATE INDEX idx_command_reservations_run_type ON command_reservations(run_id, command_type);

INSERT INTO command_reservations (command_id, run_id, command_type, request_hash, status, holder_token, lease_generation, lease_expires_at, result_json, failure_json, created_at, completed_at)
  SELECT id, NULL, 'create_run', request_hash, status, holder_token, lease_generation, lease_expires_at, result_json, failure_json, created_at, completed_at
  FROM create_run_requests;

DROP TABLE create_run_requests;
