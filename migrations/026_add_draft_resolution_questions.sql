-- Phase 6 — draft-resolution presentation sessions.
--
-- One question per row; the status machine (submitted → selected →
-- answered | unanswered) mirrors the reducer's deterministic selection.
-- The selected question and its answer link back to the committing steps.

CREATE TABLE IF NOT EXISTS draft_resolution_questions (
  id TEXT PRIMARY KEY,

  run_id TEXT NOT NULL REFERENCES runs(id),
  session_id TEXT NOT NULL REFERENCES committee_sessions(id),

  document_id TEXT NOT NULL REFERENCES committee_documents(id),

  requester_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  question_text TEXT NOT NULL,
  question_hash TEXT NOT NULL,

  clause_id TEXT,

  status TEXT NOT NULL,

  selected_step_id TEXT REFERENCES resolution_steps(id),
  answered_step_id TEXT REFERENCES resolution_steps(id),

  answer_delegate_id TEXT REFERENCES run_delegates(id),
  answer_text TEXT,
  answer_hash TEXT,

  created_step_id TEXT NOT NULL REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,

  CHECK (status IN ('submitted', 'selected', 'answered', 'unanswered', 'not_selected', 'withdrawn'))
);

CREATE INDEX IF NOT EXISTS draft_questions_session_status
ON draft_resolution_questions(session_id, status);

CREATE INDEX IF NOT EXISTS draft_questions_document
ON draft_resolution_questions(run_id, document_id);
