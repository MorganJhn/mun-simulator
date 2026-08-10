-- 046: repair conference-operation foreign keys (Phase D).
--
-- Migration 045 pointed the created/issued/completed/committed step FKs at
-- `steps(id)`. The authoritative procedural-step table is
-- `resolution_steps(id)`. SQLite cannot alter FK constraints in place, so
-- every affected table is rebuilt with the corrected target. All data is
-- preserved 1:1; after applying, `PRAGMA foreign_key_check` must be clean.

PRAGMA foreign_keys = OFF;

-- diplomatic_channels.created_step_id → resolution_steps(id)
CREATE TABLE diplomatic_channels_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  purpose TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','closed')),
  created_by_delegate_id TEXT REFERENCES run_delegates(id),
  created_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  closed_at TEXT
);
INSERT INTO diplomatic_channels_new SELECT id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at FROM diplomatic_channels;
DROP TABLE diplomatic_channels;
ALTER TABLE diplomatic_channels_new RENAME TO diplomatic_channels;
CREATE INDEX IF NOT EXISTS diplomatic_channels_run_status ON diplomatic_channels(run_id,status,created_at);

-- crisis_updates.issued_step_id / completed_step_id → resolution_steps(id)
CREATE TABLE crisis_updates_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  severity TEXT NOT NULL CHECK(severity IN ('low','medium','high','critical')),
  status TEXT NOT NULL CHECK(status IN ('active','response_complete','resolved')),
  affected_delegate_ids_json TEXT NOT NULL,
  response_deadline_turns INTEGER NOT NULL,
  issued_step_id TEXT REFERENCES resolution_steps(id),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_step_id TEXT REFERENCES resolution_steps(id),
  resolved_at TEXT
);
INSERT INTO crisis_updates_new SELECT id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at FROM crisis_updates;
DROP TABLE crisis_updates;
ALTER TABLE crisis_updates_new RENAME TO crisis_updates;
CREATE INDEX IF NOT EXISTS crisis_updates_run_status ON crisis_updates(run_id,status,created_at);

-- crisis_responses.committed_step_id → resolution_steps(id)
CREATE TABLE crisis_responses_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  crisis_id TEXT NOT NULL REFERENCES crisis_updates(id) ON DELETE CASCADE,
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id) ON DELETE CASCADE,
  response_type TEXT NOT NULL CHECK(response_type IN ('public_directive','private_directive','communique','portfolio_action')),
  visibility TEXT NOT NULL CHECK(visibility IN ('public','chair_private')),
  text TEXT NOT NULL,
  target_delegate_ids_json TEXT NOT NULL,
  author_invocation_id TEXT,
  author_activity_id TEXT,
  committed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL
);
INSERT INTO crisis_responses_new SELECT id,run_id,crisis_id,delegate_id,response_type,visibility,text,target_delegate_ids_json,author_invocation_id,author_activity_id,committed_step_id,created_at FROM crisis_responses;
DROP TABLE crisis_responses;
ALTER TABLE crisis_responses_new RENAME TO crisis_responses;
CREATE INDEX IF NOT EXISTS crisis_responses_crisis_delegate ON crisis_responses(crisis_id,delegate_id,created_at);

PRAGMA foreign_keys = ON;
