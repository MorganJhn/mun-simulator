-- Version 14: collision-safe identities and immutable audit rows
-- (remediation addendum §6.1-§6.6).
--
-- 1. tool_calls: a provider call ID is NOT run-unique once two activities
--    (or retries) may surface the same id. The old UNIQUE(run_id,
--    provider_call_id) silently dropped the second row (INSERT OR IGNORE).
--    The semantic idempotency key is now (invocation_id, provider_call_id):
--    one tool-call row per invocation per provider call. Legacy rows keep
--    their ids and NULL invocation links.
-- 2. context_telemetry: one immutable telemetry row per invocation; the
--    unique (run_id, invocation_id) index makes replays explicit idempotent
--    checks instead of row replacement.
-- 3. No legacy data is overwritten or deleted: old ids remain valid primary
--    keys and provider call IDs stay as metadata columns.
CREATE TABLE tool_calls_new (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id),
  invocation_id       TEXT REFERENCES invocations(id),
  provider_call_id    TEXT NOT NULL,
  name                TEXT NOT NULL,
  arguments_json      TEXT NOT NULL,
  result_json         TEXT NOT NULL,
  status              TEXT NOT NULL,
  idempotency_hash    TEXT NOT NULL,
  step_attempt_id     TEXT,
  activity_id         TEXT,
  record_state        TEXT NOT NULL DEFAULT 'committed' CHECK (record_state IN ('staged','committed','abandoned')),
  created_at          TEXT NOT NULL,
  UNIQUE(invocation_id, provider_call_id)
);

INSERT INTO tool_calls_new (id, run_id, invocation_id, provider_call_id, name, arguments_json, result_json, status, idempotency_hash, step_attempt_id, activity_id, record_state, created_at)
  SELECT id, run_id, invocation_id, provider_call_id, name, arguments_json, result_json, status, idempotency_hash, step_attempt_id, activity_id, record_state, created_at FROM tool_calls;

DROP TABLE tool_calls;
ALTER TABLE tool_calls_new RENAME TO tool_calls;

CREATE UNIQUE INDEX IF NOT EXISTS idx_context_telemetry_invocation
  ON context_telemetry(run_id, invocation_id);
