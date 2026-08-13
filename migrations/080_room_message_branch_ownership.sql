-- A room sequence is local to a timeline branch. Rebuild the message table
-- so an abandoned branch's append at sequence N never blocks the child
-- branch from appending its own sequence N after rollback.
ALTER TABLE deliberation_room_messages RENAME TO deliberation_room_messages_legacy;

CREATE TABLE deliberation_room_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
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

INSERT INTO deliberation_room_messages(
  id,run_id,branch_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,
  reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,
  referenced_clause_ids_json,response_requested,text,text_hash,controller_type,
  invocation_id,user_command_id,committed_step_id,record_state,created_at
)
SELECT
  m.id,m.run_id,s.branch_id,m.room_id,m.room_seq,m.sender_delegate_id,m.based_on_room_seq,
  m.reply_to_message_id,m.addressed_delegate_ids_json,m.referenced_document_ids_json,
  m.referenced_clause_ids_json,m.response_requested,m.text,m.text_hash,m.controller_type,
  m.invocation_id,m.user_command_id,m.committed_step_id,m.record_state,m.created_at
FROM deliberation_room_messages_legacy m
JOIN resolution_steps s ON s.id=m.committed_step_id;

DROP TABLE deliberation_room_messages_legacy;

CREATE UNIQUE INDEX room_message_sequence_branch_unique
ON deliberation_room_messages(run_id,branch_id,room_id,room_seq);

CREATE INDEX deliberation_room_messages_run
ON deliberation_room_messages(run_id,branch_id,room_id,room_seq);
