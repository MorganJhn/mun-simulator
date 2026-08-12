-- Version 61: immutable branch-owned procedural snapshots and branch heads.
--
-- Replaces the (run_id, step_seq) overwrite model of procedural_snapshots:
-- rollback and Journey commands used to REWRITE snapshot rows of already
-- committed steps. From this migration on, snapshots are immutable rows in
-- timeline_snapshots keyed by (branch_id, branch_step_seq). State mutations
-- made by Journey commands outside a resolution step are recorded as
-- immutable rows in timeline_command_states (branch_step_seq = the run step
-- the command acted at); the next attempt's state-before evidence resolves
-- against them. The legacy procedural_snapshots table is retired: no new
-- writes; rows preserved for historical audit.

CREATE TABLE timeline_snapshots (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  branch_step_seq INTEGER NOT NULL CHECK (branch_step_seq >= 0),
  committed_step_id TEXT REFERENCES resolution_steps(id),
  parent_snapshot_id TEXT REFERENCES timeline_snapshots(id),
  state_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (branch_id, branch_step_seq)
);

CREATE INDEX timeline_snapshots_run
ON timeline_snapshots(run_id, branch_id, branch_step_seq);

-- Immutable record of Journey-command state mutations (continue / complete /
-- rollback / voting slate) at the run step they acted on. A committed
-- attempt planned after such a command carries the command state as its
-- state-before hash; these rows keep that evidence verifiable without ever
-- rewriting a committed step's snapshot.
CREATE TABLE timeline_command_states (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  branch_step_seq INTEGER NOT NULL CHECK (branch_step_seq >= 0),
  state_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX timeline_command_states_run
ON timeline_command_states(run_id, branch_id, branch_step_seq);

CREATE TABLE timeline_branch_heads (
  run_id TEXT NOT NULL REFERENCES runs(id),
  branch_id TEXT NOT NULL REFERENCES run_timeline_branches(id),
  head_step_id TEXT REFERENCES resolution_steps(id),
  head_snapshot_id TEXT NOT NULL REFERENCES timeline_snapshots(id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, branch_id)
);

ALTER TABLE resolution_steps ADD COLUMN state_before_snapshot_id TEXT REFERENCES timeline_snapshots(id);
ALTER TABLE resolution_steps ADD COLUMN state_after_snapshot_id TEXT REFERENCES timeline_snapshots(id);

-- Legacy runs created before version 48 may carry steps without branch
-- ownership; they belong to the run's active (root) lineage, where the
-- branch_step_seq equals the run-global step_seq.
UPDATE resolution_steps
SET branch_id = (SELECT active_branch_id FROM runs WHERE runs.id = resolution_steps.run_id),
    branch_step_seq = step_seq
WHERE branch_id IS NULL;

-- Root snapshot per run (branch_step_seq 0).
INSERT INTO timeline_snapshots(id, run_id, branch_id, branch_step_seq, committed_step_id, parent_snapshot_id, state_json, hash, created_at)
SELECT
  r.id || '_snap_root',
  r.id,
  r.active_branch_id,
  0,
  NULL,
  NULL,
  COALESCE((SELECT p.state_json FROM procedural_snapshots p WHERE p.run_id = r.id AND p.step_seq = 0), r.state_json),
  COALESCE((SELECT p.hash FROM procedural_snapshots p WHERE p.run_id = r.id AND p.step_seq = 0), ''),
  r.created_at
FROM runs r
WHERE r.active_branch_id IS NOT NULL;

-- One immutable snapshot per committed step, carried over from the legacy
-- rows. Rows that were historically overwritten by the old rollback model
-- cannot be recovered; the rows as they exist today become the immutable
-- historical record from this migration onward.
INSERT INTO timeline_snapshots(id, run_id, branch_id, branch_step_seq, committed_step_id, parent_snapshot_id, state_json, hash, created_at)
SELECT
  s.id || '_snap',
  s.run_id,
  s.branch_id,
  s.branch_step_seq,
  s.id,
  NULL,
  p.state_json,
  p.hash,
  s.created_at
FROM resolution_steps s
JOIN procedural_snapshots p ON p.run_id = s.run_id AND p.step_seq = s.step_seq
WHERE s.branch_id IS NOT NULL AND s.branch_step_seq IS NOT NULL;

-- Link each step snapshot to its in-branch predecessor.
UPDATE timeline_snapshots
SET parent_snapshot_id = (
  SELECT t2.id FROM timeline_snapshots t2
  WHERE t2.branch_id = timeline_snapshots.branch_id
    AND t2.branch_step_seq = timeline_snapshots.branch_step_seq - 1
)
WHERE committed_step_id IS NOT NULL;

-- Historical state-before/state-after links on committed steps. Links are
-- set ONLY where the legacy evidence is provable (hashes match); rows whose
-- snapshots were overwritten by the old rollback model stay NULL and are
-- skipped by the integrity checks rather than falsely linked.
UPDATE resolution_steps
SET state_after_snapshot_id = id || '_snap'
WHERE branch_id IS NOT NULL AND branch_step_seq IS NOT NULL
  AND id || '_snap' IN (SELECT id FROM timeline_snapshots)
  AND (state_after_hash IS NULL OR state_after_hash = (SELECT hash FROM timeline_snapshots WHERE id = resolution_steps.id || '_snap'));

UPDATE resolution_steps
SET state_before_snapshot_id = (
  SELECT t.id FROM timeline_snapshots t
  WHERE t.branch_id = resolution_steps.branch_id
    AND t.branch_step_seq = resolution_steps.branch_step_seq - 1
)
WHERE branch_id IS NOT NULL AND branch_step_seq IS NOT NULL
  AND (state_before_hash IS NULL OR state_before_hash = (
    SELECT t.hash FROM timeline_snapshots t
    WHERE t.branch_id = resolution_steps.branch_id
      AND t.branch_step_seq = resolution_steps.branch_step_seq - 1
  ));

-- Branch heads: the highest snapshot per branch. Branches that forked but
-- never committed a step point at the run root snapshot; the integrity
-- check tolerates seq-0 heads for empty branches.
INSERT INTO timeline_branch_heads(run_id, branch_id, head_step_id, head_snapshot_id, updated_at)
SELECT t.run_id, t.branch_id, t.committed_step_id, t.id, t.created_at
FROM timeline_snapshots t
JOIN (
  SELECT branch_id, MAX(branch_step_seq) AS m
  FROM timeline_snapshots
  GROUP BY branch_id
) g ON g.branch_id = t.branch_id AND g.m = t.branch_step_seq
UNION ALL
SELECT r.id, b.id, NULL, r.id || '_snap_root', b.created_at
FROM run_timeline_branches b
JOIN runs r ON r.id = b.run_id
WHERE b.id NOT IN (SELECT branch_id FROM timeline_snapshots);
