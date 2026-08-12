-- §19: durable history-repair ledger.
--
-- activeSessionInfo materialization previously dropped unpaired tool
-- entries SILENTLY. Interrupted attempts never commit staged rows (they
-- are not materialized at all), so ANY repair against committed rows is
-- either legacy malformed history or an impossible committed invariant
-- violation — the operator must be able to see that a repair happened.
-- The ledger records each repaired message once (idempotent across
-- repeated materializations of the same malformed history).

CREATE TABLE IF NOT EXISTS agent_session_history_repairs (
  session_id TEXT NOT NULL REFERENCES agent_sessions(id),
  message_id TEXT NOT NULL,
  repaired_at TEXT NOT NULL,
  PRIMARY KEY (session_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_session_history_repairs_session ON agent_session_history_repairs(session_id);
