CREATE TABLE IF NOT EXISTS diplomatic_channels (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  purpose TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','closed')),
  created_by_delegate_id TEXT REFERENCES run_delegates(id),
  created_step_id TEXT REFERENCES steps(id),
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS diplomatic_channels_run_status ON diplomatic_channels(run_id,status,created_at);

CREATE TABLE IF NOT EXISTS diplomatic_channel_members (
  channel_id TEXT NOT NULL REFERENCES diplomatic_channels(id) ON DELETE CASCADE,
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('host','member')),
  joined_step_seq INTEGER NOT NULL,
  left_step_seq INTEGER,
  PRIMARY KEY(channel_id,delegate_id)
);
CREATE INDEX IF NOT EXISTS diplomatic_channel_members_delegate ON diplomatic_channel_members(delegate_id,channel_id);

CREATE TABLE IF NOT EXISTS crisis_updates (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  severity TEXT NOT NULL CHECK(severity IN ('low','medium','high','critical')),
  status TEXT NOT NULL CHECK(status IN ('active','response_complete','resolved')),
  affected_delegate_ids_json TEXT NOT NULL,
  response_deadline_turns INTEGER NOT NULL,
  issued_step_id TEXT REFERENCES steps(id),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_step_id TEXT REFERENCES steps(id),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS crisis_updates_run_status ON crisis_updates(run_id,status,created_at);

CREATE TABLE IF NOT EXISTS crisis_responses (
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
  committed_step_id TEXT REFERENCES steps(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS crisis_responses_crisis_delegate ON crisis_responses(crisis_id,delegate_id,created_at);
