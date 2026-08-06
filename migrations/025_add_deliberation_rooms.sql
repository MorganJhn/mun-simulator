-- Version 25: deliberation rooms (Phase 4 — substreams / unmoderated caucus).
--
-- Room lifecycle rows are written ONLY inside a committed step transaction
-- (commitStep room effects). `record_state` mirrors the transport-table
-- convention: rows are 'committed' when the owning step commits; a staged or
-- abandoned row is non-authoritative in the audit export. All rows carry a
-- run id either directly or through an owning room/document row.
--
-- Authoritativeness mapping (Step 4A §14): rows written by the fenced
-- commit transaction are authoritative; the owning committed step is the
-- source of that authority. No room table is written outside a commit.

CREATE TABLE IF NOT EXISTS deliberation_rooms (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  purpose TEXT NOT NULL,

  access TEXT NOT NULL,
  persistence TEXT NOT NULL,
  status TEXT NOT NULL,

  created_by_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  host_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  parent_session_id TEXT REFERENCES committee_sessions(id),
  primary_document_id TEXT REFERENCES committee_documents(id),

  max_members INTEGER NOT NULL,

  latest_room_seq INTEGER NOT NULL DEFAULT 0,
  turns_used INTEGER NOT NULL DEFAULT 0,
  total_turn_limit INTEGER NOT NULL,
  idle_cycles INTEGER NOT NULL DEFAULT 0,

  created_step_seq INTEGER NOT NULL,
  closed_step_seq INTEGER,

  record_state TEXT NOT NULL DEFAULT 'committed',
  created_at TEXT NOT NULL,

  CHECK (kind IN ('negotiation', 'bilateral', 'bloc', 'document_workspace', 'sponsor_consultation')),
  CHECK (access IN ('open', 'request_to_join', 'invite_only')),
  CHECK (persistence IN ('ephemeral', 'persistent')),
  CHECK (status IN ('forming', 'active', 'idle_for_cycle', 'dormant', 'closing', 'closed')),
  CHECK (record_state IN ('staged', 'committed', 'abandoned')),
  CHECK (max_members >= 2),
  CHECK (latest_room_seq >= 0)
);

CREATE INDEX IF NOT EXISTS deliberation_rooms_run
ON deliberation_rooms(run_id, status, created_step_seq);

CREATE TABLE IF NOT EXISTS deliberation_room_memberships (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  role TEXT NOT NULL,
  status TEXT NOT NULL,

  invited_by_delegate_id TEXT REFERENCES run_delegates(id),

  joined_step_seq INTEGER,
  left_step_seq INTEGER,

  created_at TEXT NOT NULL,

  CHECK (role IN ('host', 'member', 'invited', 'join_requested')),
  CHECK (status IN ('pending', 'active', 'left', 'removed', 'declined')),
  UNIQUE (room_id, delegate_id)
);

CREATE INDEX IF NOT EXISTS deliberation_room_memberships_delegate
ON deliberation_room_memberships(delegate_id, status);

CREATE TABLE IF NOT EXISTS delegate_room_presence (
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  active_room_id TEXT REFERENCES deliberation_rooms(id),
  entered_at_room_seq INTEGER,

  updated_step_seq INTEGER NOT NULL,

  PRIMARY KEY (run_id, delegate_id)
);

-- One delegate may retain membership in several rooms but be actively
-- present in exactly one.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_room_presence_per_delegate
ON delegate_room_presence(run_id, delegate_id)
WHERE active_room_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS deliberation_room_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),

  room_seq INTEGER NOT NULL,
  sender_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  based_on_room_seq INTEGER NOT NULL,
  reply_to_message_id TEXT REFERENCES deliberation_room_messages(id),

  addressed_delegate_ids_json TEXT NOT NULL,
  referenced_document_ids_json TEXT NOT NULL,
  referenced_clause_ids_json TEXT NOT NULL,

  response_requested INTEGER NOT NULL DEFAULT 0,

  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,

  controller_type TEXT NOT NULL,
  invocation_id TEXT,
  user_command_id TEXT,

  committed_step_id TEXT NOT NULL REFERENCES resolution_steps(id),

  record_state TEXT NOT NULL DEFAULT 'committed',
  created_at TEXT NOT NULL,

  CHECK (controller_type IN ('agent', 'human', 'assisted')),
  CHECK (record_state IN ('staged', 'committed', 'abandoned'))
);

-- Serialized append: the appending transaction reads latest_room_seq,
-- inserts the next row, and CAS-updates the room — a concurrent append
-- cannot duplicate a sequence number.
CREATE UNIQUE INDEX IF NOT EXISTS room_message_sequence_unique
ON deliberation_room_messages(room_id, room_seq);

CREATE INDEX IF NOT EXISTS deliberation_room_messages_run
ON deliberation_room_messages(run_id, room_id, room_seq);

