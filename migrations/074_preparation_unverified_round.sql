-- §prep-verify: a preparation round may end WITHOUT the delegate's own
-- end_preparation (verify completion) call — safe/allowance exits are
-- recorded as 'unverified' rounds so the observatory trace matches what
-- actually happened (the delegate kept working; it was never closed).
CREATE TABLE preparation_round_outcomes_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  round_id TEXT NOT NULL REFERENCES preparation_rounds(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  task TEXT NOT NULL CHECK (task IN ('research_foundation','position_paper','conference_notes','final_readiness')),
  status TEXT NOT NULL CHECK (status IN ('completed','retry_scheduled','budget_exhausted','provider_blocked','failed','unverified')),
  generated_tokens INTEGER NOT NULL DEFAULT 0 CHECK (generated_tokens >= 0),
  failure_kind TEXT,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(round_id,delegate_id)
);

INSERT INTO preparation_round_outcomes_new (id, run_id, round_id, delegate_id, task, status, generated_tokens, failure_kind, summary, created_at)
  SELECT id, run_id, round_id, delegate_id, task, status, generated_tokens, failure_kind, summary, created_at FROM preparation_round_outcomes;

DROP TABLE preparation_round_outcomes;

ALTER TABLE preparation_round_outcomes_new RENAME TO preparation_round_outcomes;

CREATE INDEX IF NOT EXISTS idx_preparation_outcomes_run ON preparation_round_outcomes(run_id,created_at,delegate_id);
