-- §10: agent sessions belong to timeline lineage.
--
-- Rollback previously DELETED conference agent_sessions + provider_messages
-- + context_telemetry because agent-session identity was not branch-scoped:
-- the next conference_reset reused generation numbers and collided on
-- UNIQUE(run_id, delegate_id, phase, generation). That destructive cleanup
-- is removed (see timeline-command-service) — instead sessions carry
-- branch_id, uniqueness is branch-scoped, and historical lineage is
-- preserved and selected by branch.
--
-- SQLite cannot alter a UNIQUE constraint in place, so the table is
-- rebuilt (the migration-046 pattern). All rows are preserved 1:1; the
-- backfill assigns every existing session to the run's CURRENT active
-- branch (post-048 every run has exactly one).

PRAGMA foreign_keys = OFF;

CREATE TABLE agent_sessions_new (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  phase TEXT NOT NULL,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  prompt_version TEXT NOT NULL DEFAULT 'v1',
  event_cursor INTEGER NOT NULL DEFAULT 0,
  history_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE(run_id, branch_id, delegate_id, phase, generation)
);

INSERT INTO agent_sessions_new(id,run_id,delegate_id,branch_id,phase,generation,status,prompt_version,event_cursor,history_json)
SELECT a.id,a.run_id,a.delegate_id,r.active_branch_id,a.phase,a.generation,a.status,a.prompt_version,a.event_cursor,a.history_json
FROM agent_sessions a JOIN runs r ON r.id = a.run_id;

DROP TABLE agent_sessions;
ALTER TABLE agent_sessions_new RENAME TO agent_sessions;

CREATE INDEX agent_sessions_lineage
ON agent_sessions(run_id, branch_id, phase, generation);

CREATE INDEX agent_sessions_active_lookup
ON agent_sessions(run_id, branch_id, delegate_id, phase, status);

-- §10: provider messages and telemetry continue to reference
-- agent_sessions.id — no change; session selection becomes branch-aware
-- in activeSessionInfo.
