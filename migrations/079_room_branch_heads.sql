-- Current room state is branch-owned. The source room row remains an
-- append-only audit record; live status/sequence reads resolve this head.
CREATE TABLE IF NOT EXISTS deliberation_room_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  status TEXT NOT NULL,
  latest_room_seq INTEGER NOT NULL,
  turns_used INTEGER NOT NULL,
  idle_cycles INTEGER NOT NULL,
  closed_step_seq INTEGER,
  updated_step_id TEXT REFERENCES resolution_steps(id),
  PRIMARY KEY (run_id, branch_id, room_id)
);

INSERT OR IGNORE INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id)
SELECT r.run_id,s.branch_id,r.id,r.status,r.latest_room_seq,r.turns_used,r.idle_cycles,r.closed_step_seq,s.id
FROM deliberation_rooms r
JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.created_step_seq;

CREATE INDEX IF NOT EXISTS deliberation_room_branch_heads_lineage
ON deliberation_room_branch_heads(run_id,branch_id,room_id);

CREATE TABLE IF NOT EXISTS deliberation_room_membership_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  invited_by_delegate_id TEXT REFERENCES run_delegates(id),
  joined_step_seq INTEGER,
  left_step_seq INTEGER,
  updated_step_id TEXT REFERENCES resolution_steps(id),
  PRIMARY KEY (run_id,branch_id,room_id,delegate_id)
);

CREATE TABLE IF NOT EXISTS delegate_room_presence_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  active_room_id TEXT REFERENCES deliberation_rooms(id),
  entered_at_room_seq INTEGER,
  updated_step_seq INTEGER NOT NULL,
  updated_step_id TEXT REFERENCES resolution_steps(id),
  PRIMARY KEY (run_id,branch_id,delegate_id)
);

CREATE TABLE IF NOT EXISTS room_participant_runtime_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  last_seen_room_seq INTEGER NOT NULL,
  last_spoke_room_seq INTEGER,
  next_eligible_at TEXT,
  cooldown_until TEXT,
  consecutive_turns INTEGER NOT NULL,
  turns_used INTEGER NOT NULL,
  wake_reasons_json TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_step_seq INTEGER NOT NULL,
  updated_step_id TEXT REFERENCES resolution_steps(id),
  PRIMARY KEY (run_id,branch_id,room_id,delegate_id)
);

CREATE TABLE IF NOT EXISTS deliberation_room_cycle_budget_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  room_id TEXT NOT NULL REFERENCES deliberation_rooms(id),
  cycle INTEGER NOT NULL,
  turn_budget INTEGER NOT NULL,
  turns_consumed INTEGER NOT NULL,
  stale_retries_used INTEGER NOT NULL,
  created_step_seq INTEGER NOT NULL,
  updated_step_id TEXT REFERENCES resolution_steps(id),
  PRIMARY KEY (run_id,branch_id,room_id,cycle)
);

INSERT OR IGNORE INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id)
SELECT r.run_id,s.branch_id,m.room_id,m.delegate_id,m.role,m.status,m.invited_by_delegate_id,m.joined_step_seq,m.left_step_seq,s.id
FROM deliberation_room_memberships m
JOIN deliberation_rooms r ON r.id=m.room_id
JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=COALESCE(m.left_step_seq,m.joined_step_seq,r.created_step_seq);

INSERT OR IGNORE INTO delegate_room_presence_branch_heads(run_id,branch_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq,updated_step_id)
SELECT p.run_id,s.branch_id,p.delegate_id,p.active_room_id,p.entered_at_room_seq,p.updated_step_seq,s.id
FROM delegate_room_presence p JOIN resolution_steps s ON s.run_id=p.run_id AND s.step_seq=p.updated_step_seq;

INSERT OR IGNORE INTO room_participant_runtime_branch_heads(run_id,branch_id,room_id,delegate_id,last_seen_room_seq,last_spoke_room_seq,next_eligible_at,cooldown_until,consecutive_turns,turns_used,wake_reasons_json,status,updated_step_seq,updated_step_id)
SELECT t.run_id,s.branch_id,t.room_id,t.delegate_id,t.last_seen_room_seq,t.last_spoke_room_seq,t.next_eligible_at,t.cooldown_until,t.consecutive_turns,t.turns_used,t.wake_reasons_json,t.status,t.updated_step_seq,s.id
FROM room_participant_runtime t JOIN resolution_steps s ON s.run_id=t.run_id AND s.step_seq=t.updated_step_seq;

INSERT OR IGNORE INTO deliberation_room_cycle_budget_branch_heads(run_id,branch_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq,updated_step_id)
SELECT b.run_id,s.branch_id,b.room_id,b.cycle,b.turn_budget,b.turns_consumed,b.stale_retries_used,b.created_step_seq,s.id
FROM deliberation_room_cycle_budgets b JOIN resolution_steps s ON s.run_id=b.run_id AND s.step_seq=b.created_step_seq;
