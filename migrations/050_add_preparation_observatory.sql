-- Version 50: durable preparation task, budget, intervention, provider and stream state.
CREATE TABLE IF NOT EXISTS preparation_delegate_states (
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  status TEXT NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started','working','paused','coverage_met','validation_flagged','ready','incomplete_budget_exhausted','blocked_provider','accepted_incomplete')),
  current_task TEXT CHECK (current_task IS NULL OR current_task IN ('research_foundation','position_paper','conference_notes','final_readiness')),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
  generated_tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (generated_tokens_used >= 0),
  generated_token_budget INTEGER NOT NULL CHECK (generated_token_budget > 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(run_id,delegate_id)
);

CREATE TABLE IF NOT EXISTS preparation_task_states (
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  task TEXT NOT NULL CHECK (task IN ('research_foundation','position_paper','conference_notes','final_readiness')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','working','coverage_met','validation_flagged','complete')),
  opportunity_count INTEGER NOT NULL DEFAULT 0 CHECK (opportunity_count >= 0),
  generated_tokens INTEGER NOT NULL DEFAULT 0 CHECK (generated_tokens >= 0),
  consecutive_focus_count INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_focus_count >= 0),
  last_progress_at TEXT,
  last_selection_reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(run_id,delegate_id,task)
);

CREATE TABLE IF NOT EXISTS preparation_rounds (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  status TEXT NOT NULL CHECK (status IN ('running','completed','paused','failed')),
  delegate_ids_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(run_id,ordinal)
);

CREATE TABLE IF NOT EXISTS preparation_round_outcomes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  round_id TEXT NOT NULL REFERENCES preparation_rounds(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  task TEXT NOT NULL CHECK (task IN ('research_foundation','position_paper','conference_notes','final_readiness')),
  status TEXT NOT NULL CHECK (status IN ('completed','retry_scheduled','budget_exhausted','provider_blocked','failed')),
  generated_tokens INTEGER NOT NULL DEFAULT 0 CHECK (generated_tokens >= 0),
  failure_kind TEXT,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(round_id,delegate_id)
);

CREATE TABLE IF NOT EXISTS preparation_budget_entries (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  kind TEXT NOT NULL CHECK (kind IN ('initial','operator_extension')),
  generated_tokens INTEGER NOT NULL CHECK (generated_tokens > 0),
  command_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preparation_interventions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT REFERENCES run_delegates(id),
  kind TEXT NOT NULL CHECK (kind IN ('pause','continue','nudge','accept_incomplete','return_for_revision','force_close')),
  task TEXT CHECK (task IS NULL OR task IN ('research_foundation','position_paper','conference_notes','final_readiness')),
  text TEXT,
  command_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','consumed','applied')),
  created_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE TABLE IF NOT EXISTS preparation_completion_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  invocation_id TEXT REFERENCES invocations(id),
  status TEXT NOT NULL CHECK (status IN ('pending','rejected','flagged','ready','budget_exhausted')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS preparation_validation_findings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  completion_request_id TEXT REFERENCES preparation_completion_requests(id),
  source TEXT NOT NULL CHECK (source IN ('structural','process','semantic')),
  rule TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('error','warning','review')),
  passage TEXT,
  message TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0,1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preparation_provider_incidents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT REFERENCES run_delegates(id),
  invocation_id TEXT REFERENCES invocations(id),
  failure_kind TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  retryable INTEGER NOT NULL CHECK (retryable IN (0,1)),
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preparation_provider_state (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  state TEXT NOT NULL DEFAULT 'closed' CHECK (state IN ('closed','open','probing')),
  reason TEXT,
  opened_at TEXT,
  last_success_at TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preparation_stream_segments (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  invocation_id TEXT REFERENCES invocations(id),
  channel TEXT NOT NULL CHECK (channel IN ('output','reasoning','tool','validation','scheduler','operator','lifecycle')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  content_start INTEGER NOT NULL DEFAULT 0 CHECK (content_start >= 0),
  content_end INTEGER NOT NULL DEFAULT 0 CHECK (content_end >= content_start),
  relative_start_ms INTEGER NOT NULL DEFAULT 0 CHECK (relative_start_ms >= 0),
  relative_end_ms INTEGER NOT NULL DEFAULT 0 CHECK (relative_end_ms >= relative_start_ms),
  created_at TEXT NOT NULL,
  UNIQUE(invocation_id,channel,ordinal)
);

CREATE INDEX IF NOT EXISTS idx_preparation_delegate_status ON preparation_delegate_states(run_id,status,delegate_id);
CREATE INDEX IF NOT EXISTS idx_preparation_task_priority ON preparation_task_states(run_id,delegate_id,status,task);
CREATE INDEX IF NOT EXISTS idx_preparation_outcomes_run ON preparation_round_outcomes(run_id,created_at,delegate_id);
CREATE INDEX IF NOT EXISTS idx_preparation_budget_delegate ON preparation_budget_entries(run_id,delegate_id,created_at);
CREATE INDEX IF NOT EXISTS idx_preparation_interventions_queue ON preparation_interventions(run_id,delegate_id,status,created_at);
CREATE INDEX IF NOT EXISTS idx_preparation_findings_delegate ON preparation_validation_findings(run_id,delegate_id,resolved,severity);
CREATE INDEX IF NOT EXISTS idx_preparation_incidents_window ON preparation_provider_incidents(run_id,created_at,failure_kind);
CREATE INDEX IF NOT EXISTS idx_preparation_segments_feed ON preparation_stream_segments(run_id,delegate_id,seq);
