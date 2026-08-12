-- §11: committee sessions belong to timeline lineage.
--
-- Rollback previously closed open committee sessions with a FALSE normal
-- close (status='closed', closed_step_id fabricated from opened_step_id,
-- completed_at set) — as if the session had been adjourned by procedure.
-- Sessions are branch-owned artifacts: the rolled-back branch's open
-- session is `abandoned`, and rollback must target the OTHER branches'
-- rows precisely. This migration gives committee_sessions a branch_id
-- (backfilled from the session's opening step — the committed step owns
-- the lineage; synthetic rows fall back to the run's active branch) and
-- makes the one-open-session guard branch-scoped: each timeline may hold
-- at most one open session, while preserved history on other branches
-- never blocks the fresh lineage.
--
-- Table rebuilt (migration-046 pattern); all rows preserved 1:1.

PRAGMA foreign_keys = OFF;

CREATE TABLE committee_sessions_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  session_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  topic TEXT NOT NULL,
  total_seconds INTEGER NOT NULL,
  remaining_seconds INTEGER NOT NULL,
  origin_type TEXT NOT NULL,
  origin_ref_id TEXT,
  suspended_phase TEXT NOT NULL,
  return_phase TEXT NOT NULL,
  config_json TEXT NOT NULL,
  final_state_json TEXT,
  opened_step_id TEXT REFERENCES resolution_steps(id),
  closed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  completed_at TEXT
);

INSERT INTO committee_sessions_new(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,final_state_json,opened_step_id,closed_step_id,created_at,completed_at)
SELECT c.id,c.run_id,
       COALESCE(rs.branch_id, r.active_branch_id),
       c.session_kind,c.status,c.stage,c.topic,c.total_seconds,c.remaining_seconds,c.origin_type,c.origin_ref_id,c.suspended_phase,c.return_phase,c.config_json,c.final_state_json,c.opened_step_id,c.closed_step_id,c.created_at,c.completed_at
FROM committee_sessions c
JOIN runs r ON r.id = c.run_id
LEFT JOIN resolution_steps rs ON rs.id = c.opened_step_id;

DROP TABLE committee_sessions;
ALTER TABLE committee_sessions_new RENAME TO committee_sessions;

-- One open session per (run, branch) — preserved history on other
-- branches never blocks the fresh lineage.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session_per_branch
ON committee_sessions(run_id, branch_id)
WHERE status IN ('opening', 'active', 'closing');

CREATE INDEX IF NOT EXISTS committee_sessions_run_status
ON committee_sessions(run_id, status);

CREATE INDEX IF NOT EXISTS committee_sessions_lineage
ON committee_sessions(run_id, branch_id, status);
