-- Version 62: branch-scoped speaking counts (§timeline-062, Workstream C §6.3).
--
-- run_delegates.speaking_count is a run-wide mutable counter: rollback forks
-- cannot separate counts accumulated on the abandoned branch from the active
-- lineage, so a forked run's speaker-selection reads would consume
-- abandoned-future speech history.
--
-- This migration adds the branch-owned aggregate the instruction allows:
--   delegate_branch_stats(run_id, branch_id, delegate_id, speaking_count)
-- Legacy runs cannot be decomposed per branch; their run-wide counts are
-- attributed to the CURRENT ACTIVE branch (post-048 every run has exactly
-- one). New commits write the aggregate on the owning branch (stepOwnership)
-- while run_delegates.speaking_count remains as the legacy roster mirror
-- for existing consumers.

CREATE TABLE delegate_branch_stats (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  speaking_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, branch_id, delegate_id)
);

INSERT INTO delegate_branch_stats(run_id, branch_id, delegate_id, speaking_count)
SELECT r.id, r.active_branch_id, d.id, d.speaking_count
FROM runs r
JOIN run_delegates d ON d.run_id = r.id
WHERE r.active_branch_id IS NOT NULL AND d.speaking_count > 0;

CREATE INDEX delegate_branch_stats_active
ON delegate_branch_stats(run_id, branch_id, delegate_id);