CREATE TABLE IF NOT EXISTS deliberation_room_cycle_budgets (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),

  cycle INTEGER NOT NULL,
  turn_budget INTEGER NOT NULL,
  turns_consumed INTEGER NOT NULL DEFAULT 0,
  stale_retries_used INTEGER NOT NULL DEFAULT 0,

  created_step_seq INTEGER NOT NULL,

  CHECK (turn_budget >= 0),
  CHECK (turns_consumed >= 0),
  CHECK (turns_consumed <= turn_budget),
  CHECK (stale_retries_used >= 0),
  UNIQUE (room_id, cycle)
);

CREATE TABLE IF NOT EXISTS room_participant_runtime (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  last_seen_room_seq INTEGER NOT NULL DEFAULT 0,
  last_spoke_room_seq INTEGER,

  next_eligible_at TEXT,
  cooldown_until TEXT,

  consecutive_turns INTEGER NOT NULL DEFAULT 0,
  turns_used INTEGER NOT NULL DEFAULT 0,

  wake_reasons_json TEXT NOT NULL DEFAULT '[]',

  status TEXT NOT NULL,
  updated_step_seq INTEGER NOT NULL,

  CHECK (status IN ('idle', 'queued', 'thinking', 'submitting', 'waiting')),
  CHECK (last_seen_room_seq >= 0),
  CHECK (consecutive_turns >= 0),
  CHECK (turns_used >= 0),
  UNIQUE (room_id, delegate_id)
);

CREATE INDEX IF NOT EXISTS room_participant_runtime_run
ON room_participant_runtime(run_id, room_id, status);

CREATE TABLE IF NOT EXISTS room_scheduler_decisions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  parent_session_id TEXT NOT NULL REFERENCES committee_sessions(id),

  cycle INTEGER NOT NULL,
  step_seq INTEGER NOT NULL,
  decision_ordinal INTEGER NOT NULL,

  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  score REAL,
  reason TEXT NOT NULL,
  wake_ref TEXT,

  record_state TEXT NOT NULL DEFAULT 'committed',
  created_at TEXT NOT NULL,

  CHECK (decision_ordinal >= 1),
  CHECK (record_state IN ('staged', 'committed', 'abandoned')),
  UNIQUE (parent_session_id, cycle, decision_ordinal)
);

CREATE INDEX IF NOT EXISTS room_scheduler_decisions_run
ON room_scheduler_decisions(run_id, cycle, step_seq);

CREATE TABLE IF NOT EXISTS room_wakes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  cycle INTEGER NOT NULL,
  wake_ordinal INTEGER NOT NULL,
  reason TEXT NOT NULL,
  due_at TEXT NOT NULL,

  disposition TEXT NOT NULL,
  step_seq INTEGER,

  record_state TEXT NOT NULL DEFAULT 'committed',
  created_at TEXT NOT NULL,

  CHECK (disposition IN ('scheduled', 'dispatched', 'cancelled', 'expired', 'fulfilled')),
  CHECK (wake_ordinal >= 1),
  CHECK (record_state IN ('staged', 'committed', 'abandoned')),
  UNIQUE (room_id, delegate_id, cycle, wake_ordinal)
);

CREATE INDEX IF NOT EXISTS room_wakes_run
ON room_wakes(run_id, room_id, cycle, disposition);

-- One canonical document workspace per room: the room whose primary
-- workspace link points at the document is the ONLY room authorized to
-- change its content (Step 4A §30).
CREATE TABLE IF NOT EXISTS document_workspace_links (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),

  is_primary INTEGER NOT NULL DEFAULT 0,

  linked_at_step_seq INTEGER NOT NULL,
  unlinked_at_step_seq INTEGER,

  created_at TEXT NOT NULL,

  CHECK (is_primary IN (0, 1)),
  UNIQUE (document_id, room_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS document_primary_room_unique
ON document_workspace_links(document_id)
WHERE unlinked_at_step_seq IS NULL AND is_primary = 1;

CREATE INDEX IF NOT EXISTS document_workspace_links_run
ON document_workspace_links(run_id, room_id);

-- Durable human-control opportunities: a human wait must not retain the
-- coordinator lease. Agents and humans submit the same normalized
-- RoomTurnSubmission; the consuming step settles it inside its own commit.
CREATE TABLE IF NOT EXISTS delegate_action_opportunities (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  window_id TEXT NOT NULL,
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  action_kind TEXT NOT NULL,

  context_snapshot_id TEXT NOT NULL,
  context_hash TEXT NOT NULL,

  status TEXT NOT NULL,
  cycle INTEGER,
  room_id TEXT,

  created_step_seq INTEGER NOT NULL,
  updated_step_seq INTEGER,

  submission_json TEXT,

  created_at TEXT NOT NULL,
  updated_at TEXT,

  CHECK (action_kind IN ('substream_room_turn')),
  CHECK (status IN ('open', 'submitted', 'declined', 'expired', 'cancelled', 'consumed'))
);

CREATE INDEX IF NOT EXISTS delegate_action_opportunities_run
ON delegate_action_opportunities(run_id, delegate_id, status, window_id);
