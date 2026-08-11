-- Version 48: same-run timeline branches, scheduled Committee Sessions,
-- phase checkpoints, milestone outcomes, and phase summaries.

ALTER TABLE runs ADD COLUMN active_branch_id TEXT;
ALTER TABLE runs ADD COLUMN active_checkpoint_id TEXT;

CREATE TABLE run_timeline_branches (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  parent_branch_id TEXT REFERENCES run_timeline_branches(id),
  fork_checkpoint_id TEXT,
  ordinal INTEGER NOT NULL,
  branch_seed TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  created_at TEXT NOT NULL,
  UNIQUE (run_id, ordinal)
);

CREATE UNIQUE INDEX run_timeline_one_active
ON run_timeline_branches(run_id)
WHERE status = 'active';

CREATE INDEX run_timeline_parent
ON run_timeline_branches(run_id, parent_branch_id, ordinal);

CREATE TABLE run_scheduled_session_instances (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  definition_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'complete', 'abandoned')),
  block_limit INTEGER NOT NULL CHECK (block_limit >= 1),
  blocks_completed INTEGER NOT NULL DEFAULT 0 CHECK (blocks_completed >= 0),
  opened_step_id TEXT REFERENCES resolution_steps(id),
  closed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (branch_id, ordinal, id)
);

CREATE UNIQUE INDEX run_scheduled_session_one_open
ON run_scheduled_session_instances(branch_id)
WHERE status = 'open';

CREATE INDEX run_scheduled_session_history
ON run_scheduled_session_instances(run_id, branch_id, ordinal, created_at);

CREATE TABLE run_phase_checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  checkpoint_kind TEXT NOT NULL CHECK (checkpoint_kind IN ('preparation', 'committee_session')),
  scheduled_session_instance_id TEXT REFERENCES run_scheduled_session_instances(id),
  step_seq INTEGER NOT NULL CHECK (step_seq >= 0),
  state_json TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (branch_id, checkpoint_kind, scheduled_session_instance_id)
);

CREATE INDEX run_phase_checkpoint_history
ON run_phase_checkpoints(run_id, branch_id, step_seq, created_at);

CREATE TABLE run_milestone_outcomes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  scheduled_session_instance_id TEXT NOT NULL REFERENCES run_scheduled_session_instances(id),
  milestone_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('met', 'partially_met', 'missed', 'blocked', 'enforced')),
  facts_json TEXT NOT NULL,
  enforced_action TEXT,
  committed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  UNIQUE (scheduled_session_instance_id, milestone_id)
);

CREATE TABLE run_phase_summaries (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  checkpoint_id TEXT NOT NULL REFERENCES run_phase_checkpoints(id),
  facts_json TEXT NOT NULL,
  narrative_status TEXT NOT NULL CHECK (narrative_status IN ('available', 'unavailable')),
  narrative TEXT,
  failure_reason TEXT,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (checkpoint_id)
);

CREATE TABLE run_delegate_phase_metrics (
  checkpoint_id TEXT NOT NULL REFERENCES run_phase_checkpoints(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  metrics_json TEXT NOT NULL,
  PRIMARY KEY (checkpoint_id, delegate_id)
);

ALTER TABLE resolution_steps ADD COLUMN branch_id TEXT REFERENCES run_timeline_branches(id);
ALTER TABLE resolution_steps ADD COLUMN branch_step_seq INTEGER;
ALTER TABLE resolution_steps ADD COLUMN scheduled_session_instance_id TEXT REFERENCES run_scheduled_session_instances(id);

CREATE UNIQUE INDEX resolution_steps_branch_sequence
ON resolution_steps(run_id, branch_id, branch_step_seq)
WHERE branch_id IS NOT NULL;

CREATE INDEX resolution_steps_scheduled_session
ON resolution_steps(run_id, scheduled_session_instance_id, step_seq);

-- Existing conferences receive a synthetic root ledger so every Journey
-- query remains run-scoped. No retrospective checkpoints are invented.
INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at)
SELECT id || '_branch_001',id,NULL,NULL,1,seed,'active',created_at FROM runs
WHERE active_branch_id IS NULL;

UPDATE runs SET active_branch_id=id || '_branch_001' WHERE active_branch_id IS NULL;
