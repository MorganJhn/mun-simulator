-- Phase 7 — Chair controls, controller-neutral delegate model, durable
-- human opportunities, and direct notes.
--
-- Procedural Chair control is its own transport (never a ControlAction):
-- commands are accepted with expectations, planned as normal resolutions,
-- and completed transactionally with their owning step.

CREATE TABLE IF NOT EXISTS chair_commands (
  id TEXT PRIMARY KEY,

  run_id TEXT NOT NULL REFERENCES runs(id),

  command_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  request_hash TEXT NOT NULL,

  expected_step_seq INTEGER NOT NULL,
  expected_phase TEXT NOT NULL,
  expected_control_revision INTEGER NOT NULL,
  expected_active_session_id TEXT,

  status TEXT NOT NULL,

  accepted_step_id TEXT REFERENCES resolution_steps(id),

  rejection_code TEXT,
  rejection_summary TEXT,

  created_at TEXT NOT NULL,
  completed_at TEXT,

  CHECK (status IN ('accepted', 'running', 'completed', 'rejected', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS chair_commands_run_status
ON chair_commands(run_id, status);

-- Direct notes stay distinct from deliberation-room messages. Public events
-- identify the delegation, never the principal.

CREATE TABLE IF NOT EXISTS delegate_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  context_kind TEXT NOT NULL,
  context_id TEXT,

  sender_delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  recipient_kind TEXT NOT NULL,
  recipient_json TEXT NOT NULL,

  subject TEXT,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,

  author_controller_type TEXT NOT NULL,
  author_principal_id TEXT,
  author_invocation_id TEXT,
  author_command_id TEXT,

  committed_step_id TEXT NOT NULL REFERENCES resolution_steps(id),

  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS delegate_messages_run_recipient
ON delegate_messages(run_id, recipient_kind, sender_delegate_id);

-- Controller-neutral delegate model: a delegation is driven by exactly one
-- controller (agent | human | assisted) per active window.

CREATE TABLE IF NOT EXISTS delegate_control_assignments (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  controller_type TEXT NOT NULL,
  principal_id TEXT,
  agent_profile_id TEXT,

  active_from_step_seq INTEGER NOT NULL,
  active_through_step_seq INTEGER,

  status TEXT NOT NULL,

  CHECK (controller_type IN ('agent', 'human', 'assisted')),
  CHECK (status IN ('scheduled', 'active', 'ended'))
);

CREATE INDEX IF NOT EXISTS delegate_control_run_delegate
ON delegate_control_assignments(run_id, delegate_id, status);

-- Durable human opportunities: no worker ever waits on a human. A window
-- opens, human actions land as submissions, and the settlement policy
-- decides when the procedure may proceed.

CREATE TABLE IF NOT EXISTS participation_windows (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  kind TEXT NOT NULL,
  phase TEXT NOT NULL,
  session_id TEXT,

  settlement_policy TEXT NOT NULL,
  status TEXT NOT NULL,

  opened_step_id TEXT REFERENCES resolution_steps(id),
  closed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,

  CHECK (kind IN ('motion_intent', 'procedural_vote', 'floor_request', 'recognized_speech', 'substream_room_turn', 'document_action', 'presentation_question', 'presentation_answer')),
  CHECK (settlement_policy IN ('all_required', 'deadline', 'chair_closes')),
  CHECK (status IN ('open', 'ready_to_settle', 'settling', 'settled', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS participation_windows_run_status
ON participation_windows(run_id, status);

CREATE TABLE IF NOT EXISTS delegate_action_submissions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  opportunity_id TEXT NOT NULL,
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),

  action_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,

  expected_step_seq INTEGER NOT NULL,
  expected_phase TEXT NOT NULL,
  expected_session_id TEXT,
  expected_opportunity_revision INTEGER NOT NULL,

  principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL,

  status TEXT NOT NULL,
  committed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,

  CHECK (status IN ('received', 'validated', 'rejected', 'consumed'))
);

CREATE TABLE IF NOT EXISTS delegate_message_deliveries (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),

  message_id TEXT NOT NULL REFERENCES delegate_messages(id),
  recipient_delegate_id TEXT REFERENCES run_delegates(id),
  recipient_kind TEXT NOT NULL,
  delivered_step_id TEXT NOT NULL REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS delegate_message_deliveries_run
ON delegate_message_deliveries(run_id, message_id);

CREATE INDEX IF NOT EXISTS delegate_submissions_run_delegate
ON delegate_action_submissions(run_id, delegate_id, status);
