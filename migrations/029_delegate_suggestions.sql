-- §remediation 7.3: assisted controllers' provider work is captured as a
-- private, nonauthoritative suggestion. A suggestion is NEVER a committable
-- action — only a validated human submission can commit. The deterministic
-- id (content hash) makes repeated suggestion runs idempotent.
CREATE TABLE delegate_suggestions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  delegate_id TEXT NOT NULL,
  action_type TEXT NOT NULL,
  window_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_delegate_suggestions_run_delegate ON delegate_suggestions(run_id, delegate_id);
