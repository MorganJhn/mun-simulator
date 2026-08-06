-- Version 22: collaborative document substrate (Phase 3).
--
-- Documents are immutable-revision and operation-based: content changes only
-- by committing a new revision produced from a settled batch of operations.
-- `primary_room_id` receives its foreign key in Phase 4 (deliberation rooms
-- do not exist yet; SQLite table-order constraints make a single-migration
-- FK impractical).

CREATE TABLE IF NOT EXISTS committee_documents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  document_type TEXT NOT NULL,
  status TEXT NOT NULL,
  edit_mode TEXT NOT NULL,

  title TEXT NOT NULL,
  topic TEXT NOT NULL,

  owner_delegate_id TEXT REFERENCES run_delegates(id),

  primary_room_id TEXT,

  created_by_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  created_step_id TEXT NOT NULL REFERENCES resolution_steps(id),

  current_revision INTEGER NOT NULL,

  submitted_revision INTEGER,
  submitted_content_hash TEXT,

  submitted_step_id TEXT REFERENCES resolution_steps(id),
  reviewed_step_id TEXT REFERENCES resolution_steps(id),
  approved_step_id TEXT REFERENCES resolution_steps(id),

  rejection_code TEXT,
  rejection_summary TEXT,

  assigned_symbol TEXT,

  visibility_scope TEXT NOT NULL,
  workflow_kind TEXT NOT NULL,

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  CHECK (document_type IN ('position_paper', 'working_paper', 'draft_resolution')),
  CHECK (status IN ('draft', 'active', 'consolidating', 'submitted', 'approved', 'rejected', 'withdrawn', 'superseded')),
  CHECK (edit_mode IN ('editable', 'comments_only', 'read_only', 'frozen')),
  CHECK (visibility_scope IN ('public', 'committee', 'private')),
  CHECK (workflow_kind IN ('standard', 'position_paper')),
  CHECK (current_revision >= 0)
);

CREATE INDEX IF NOT EXISTS committee_documents_run
ON committee_documents(run_id, created_at);

CREATE TABLE IF NOT EXISTS committee_document_revisions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES committee_documents(id),

  revision INTEGER NOT NULL,
  parent_revision INTEGER,

  content_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,

  settlement_cycle INTEGER,

  committed_step_id TEXT NOT NULL REFERENCES resolution_steps(id),

  created_at TEXT NOT NULL,

  UNIQUE (document_id, revision)
);

CREATE INDEX IF NOT EXISTS committee_document_revisions_doc
ON committee_document_revisions(document_id, revision);

CREATE TABLE IF NOT EXISTS committee_document_operations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),

  room_id TEXT,
  batch_id TEXT NOT NULL,

  author_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  controller_type TEXT NOT NULL,

  base_document_revision INTEGER NOT NULL,
  operation_type TEXT NOT NULL,

  target_id TEXT,
  expected_target_revision INTEGER,

  operation_json TEXT NOT NULL,
  operation_hash TEXT NOT NULL,

  status TEXT NOT NULL,
  rejection_code TEXT,

  step_attempt_id TEXT REFERENCES step_attempts(id),
  activity_id TEXT REFERENCES activities(id),
  invocation_id TEXT,

  committed_revision INTEGER,
  committed_step_id TEXT REFERENCES resolution_steps(id),

  record_state TEXT NOT NULL,
  created_at TEXT NOT NULL,

  CHECK (controller_type IN ('delegate', 'chair')),
  CHECK (status IN ('pending', 'committed', 'rejected', 'withdrawn', 'abandoned')),
  CHECK (record_state IN ('staged', 'committed', 'abandoned'))
);

CREATE INDEX IF NOT EXISTS committee_document_operations_run
ON committee_document_operations(run_id, document_id, batch_id);

CREATE INDEX IF NOT EXISTS committee_document_operations_attempt
ON committee_document_operations(run_id, step_attempt_id, record_state);

CREATE TABLE IF NOT EXISTS committee_document_conflicts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),

  target_id TEXT NOT NULL,
  base_document_revision INTEGER NOT NULL,

  competing_operation_ids_json TEXT NOT NULL,

  cycle INTEGER NOT NULL,
  max_cycles INTEGER NOT NULL,

  status TEXT NOT NULL,
  resolution_json TEXT,

  opened_step_id TEXT NOT NULL REFERENCES resolution_steps(id),
  resolved_step_id TEXT REFERENCES resolution_steps(id),

  CHECK (status IN ('open', 'awaiting_sponsor_resolution', 'resolved', 'closed_without_change'))
);

CREATE INDEX IF NOT EXISTS committee_document_conflicts_doc
ON committee_document_conflicts(document_id, target_id, status);

CREATE TABLE IF NOT EXISTS committee_document_locks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES committee_documents(id),

  edit_mode TEXT NOT NULL,
  reason TEXT NOT NULL,

  locked_at_step_seq INTEGER NOT NULL,
  unlocked_at_step_seq INTEGER,

  created_at TEXT NOT NULL,

  CHECK (edit_mode IN ('editable', 'comments_only', 'read_only', 'frozen'))
);

CREATE INDEX IF NOT EXISTS committee_document_locks_doc
ON committee_document_locks(document_id, unlocked_at_step_seq);

CREATE TABLE IF NOT EXISTS committee_document_roles (
  document_id TEXT NOT NULL REFERENCES committee_documents(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  role TEXT NOT NULL,

  created_at TEXT NOT NULL,

  PRIMARY KEY (document_id, delegate_id, role),

  CHECK (role IN ('sponsor', 'signatory'))
);

CREATE INDEX IF NOT EXISTS committee_document_roles_doc
ON committee_document_roles(document_id);

CREATE TABLE IF NOT EXISTS committee_document_comments (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES committee_documents(id),

  target_id TEXT NOT NULL,
  author_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  text TEXT NOT NULL,

  committed_step_id TEXT NOT NULL REFERENCES resolution_steps(id),

  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS committee_document_comments_doc
ON committee_document_comments(document_id, target_id);
