-- Version 49: branch-scoped draft-resolution deadline gate and substantive votes.
CREATE TABLE run_document_policy_state (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  draft_resolution_creation_closed INTEGER NOT NULL DEFAULT 0 CHECK (draft_resolution_creation_closed IN (0,1)),
  deadline_step_id TEXT REFERENCES resolution_steps(id),
  PRIMARY KEY (run_id, branch_id)
);

CREATE TABLE substantive_ballots (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  scheduled_session_instance_id TEXT REFERENCES run_scheduled_session_instances(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),
  yes_count INTEGER NOT NULL,
  no_count INTEGER NOT NULL,
  abstain_count INTEGER NOT NULL,
  present_and_voting INTEGER NOT NULL,
  passed INTEGER NOT NULL CHECK (passed IN (0,1)),
  committed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL
);

CREATE TABLE substantive_votes (
  ballot_id TEXT NOT NULL REFERENCES substantive_ballots(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  choice TEXT NOT NULL CHECK (choice IN ('yes','no','abstain')),
  PRIMARY KEY (ballot_id, delegate_id)
);

CREATE TABLE draft_resolution_outcomes (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  document_id TEXT NOT NULL REFERENCES committee_documents(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('adopted','defeated')),
  ballot_id TEXT NOT NULL REFERENCES substantive_ballots(id),
  PRIMARY KEY (run_id, branch_id, document_id)
);
